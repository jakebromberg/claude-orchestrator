# @funlandresearch/claude-orchestrator

TypeScript engine for launching parallel headless Claude sessions against
GitHub issues. Each session runs in an isolated git worktree, with wave-based
scheduling driven by issue dependencies.

## Install

```bash
npm install @funlandresearch/claude-orchestrator

# Or install directly from GitHub:
npm install github:jakebromberg/claude-orchestrator
```

## Authentication & billing

> **Changed in 0.11.0.** Sessions previously inherited whatever credentials were in your environment. If your setup relies on an ambient `ANTHROPIC_API_KEY`, see [Opting in to API billing](#opting-in-to-api-billing) before upgrading.

Sessions run on the **Claude Code login** — the credential from `claude` / `/login`, or a token from `claude setup-token` (`CLAUDE_CODE_OAUTH_TOKEN`) for CI — so orchestrated work counts against your Claude subscription rather than Anthropic API credits. The orchestrator drives the `claude` CLI; it never calls the Anthropic API directly.

Because the CLI resolves credentials from the environment *before* falling back to that login, an `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN` exported in your shell would otherwise silently reroute every session onto pay-per-token API billing. Those two variables are stripped from spawned sessions. `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL` and other routing/config variables pass through untouched.

Each run prints the mode it's using, naming any credential it dropped:

```
ℹ Auth: Claude Code login (sessions count against your Claude subscription)
ℹ Auth: Claude Code login — ANTHROPIC_API_KEY ignored (set CLAUDE_ORCHESTRATOR_USE_API_KEY=1 to bill API credits instead)
```

### What the scrub does and doesn't cover

- It applies to the session **and everything the session runs** — a command the agent executes through its Bash tool sees the scrubbed environment too.
- `postSessionCheck` is the deliberate exception: it runs *your* commands (tests, lint, typecheck), which may legitimately need an API key, so it keeps the full environment. Commands run asynchronously under `/bin/sh -c` (only the last 64 KiB of output is kept, and a non-zero exit fails the check with that tail), so a slow check does not freeze the engine; an injected `runCommand` may return a string or a Promise. If your test suite is credential-dependent, note that the agent running it in-session and the orchestrator running it afterwards will see different environments. Sessions themselves never see a lease holder: `CO_LEASE_HOLDER` is stripped from their environment too.

  When the engine has a machine-wide lease (a run mode; see [Heavy-command lease](#heavy-command-lease)), each derived check holds **one lease slot** for its whole command loop, labelled `post-check <ref>`. Its commands get the holder id in their child env and report their PID, so the holder stays live while a suite runs. At `critical` memory pressure the check waits, with no time cap and a once-a-minute `waiting for a lease slot` line, for as long as a lease holder or one of the engine's own sessions could still relieve the pressure; once neither is left it returns `stopped: "memory-critical"` without running its commands (the sequential-file collision scan, which only reads git, still runs) and the issue is failed, never retried. Without a lease, none of this happens and no lease I/O is done.
- `ANTHROPIC_CUSTOM_HEADERS` is not scrubbed — it also carries ordinary headers a proxy may require. If you use it to pass a credential, opt in explicitly so the billing mode is accurate.

### Opting in to API billing

You need this if you authenticate with an API key rather than a subscription, or if you route Claude Code through an **LLM gateway** (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`) — the gateway token is a credential, so it is scrubbed like any other, and subscription auth won't work against your gateway.

```bash
export CLAUDE_ORCHESTRATOR_USE_API_KEY=1
```

Only `1`, `true`, `yes`, and `on` enable it; anything else — including an unrecognised value or a typo — leaves sessions on the Claude Code login, so a mistake can't quietly start spending.

Programmatic consumers can pass the same choice to the session spawner: `createRealProcessRunner({ useApiKey: true })`. Note that this covers sessions only — the `--decompose` and merge-conflict paths read the environment variable, so set it if you use them.

### Verifying

The CLI records which credential a session used in the `init` event of its log:

```bash
grep -o '"apiKeySource":"[^"]*"' <configDir>/logs/issue-*.log
```

Anything other than `"ANTHROPIC_API_KEY"` (in practice `"none"`) means the session was not billed to API credits.

Amazon Bedrock and Google Vertex backends are not supported: their `CLAUDE_CODE_USE_*` selectors are stripped along with the other `CLAUDE*` variables.

## Memory pressure

`src/memory-pressure.ts` reads the macOS memory-pressure level (`sysctl kern.memorystatus_vm_pressure_level`) and owns the one threshold table later consumers share. The engine's session launches and retries follow it (below), and the heavy-command lease sizes its slots from the headroom step derived from it (see Headroom step). Environment variables:

- `CO_LEASE_SLOTS` — heavy-command slot ceiling at `normal` pressure (positive integer, default `4`). An invalid value keeps the default and is reported once on stderr.
- `CO_LEASE_SESSION_SLOTS` — ceiling of the machine-wide implementer-session pool at step 4, which also caps the lower steps (positive integer, default `6`). An invalid value keeps the default and is reported once on stderr, as for `CO_LEASE_SLOTS`.
- `CO_LEASE_RESERVE_PCT` — the share of the machine's memory (`hw.memsize`) the heavy class leaves unbudgeted (integer 0 to 99, default `25`). The usable memory is `hw.memsize × (1 − reserve)`. An invalid value keeps the default and is reported once on stderr, as for `CO_LEASE_SLOTS`.
- `CO_LEASE_UNMATCHED_GB` — the GiB a heavy command with no weight of its own is charged (a plain decimal number above 0, such as `4` or `1.5`, default `4`), capped at the usable memory. Anything else (`0`, a sign, an exponent, hex, empty) keeps the default and is reported once on stderr, as for `CO_LEASE_SLOTS`. Readers with different values weigh the same holder differently, so set it for every process that takes the lease (the hook's environment and the CLI's) or for none.
- `CO_PRESSURE_OVERRIDE` — set to exactly `critical-as-warning` to make this process (and what it starts) read `critical` as `warning`. Any other value is ignored with a warning.
- `CO_LEASE_DIR` — lease directory, which must be absolute (default `${XDG_STATE_HOME:-$HOME/.local/state}/claude-orchestrator/lease`); the sampler persists its last raw reading to `level.json` there, only if the directory already exists and is one the lease accepts (a real directory this user owns, not a symlink). A relative `XDG_STATE_HOME` is ignored; without an absolute `HOME`, the account's home directory from the user database is used, and with neither the sampler throws rather than resolve a path against the working directory.

### Headroom step

`readMemorySignals()` (`src/memory-pressure.ts`) reads the pressure level and the free percentage (`kern.memorystatus_level`) in one guarded `sysctl` call, and the swap values (`vm.compressor.swapper.used_bytes`, `allocated_bytes`, `swapins_total`) plus `hw.memsize` in a separate optional one. `hw.memsize` is asked for until one read succeeds and then cached for the process; every later reading carries it as `memsizeBytes`, so it travels through `headroom.json` to processes that never ran `sysctl` themselves. A failed guarded read returns `null`, so the caller keeps the last-good-else-`critical` rule; a failed optional read only leaves the swap fields and `memsizeBytes` absent, so a renamed oid can never turn into `critical`. Off darwin it reports `unknown`. `headroomStep(signals, previous, nowMs, table)` (`src/headroom.ts`) is a pure function from those signals to a step from 0 to 4 plus `risingSince`: `critical` is 0 at once, `normal` and `unknown` are 4, and `warning` takes the best band of `table.warning` that the free percentage meets. A lower step applies at once; a higher one rises one step per call after `table.riseHoldMs` with a higher target holding (`previous` is the last returned `{ step, risingSince }`). `DEFAULT_STEP_TABLE` is the owner's Q1 table: `normal` 4; `warning` 3 at 40% free or more, 2 at 30 to 39%, 1 under 30%; `critical` 0; a rise waits one ramp window (`RAMP_MS`, 5 minutes) per step. A band's step is clamped to 0..4, and a `previous` whose step is not an integer from 0 to 4 (or whose `risingSince` is not finite) is treated as absent. Swap values are carried but never stepped on. `headroomCapacity(step, ceiling)` gives the heavy slots: step 4 is the ceiling (`CO_LEASE_SLOTS`), a lower step is at most that many, step 0 is none. `heavyBudget(step, usable, free?)` gives the heavy class's byte budget (free memory less the reserve plus the weight of settled holders when `free` is given, else `usable × step / 4`; see **Weights**), and `usableBytes(memsizeBytes, reservePct)` the usable memory. `heavyCapacity`, `sessionCapacity` and `readMemoryPressure` are unchanged.

**Sharing the step.** `<lease dir>/headroom.json` holds `{ at, signals, step, risingSince }`: the one machine step, computed from the raw signals with the rise hold and before any per-process override. A stored or in-process step whose `at` is as old as a full climb (`riseHoldMs` × 4, 20 minutes with the default table) is ignored, and the next reading starts at its target: no process sampled in that gap, so nothing was waiting, and a falling step never suspends. `defaultHeadroomSampler()` (`src/headroom-sampler.ts`) reads it while `at` is under 10 s old (an `at` from the future is not fresh), and otherwise samples `sysctl`, steps from the stored `step` and `risingSince` (a malformed or out-of-range record is treated as absent), and rewrites it, together with `level.json` in its existing format. It writes through `writeLeaseRecord`, with no lock (the last writer wins, which can delay a rise by one sample), and only into a lease directory that is a real directory this user owns; it never creates the directory, so `leaseStatus` and read-only callers create nothing. `fresh()` bypasses the file and the cache and rewrites it; the stop rule confirms through it. A failed guarded read uses the last good reading under 60 s old, else `critical`, and is not shared. `CO_PRESSURE_OVERRIDE=critical-as-warning` maps `critical` to `warning` and step 0 to 1 in its own process only; the file always holds the machine step.

**Pressure history.** `<lease dir>/pressure.jsonl` is an append-only history of the machine's memory pressure, one JSON object per line, written by the headroom sampler where it writes `headroom.json` and rotated at 5 MB to `pressure.jsonl.1` (one generation kept, so at least 5 MB of lines survive a rotation; at the heartbeat floor of about 1,440 lines of roughly 160 bytes a day that is more than 7 days). A line is appended when the level or the step differs from the previous `headroom.json` record, when free % moved 5 points or more from it, or as a heartbeat when the record's `sampledAt` (when a line was last appended, shared by every process) is 60 s old, so the whole machine writes at most one heartbeat a minute. Fields of a sample line: `ts` (ISO 8601 UTC), `type` (`"sample"`, like the `capacity-transition` lines below, so a reader can tell the two apart; older lines have none), `level`, `freePct`, `freeBytes` (`hw.memsize × freePct / 100`, left out when the memory size is unknown, never 0), `swapUsedBytes` (when readable), `step`, `heavyLive` (live heavy-command holders, left out when the count failed), and `weights: { used, budget }` (bytes the live heavy holders weigh and the budget admission used, only in weight mode). An engine's capacity governor appends `{ ts, type: "capacity-transition", runId, from, to, capacity }` for each change of its shown level, where `runId` is the one `runRegistered` received, so a timeline can be joined to a run by time and run id. A failed append is swallowed and never changes what the lease admits; older engines ignore the file and the extra `sampledAt` field.

`LeaseOptions.headroom` takes the sampler. When it is set, heavy capacity comes from the step; `defaultLeaseOptions` builds one sampler and derives `level` (and `level.fresh`) as a view over it, so the engine's pressure sampler and the lease read the same reading. When it is absent (a caller that passes `overrides.level` to `defaultLeaseOptions`, or a test), the lease sizes capacity from the level alone (`warning` → 1); `defaultLeaseOptions` with no `level` override always sets it, so the Q1 table applies to every production caller. `leaseStatus` returns `step` and `signals` (`null` after a failed guarded read, or with no `headroom`) beside `level`, `capacity` and `live`, and the `acquire` event records `step`. Heavy slots at `warning` are therefore 3, 2 or 1 by free memory; an engine's own launch capacity still reads the level (K at every level but `critical`, where it is none).

### Engine registry

In the modes that launch sessions, each engine records itself in `engines/<pid>.json` under the lease directory (`CO_LEASE_DIR`), as `{ pid, pgid, runId, logDir, stallTimeout, startedAt }`, where `stallTimeout` is the largest effective stall timeout (seconds) across the run's issues, or `0` when any issue disables stall detection (`0` means a watchdog applies no silence check). The file is written at start, rewritten every 30 s (its mtime separates a live engine from a dead one; the timer does not keep the process alive) and removed at exit, on a failed run and on SIGINT/SIGTERM. A SIGKILLed engine leaves its file behind. `engines/` follows the same directory rule as `holders/` and `waiting/` (exported as `ensureOwnSubdir`): created with mode 0700, and so is the lease directory when it does not exist yet; an existing one this user owns is tightened to 0700; a symlink, a non-directory or another user's `engines/` is refused and nothing is written. Write, remove and refused-directory failures never fail a run. The `Deps.engineRegistry` seam takes a fake in tests; older builds ignore `engines/`.

### Adaptive session launches

With a pressure sampler in `Deps` (the CLI wires `defaultLeaseOptions(process.env, { warn: consoleLogger.warn }).level`, which logs through the engine Logger with a `memory-pressure:` tag, in the modes that launch sessions; `--status`, `--plan` and the other read-only modes never read pressure), the engine re-reads the level every 10 s and sizes the pool to `min(--parallel, launch capacity)`. Launch capacity bounds pipelines, not only live `claude` processes, because a pipeline keeps its slot through its post-session check and retries. It is up to `--parallel` (K) pipelines at every step but `critical`, where it is none (the first `warning` reading after a `critical` reopens it to K at once, since `warning` no longer lowers capacity; a `critical` followed straight by `normal` reopens it once `normal` has held for 60 s). The stepping at `warning` is done machine-wide: every `claude` process takes one slot from the lease's session pool (6 sessions at step 4, 4 at 3, 2 at 2, 1 at 1, none at 0; `CO_LEASE_SESSION_SLOTS` replaces the 6 and caps the lower steps) before it spawns, waits for it with no cap behind other engines' sessions, and releases it when the process exits, on a rejected exit too. A retry (the 0-byte retry and the check-failure retry) takes a new slot. The post-session check takes a heavy slot as before and holds no session slot. Running sessions are never touched. Without a sampler the engine behaves as it always has.

While a launch or retry waits for a session slot, a confirmed `critical` with no session holder machine-wide and none of this engine's sessions running ends the wait: the issue stops as `memory-critical` (a launch stays `pending`, a retry is `failed`). A full disk ends it as `disk-full` the same way. The wait writes a progress line to `<logDir>/issue-<ref>.wait.log` once a minute, so the watchdog's silent-engine rule sees a waiting engine as alive.

At `critical` nothing new starts, neither a launch nor a retry (the 0-byte retry and the check-failure retry). Waiting never relieves pressure, so no timer turns a wait into a start: once no pipeline is active and a fresh reading still says `critical`, the wave ends. Each unstarted issue stays `pending`; a retry refused at `critical` marks its issue `failed`. Every memory-pressure stop is recorded on the issue's metadata and on its report row as `failureReason: "memory-critical"` plus `stopStage` (`launch`, `retry` or `post-check`), so a stopped issue is not mistaken for a model failure or a held cutover gate. The marker is cleared when the issue later launches, retries or runs its check, and whenever a later dispatch takes the issue up again (an issue that already succeeded keeps its metadata). The way past the stop rule is `CO_PRESSURE_OVERRIDE=critical-as-warning`.

A session can also stop itself: when its final `result` message contains the exact line `orchestrator-stop: lease-wait` (an agent giving up after repeated lease denials), the engine skips the post-session check and any retry and marks the issue `failed` with `failureReason: "lease-wait"` and `stopStage: "session"`, even if the session left commits and the check would pass. Any other `orchestrator-stop: <reason>` is ignored with a warning.

`--no-adaptive` turns off the 60 s hysteresis and reads steps 1 to 3 as 4 for this engine's session acquires only (not the step 1 that `CO_PRESSURE_OVERRIDE` makes from a real step 0) (the post-check's heavy slots keep the shared step). It never bypasses the stop rule: step 0 still closes the pool.

**Pressure history.** Since the per-engine capacity is K at every step but `critical`, a `capacity-transition` line for `normal` → `warning` records an unchanged `capacity`; only a transition into or out of `critical` changes it. Read old lines (where `warning` recorded 1) and new ones with that in mind. Lease events in `events.jsonl` carry `class` (`heavy` or `sessions`); a line without it is heavy.

**Known gaps.** Synchronous calls bound a blocking stretch to 60 s so a session holder's 30 s heartbeat is never missed for its 90 s window: `SYNC_CALL_TIMEOUT_MS` (10 s) bounds PR verification, the commit count, label sync's `gh` calls and each of the collision check's `git` calls, and `GIT_TIMEOUT_MS` (12 s) bounds the worktree hooks; the post-check's weight lookup is bounded by `WEIGHT_GIT_TIMEOUT_MS` (2 s) and makes at most two `git` calls per directory, and the dead-owner leader lookup is bounded by `PROCESS_COMMAND_TIMEOUT_MS` (2 s, at most one lookup per acquire); these constants live in `src/sync-budget.ts`, and `__tests__/sync-call-budget.test.ts` pins each of those stretches against `BLOCKING_BUDGET_MS` (the exported `HEARTBEAT_STALE_MS` − `HEARTBEAT_MS`), with the over-budget stretches below as named `it.fails` rows. Two stretches are over that bound when label sync is on, because its two `gh` calls run inside the status change with no yield after PR verification: a session that exits non-zero can block for up to (5 + 2) × 10 s = 70 s (verification and the `failed` label), and a clean exit with no post-session check configured for up to (5 + 1 + 2) × 10 s = 80 s (verification, the commit count and the `succeeded` label). Still unbounded: `onMergeConflict`'s `claude -p` and `merge.ts`'s `gh`/`git` calls (merge time, between waves), and the collision check as a whole (each call is bounded, the number of peers is not: the fetch, the current worktree's merge-base and two diffs per entry, then a merge-base and one diff per entry for each peer). With label sync on and `gh` hanging, back-to-back launches block about 10 s per `gh` call each, and during such a stretch an earlier session holder's heartbeat can go stale and be reaped while its session still runs. A resumed engine's reaped session holders are not recreated, so its sessions run uncounted until they exit.

### Heavy-command lease

`src/lease.ts` is a machine-wide, file-based lease for heavy commands (`acquireLease`, `tryAcquireLease`, `leaseStatus`, `defaultLeaseOptions`); the `claude-orchestrator-lease` bin (below) is its command-line entry point. A request is admitted while the number of live holders is below the heavy capacity: `headroomCapacity(step, ceiling)` from the machine headroom step (at `warning`, 3 slots at 40% free or more, 2 at 30 to 39%, 1 under 30%, each capped by `CO_LEASE_SLOTS`; 0 at `critical`), or, when a caller injects only `level`, the same row at the step derived from it (`critical` 0, `warning` `heavyWarning`, else 4); otherwise it polls every 3 s ± 1 s and never spins. Waiters are admitted in the order they arrived. A waiter (`acquireLease`) that is refused writes a ticket, `<lease dir>/waiting/<id>.json` (mode 0600; `{ seq, id, pid, label, gated, capacity, ceiling, override, ready, fits, waitedMs }`; `fits` is whether the owner's last poll fit the budget, as the owner judged it, and `waitedMs` its wait then; both are written for the `blocked` event and read by nothing that admits), and refreshes its mtime on every poll. `seq` is one more than the highest `seq` among the tickets that exist (stale ones included), assigned under the mutex, and `pid` is the waiting process. `capacity` is the heavy capacity its owner last computed, `ceiling` and `override` the inputs of that capacity (the owner's `CO_LEASE_SLOTS` ceiling, and whether its step was the per-process override's), and `ready` whether its gates passed at that poll; a ticket counts as ahead of another only while its owner could be admitted (its capacity above the live holders, re-evaluated from `ceiling` at the machine step now, with the override only when the owner has it, so a rise of the step between two polls does not let a younger waiter pass an older one), so an owner at `critical` (capacity 0), or one with a lower `CO_LEASE_SLOTS`, does not hold up a waiter that can be admitted, such as a process under `CO_PRESSURE_OVERRIDE`. A ticket from a build that predates `capacity` and `ready` counts, and one that predates `ceiling` is read by its recorded `capacity`; a field of the wrong type reads as absent. A waiter is admitted when the number of such tickets ahead of its own is less than the free slots (`capacity` minus live holders), so two free slots admit the two oldest in the same cycle. Every such ticket takes a slot whether or not its gates passed at its last poll, so an acquire without `gated` (the hook, an engine post-check, `tryAcquireLease`) never passes a gated waiter whose gates are shut. This count rule holds in weight mode too, for every acquire: the live holders and the tickets ahead must leave a slot as well as the weights fitting the budget.

**Weight rules.** `<lease dir>/weights.json`, or the file named by `CO_LEASE_WEIGHTS_FILE`, is a JSON array of `{ pattern, repo?, gb }` that gives a command its weight (`src/lease-weights.ts`; the hook, with the `cwd` of its input, and `claude-orchestrator-lease` with its own `cwd`, both set `HolderMeta.weight` from it). `pattern` is an unanchored, case-sensitive JavaScript regex tested over the command; the first matching rule wins. `repo` is optional: `owner/repo` matches the `origin` remote of the command's directory (ssh or https, with or without `.git`, compared case-insensitively), and an absolute path matches that directory's git toplevel. The command's directory is its `cwd`, unless the command starts with `cd <dir> &&` or `cd <dir>;`: then it is `<dir>` (unquoted, single- or double-quoted, absolute, relative to the `cwd`, or a bare `~` or `~/…` from `HOME`), and a rule's `pattern` is tested against the whole command and against the text after the `cd` clause, so `^scripts/ci` matches `cd /path/to/worktree && scripts/ci`. Only the first `cd` counts. `cd -`, a bare `cd`, any option (`cd -P <dir>`, `cd -- <dir>`), a variable, a glob, a backslash escape, `~user`, a newline instead of the separator, and a `cd` that is not at the start keep the `cwd` and the whole text. The hook, the post-check lease and the CLI all resolve weights this way. Both lookups run `git` with a 2 s bound, and when one fails only rules without a `repo` can match. `gb` is GiB, `gb * 2**30` bytes, the unit of `hw.memsize`, so `gb: 16` on a 16 GB Mac is the whole machine. With no matching rule the holder has no `weight` and the lease applies its unmatched weight (`CO_LEASE_UNMATCHED_GB`, default 4 GiB). A missing file is silent; an unreadable or malformed file, or an invalid entry (valid entries are kept), gives one warning on the CLI's stderr (none in hook mode) and never blocks admission. The table ships empty; for example, to weigh a repo's CI script above other commands:

```json
[{ "pattern": "^scripts/ci", "repo": "owner/repo", "gb": 6 }, { "pattern": "^make", "gb": 1 }]
```

**Weights (heavy class).** When the reading carries `hw.memsize` (`signals.memsizeBytes`), the heavy class admits by summed memory weight instead of by count. A weight is bytes. `usable = memsize × (1 − CO_LEASE_RESERVE_PCT / 100)` and the reserve is `memsize − usable`. With a free reading (`freePct` too), the budget is the free bytes less the reserve, plus the weight of the live holders older than the ramp window (`RAMP_MS`, 5 minutes), at most `usable` and 0 at step 0: memory already used outside the lease (8 GB of a 24 GB machine, say) shrinks it, and a holder that is still younger than the window is charged in full, because the free reading has not seen it grow yet, while an older holder has grown into its memory, so the free bytes already exclude it and its weight is added back. The 5 minutes is a conservative placeholder, not a measured ramp: `pressure.jsonl` on the owner's machine (from 2026-10-19 13:37 PDT) is too thin to give a value, because its samples are 10 to 60 s apart, free memory moves 10 points in 10 s with other use, and the holders in it were short hook holders that lived seconds to minutes, so no reading follows a heavy holder's growth. It is to be revisited when a long-lived holder can be followed through its growth. Without `freePct` the budget is `usable × step / 4`. The one rule is `weigh()` in `src/lease.ts`, so admission, `leaseStatus().weights`, the admitted and no-slot lines and the `pressure.jsonl` sample report the same budget for the same reading. `riseHoldMs` is the ramp window too, so the session row, which reads the same step, returns one band per 5 minutes after a dip (1, 2, 4, then the ceiling) rather than per minute: the same placeholder applies to it. The unmatched weight is fixed: `CO_LEASE_UNMATCHED_GB` GiB (default 4, `LeaseOptions.unmatchedBytes`), capped at `usable` so that one command always fits an empty machine; a holder or ticket with no weight, or one that is not a positive number, takes it. The ceiling no longer sets it. A holder created without a weight records none and is weighed live by each reader, so changing `CO_LEASE_UNMATCHED_GB` changes what every such holder weighs, and processes with different values disagree about the same holder: set it for every process that takes the lease or for none. A request is admitted when the weights of the live holders, of the tickets that count as ahead of it and its own sum to at most the budget, or when nothing is live or ahead and the step is above 0 (a command heavier than the budget runs alone, so it cannot starve), and in addition the live holders plus the tickets ahead that could take a slot leave one of the `capacity` free (the count rule, whatever the weights). A gated ticket whose gates failed holds a slot for that count but reserves no bytes, so it never keeps a lighter command out of memory it could use. The head of the line therefore blocks lighter waiters behind it, and a ticket counts as ahead at any step above 0 (re-evaluated at the machine step now, with the override only when its owner has it), since even one heavier than the budget will run alone. `HolderMeta.weight` and the holder file's `weight` carry bytes; a refused waiter records its weight on its ticket (`weight`, beside `capacity` and `ceiling`, which older builds still read). A command that matches no weight rule takes the unmatched weight, so on a 24 GiB Mac with a 12% reserve and `CO_LEASE_SLOTS=2` each is charged 4 GiB, where the old `usable / ceiling` charged each about 10.6 GiB, half the machine, and one light script kept a second command out. The count rule still caps `live` at `capacity` (the ceiling's share of the step), so the ceiling sets how many may run and the unmatched weight how much memory each is charged. With `memsize` unknown (a failed optional read, a failed guarded read, or only a `level` sampler) every weight is 1 and the budget is the capacity, which is the count rule. The session class has no budget and always counts. In weight mode the `capacity` and `live` that `leaseStatus`, the `acquire` event, the admitted and no-slot lines and `events.jsonl` report are still the count rule's slots and holder count, not the budget or the summed weight, so a denial by bytes can read like `1/4 live`, and the count rule above caps `live` at `capacity` for every acquire. The ticket is removed after the holder is created and its removal is guarded, so a failure there never discards the admission.

**Weights in reports.** In weight mode `weigh()` (`src/lease.ts`) is the one place the rule is applied, and admission, status, the `acquire` event and the pressure history all read it. The `acquire` event carries `weights: { weight, used, budget }` (this holder's bytes, the live holders' bytes counting it, and the budget: free memory less the reserve plus the settled holders' weight with a free reading, the step's share without one), `claude-orchestrator-lease status` adds `weights: { used, budget }` beside `level`, `capacity` and `live`, and the admitted and no-slot lines add `, weights <used>/<budget> GB` (GiB, one decimal), for example `lease: admitted after 0s (pressure=normal, 2/3 live, weights 7.0/9.0 GB)`. In count mode (memory unknown) none of these carry weights and the lines are unchanged. The engine's post-session check weighs its slot by the largest rule any of its commands matches, and has no weight when none matches.

**Job label and priority on events and holder records.** For the heavy and simulator classes, every `acquire`, `release` and `timeout` event carries `priority` (`"normal"` or `"high"`), and carries `label` exactly when the caller gave one, cut to 200 characters (the same cut as the holder's `command`, `cutLabel` in `src/lease.ts`); sessions-class events and `fail-open` are unchanged. The caller's label is `HolderMeta.jobLabel`, a field of its own beside `label`, which stays the display text for the holder's `command` (heavy-queue's `"unlabelled"` default is display text only). The holder record gains `label`: the cut job label, or `null` when the caller gave none, so a reader can tell a new unlabelled holder from one an older build wrote (key absent); `releaseHolder` and a holder's own `release` write the `priority` and `label` the record holds, so a `release` carries the owner its `acquire` did, and a record with no `label` key yields a `release` with neither field. `LeaseEvent`, `HolderMeta` and `RunArgs` export the new fields through the types `src/index.ts` already exports. Only a label the caller gave is ever recorded, never command text: a `heavy-queue run` without `--label`, and a hook command, have none and fall under `(no label)` in the queue statistics, while the engine's post-check holders carry `post-check: <ref>` and group under `post-check`. A job's label is written to `events.jsonl`, its rotated generation and its holder file (mode 0600 in the 0700 lease directory). It never leaves the machine; keep secrets out of labels. Processes started before a roll-out keep writing old-shape events and records until they exit, so a missing field means an older build, decided per event and per record.

**Gated tickets.** A request with `HolderMeta.gated` set (only the heavy-queue front end will set it; hook calls, engine post-checks and direct CLI calls are never gated, and a gated ticket that fails its gates still takes a slot for an ungated waiter's count, so the ungated one cannot pass it (it does not reserve the ticket's bytes); among gated waiters the line stays in admission order, since the gates are machine-wide: a gated waiter is not admitted while any gated ticket ahead of it (a higher priority, or the same priority and an older `seq`) that could be admitted waits, whatever its last poll said and however many slots are free, and such a waiter records itself as not ready, which keeps its bytes from being reserved but not its slot) is admitted only when heavy-queue's gates pass, checked under the mutex: the CPU busy share is under 0.90, no live holder is marked `suspended`, and at least `GATE_SETTLE_MS` (45 s) have passed since the last gated admission. The CPU test reads the average over `GATE_CPU_WINDOW_MS` (30 s) from the samples `cpu.json` keeps beside its latest reading, once those span at least half the window and otherwise the latest reading as before, so one idle moment right after a start (a new job takes tens of seconds to load the machine) does not admit a burst; the settle time is longer than the window so that each start's load is in the average before the next is judged. The thresholds are constants, and the window and settle time (with the two below) can be overridden through `LeaseOptions.control`. CPU busy comes from `LeaseOptions.cpuTimes` (`osCpuTicks`, the `os.cpus()` tick counters, so no process is spawned) and `<lease dir>/cpu.json` (`{ at, ticks, busy }`): a stored reading under 2 s old is gated on as stored, one 2 to 10 s old is the base of a new delta (busy is 1 minus the idle share of the ticks since) and is rewritten, and an older, future-dated or missing one is replaced and fails that poll, so the next poll, about 3 s later, gates on a real delta. A failed or empty tick read, or no `cpuTimes`, leaves the CPU unknown and passing. Every gated poll reads the CPU, whether or not a slot is free. The last gated admission is the mtime of `<lease dir>/lastAdmit`, dated on `LeaseOptions.now`; a mark dated in the future reads as elapsed. No-wedge rule: when no holder is live, the oldest gated ticket is admitted whatever CPU, suspension and spacing say, except at step 0, where capacity is 0 and nothing is admitted. Both records are written with `writeFileAtomic`. Admission is still capped by the step's capacity and the tickets ahead.

**Session holders.** `acquireSessionLease(opts, meta, wait)` is the same lease for one implementer session of an engine, from a machine-wide pool shared by every engine; the engine calls it before each `claude` spawn. The holder records only `command`, `label` and `cwd`, whatever else the caller passes. Holders are files in `<lease dir>/sessions/` and waiters queue in `sessions-waiting/` (both created at 0700, and only by a session acquire; older builds ignore them), through the same ticket and holder code as the heavy class, which takes a class descriptor of its directories, capacity row and liveness rule. The session row from the shared step is `LeaseOptions.sessionSlots` (`CO_LEASE_SESSION_SLOTS`, default 6) at step 4, `min(slots, 4)` at 3, `min(slots, 2)` at 2, `min(slots, 1)` at 1 and none at 0; heavy slots stay 4, 3, 2, 1 and 0. Under `CO_PRESSURE_OVERRIDE=critical-as-warning` the sampler already reads step 0 as 1, so an overridden process gets one session. Liveness is the heartbeat alone (the holder file's mtime within 90 s): no `expiresAt`, no child-PID fallback, so a stopped engine frees its slots 90 s after its heartbeat stops, not after the 2 h orphan bound its stopped `claude` children would otherwise pin. There are no gates, no spacing and no suspension. `wait.stopWhen` is the stop rule, confirmed through the sampler's `fresh()`, and sees the session holders and capacity as `live` and `capacity`. `leaseStatus` adds `sessions: { capacity, live }`, read from the same reading as `capacity` and `live`, which are unchanged. Interactive sessions take no slot; their memory shows up in the free-memory reading. The step's 4-minute age bound applies to the session row too: after a `critical` reading seen within 4 minutes the pool climbs 1, 2, 4, 6 over about 4 minutes, and after a gap just over 4 minutes it gives all 6 at once.

**Simulator slot.** `HolderMeta.simulator` (set by the hook and `runLeased` from the command, never by a flag) makes `acquireLease` take a second slot before the heavy one: one slot in `<lease dir>/simulator/`, FIFO tickets in `simulator-waiting/` (both created at 0700, only by a simulator acquire), with capacity 1 at every headroom step above 0 and 0 at `critical` (`simulatorCapacity`; `CO_PRESSURE_OVERRIDE=critical-as-warning` turns a critical reading into a warning for this slot as for heavy), so two runs of tests on an iOS simulator never overlap, whatever clone or repo they come from. A command takes the simulator slot first and a heavy slot second, and holds the simulator slot while it waits for heavy, so a second simulator command cannot pass it. One wait budget (`maxWaitMs`) counts across the two slots.

- **Ids.** A simulator holder has an id of its own: the hook's `hook-<tool_use_id>`, else a fresh one, except that a command whose inherited `CO_LEASE_HOLDER` is already a live simulator holder borrows it. A command that inherits a heavy holder's id (its parent holds heavy only, such as a gated `heavy-queue run` or an engine post-check) waits for the slot like any other command, writes `simulator/<fresh id>.json` with `parent` set to that heavy holder, borrows the parent's heavy slot instead of taking a second, and hands the fresh id to its children. A child that inherits the fresh id (a real grandchild) borrows both slots, the heavy one through `parent`; two siblings that inherit only the parent's id do not share a record, so the second waits and the first finishing cannot free the slot under it. A holder released by its owner takes its record with it, and the slot is free again only then.
- **Order and deadlock.** Taking simulator before heavy is a total order for commands that hold neither. A nested command that already holds heavy takes the simulator slot after it, so an unrelated simulator command that holds the slot while it waits for the heavy slot the parent fills would wait on it forever. The unrelated command has not started its command yet, so it yields (wound-wait): the ticket of a waiter that holds heavy carries `holdsHeavy`, a simulator holder that this call wrote and that is still waiting for heavy (never one that only borrowed the slot, which has nothing to give back, and never one that holds heavy itself) releases the slot when it sees one, waits one poll, and queues again, with the wait's `maxWaitMs` still ending it. A `holdsHeavy` ticket ranks ahead of every simulator ticket without it, whatever the priorities, so a yielder, a high-priority one included, can never queue ahead of the waiter it yielded to. The heavy holder a command runs under is read again once it has the simulator slot, so a parent that ended while the command waited does not leave the command holding the slot without yielding.
- **Refusals and messages.** A refusal from the simulator slot has `slot: "simulator"` and counts that slot's holders, and its no-slot line reads `lease: no slot after <n>s (the simulator slot, pressure=<level>, capacity 1, <k> live: <pid> <command>); rerun the command — this is not a test failure`, keeping the prefix ship-dag matches; a refusal from the heavy slot gives the simulator slot back and names none. `onWait` receives `slot: "simulator"` while the command waits for the simulator slot, and `runLeased` prints `lease: waiting <n>s for the simulator slot`. The admitted line adds `, simulator slot <live>/<capacity>`.
- **Holders.** The simulator holder is not gated, suspendable or weighed (those belong to the heavy slot). A detached one (hook mode) is written to outlive the heavy wait (`maxWaitMs` plus 60 s, never past the 660 s cap) and takes the command's own expiry once the heavy slot is admitted; if the hook process is killed during that wait the slot is held until that expiry. `releaseHolder` removes both records, one `release` event each (heavy, then simulator), and events carry `class: "simulator"`. `leaseStatus` reports `simulator: { capacity, live, waiting? }`.
- **Failures.** A simulator directory the lease cannot use (an I/O error) fails open for that slot only: the command still takes its heavy slot. `wait.signal` (an `AbortSignal`) ends a wait with a `stopped` refusal at the next poll and gives the simulator slot back at once and synchronously; `runLeased` aborts it before it re-raises a signal that arrives while it waits, so a killed wrapper never leaves the slot behind.
- **What it covers.** The slot is taken at the lease, not by a lock in a clone's git directory, so it covers a second checkout, `xcodebuild` runs that no wrapper script serializes and other repos. `simctl boot` holds the slot only for the seconds the boot takes, not for the booted simulator's life; launching or installing an app (`simctl launch`, `simctl install`) and wrappers such as `fastlane` or `make` are not matched; the engine's post-check takes no simulator slot.

**Front-end run options.** `runLeased` (`src/lease-run.ts`) takes `gated`, `background`, `suspendable`, `noSuspend` and `priority` on `RunArgs`; only the heavy-queue front end sets them, no `claude-orchestrator-lease` flag does, and the CLI's flags, 100 s default wait and exit 75 are unchanged. `gated` marks the ticket gated. `background` spawns `/usr/bin/nice -n 10 <command>` (high priority included, see Priority below) through `LeaseCliDeps.spawn` with `detached: true`, so the command leads its own process group; the holder records that group as `pgid` (`setChildPid(pid, pgid)`), and SIGINT, SIGTERM and SIGHUP (and the SIGKILL after the 10 s grace) go to the group, each after a SIGCONT. `suspendable` marks the holder `suspendable` unless `noSuspend` is set or `HEAVY_QUEUE_NO_SUSPEND=1` is in `LeaseCliDeps.env` (never `process.env`). Any of the three skips the ancestor hook-slot borrow, because the borrow matches per session, not per Bash call, and would lend a slot outside the gates; the run acquires its own ticket and holder, and an inherited live `CO_LEASE_HOLDER` is still honoured. Run inside a script the hook already leases, the front end therefore waits for a second slot, at worst until the hook's holder expires.

**Priority.** `heavy-queue run --priority high` (`HolderMeta.priority`, an optional `priority` field on the ticket and the holder file, written only as `"high"`; absent, or anything but the string `"high"`, reads as normal) gives one run precedence over the other sessions sharing the lease, in three ways. First in line: a high ticket counts as ahead of every normal ticket whatever their `seq`, tickets of one priority stay in `seq` order, and the gated rule follows it (the next gated start, and its settle time, goes to the highest priority and then the oldest), so a normal waiter treats a younger high ticket as ahead of it and a high waiter does not wait behind an older normal one. Same CPU priority as a normal run: the command is spawned under the same `nice -n 10`, still `detached`, so it leads its own process group (a high run is only ever first in line, never first on the CPU, so it cannot starve the older holders it overtook in the queue), the holder records the `pgid` and signals are forwarded to the group as for any front-end run. Never suspended: the holder is not `suspendable` and no governor ticks for it, as with `--no-suspend`. Every safety limit still applies, because priority changes only who goes next and never how much runs at once: the memory-weight budget, the capacity by step, the CPU gate, the nothing-suspended gate and the step-0 refusal. `tryAcquireLease` writes no ticket, so a priority does not order it (it is admitted only when no ticket counts as ahead, as before), but a holder it admits still records `priority: "high"`; the session class (`acquireSessionLease`) never carries one, and the hook and `claude-orchestrator-lease run` are unchanged. Mixed versions: a client that is already running keeps the code it loaded and ignores the field, so until it exits it may be admitted ahead of a younger high ticket; nothing works around that. Starvation is by design: while high runs keep arriving they can keep normal waiters behind them, and a normal run takes capacity the high runs leave free only when no high ticket is waiting that counts as ahead of it. That holds for gated waiters (heavy-queue runs), which are refused while any gated ticket ahead of them waits, through `behindGated`. An ungated waiter (the hook, `claude-orchestrator-lease run`, the engine's post-checks) is not held behind a gated ticket: it is still admitted while a high ticket waits whenever the live holders, the tickets that count as ahead of it and its own weight fit the budget, and always when the high ticket is not ready.

**Suspending under overload.** A `suspendable` run with `background` (its own process group) governs itself when `LeaseCliDeps.governor` is set (`cliLeaseDeps` sets it; no caller passes `suspendable` yet, so nothing is suspended today): every 2 s (an injectable `governor.every` timer, cleared when the run finishes), once the run is 20 s old, it calls `suspendNewest` (`src/lease.ts`). The signals are sampled before the mutex. Under it, the run is suspended only when it is the newest suspendable running holder (a holder marked suspended, or whose recorded group has any suspension record, whoever wrote it, is not running; the run's own group does not count against itself), never the oldest running holder and never one under 20 s old and never one resumed less than `RESUMED_MIN_RUN_MS` (60 s) ago, the owner's resume included (a holder just resumed is not stopped again at once, which stops a suspend/resume loop; a `resumedAt` later than the clock reads as absent), and only when CPU busy is at or above 0.95 (`cpuBusy`, the one reader of `cpu.json`; an unknown reading never triggers), free memory is at or under 12%, or the step is 0, and at most once per 15 s machine-wide (the `lastSuspend` mark, dated on `LeaseOptions.now`; a mark from the future reads as elapsed). More holders than the step allows is not a trigger, and a lower step stops admissions without suspending. Commands that match `xcodebuild`, `simctl`, `docker`, `podman` or `ssh` (heavy-queue's list) are never marked `suspendable`. The order is: the suspension record (`by: "lease"`, with the reason and the leader's command, through `writeSuspension`), then the holder's `suspended` mark, then the `lastSuspend` mark, all under the mutex, and `SIGSTOP` of the run's own group after the mutex is released; so a group is never stopped without both a record and a mark, and a failed write or signal takes the record and the mark back. No other group is ever signalled, and nothing is sent `SIGTERM`. If the group already has a record from someone else (`writeSuspension` refuses with `code: "EEXIST"` and the record's `by` is not `lease`), the run sends no signal, sets no mark and leaves the record, and returns before it takes the mutex (one `suspensionOf` read per tick); a leftover `by: "lease"` record on a running group is replaced. An owner's record does not block gated admissions, which read only the holder mark. A suspended run prints `lease: paused on purpose (SIGSTOP) while the machine is overloaded; do not kill or re-run it` on stderr. Once a SIGINT, SIGTERM or SIGHUP has been forwarded to the run, its timer clears itself and never suspends, so the command's cleanup is not stopped until the grace SIGKILL. A suspended run's record is removed when the run finishes (a forwarded signal continues the group first), only while it is still the lease's (`by: "lease"`); a failed removal is reported and never keeps the holder from being released. The lease's record has `remindAt` = `at` + 30 min, so at 30 min the watchdog reports a still-stopped lease group twice on purpose: once as a due reminder and once as a lease suspension that old.

**Resuming.** The same governor tick resumes a run it suspended (`resumeOldest`, `src/lease.ts`; the run prints `lease: resumed (SIGCONT) after the machine recovered`). Under the mutex it resumes only when its holder is the oldest suspended holder that has been stopped for `SUSPEND_MIN_STOP_MS` (90 s, by the `at` of its suspension record, so a stop frees the machine for a while before the next tick can resume it; a stop whose reason names only memory or step 0 is not held for it, since it frees no CPU and a stopped job only gets paged out) and whose front end can tick (a dead owner's holder, which `attempt()` continues, does not hold the line, and neither does one whose front end is alive but has stopped beating for 90 s, `HEARTBEAT_STALE_MS`, such as a Ctrl-Z'd shell: its group stays stopped and is not signalled, and it only stops blocking younger holders; the ticking holder itself always counts as able to tick), CPU busy is under 0.80 (`cpuBusy`, well below the 0.95 that suspends, so the load of the one holder just resumed does not read as the overload that stopped it; an unknown reading means not yet, the next tick has a number), the step is at least 1, and there is room: the weights `weigh` gives the running (non-suspended) holders plus this one fit the budget, with admission's `1e-12` slack, so in count mode (`memsize` unknown) it is fewer running holders than the step's capacity. Ready tickets ahead are not counted: a suspended holder goes before waiters. Admission counts a suspended holder's weight among the live ones, so no ticket was ever admitted into its room, and counting tickets here would let a steady queue keep it stopped for good. In count mode the free memory percentage must also be above 20, and a reading with none means not yet. In weight mode there is no separate free test: below `CO_LEASE_RESERVE_PCT` free (default 25%) the room cannot hold, so the effective resume point is the reserve (the suspend trigger, 12% free, is unchanged). When no other holder is running, the minimum stop, the CPU test, step and room do not apply (so a lone suspended holder resumes at once, even at step 0: stopping it relieves no leased load, and a stopped holder is live, so it would otherwise keep gated tickets not ready and the count would refuse every other acquire while load outside the lease holds the CPU up), but memory still does: in count mode free memory above 20%, in weight mode free memory above the reserve (`weigh`'s free budget term positive), or, with no free reading, a budget above 0 (the step's share, so not at step 0). The order is `SIGCONT` of the run's own group after the mutex is released, then the holder's `suspended` mark is cleared, then the record is removed (only a record with `by: "lease"`, through `removeLeaseSuspension`), so a crash leaves a mark or a record on a running group and never a stopped group without either. If the group has no lease record (the owner ran `claude-orchestrator-lease resume`, or replaced the record with their own), the next tick clears the mark whatever the load, with no signal, no `ps` and no mutex, and stamps `resumedAt` like any other resume, so the owner's resume also gets the 60 s run time before the lease may suspend the group again; gated admissions are not held by a mark nothing will clear; an owner's record is never removed. The record is checked again right before the `SIGCONT`, which narrows (but does not close) the window in which an owner's suspend made between the decision and the signal would be undone. `suspend` and `resume` events (`id`, `pgid`, `reason`) go to `events.jsonl` after the mutex, one per signal sent.

**A dead owner's group.** `attempt()` (the hook, the CLI and the engine's post-check acquire) looks, under the mutex and for the heavy class only, for the oldest holder that is marked `suspended`, records a `pgid`, and whose front-end `pid` fails `kill(pid, 0)` with `ESRCH` (a front end that is stopped but alive, including one the owner stopped with its session tree, is a deliberate stop and is left alone), and that no other acquire holds a claim on, and claims it under the mutex by writing `claimedAt` on its holder record (the `suspended` mark stays set), so a concurrent acquire does not pick it too. A claim holds for `DEAD_OWNER_CLAIM_MS` (30 s, well above the lookup's bound); an acquire skips a holder whose claim is younger and takes one whose claim is older, a future-dated `claimedAt` counts as expired, and a wrongly typed one as absent. After the mutex is released, if the lease's record for the group has a non-null `leader` equal to `LeaseOptions.processCommand(pgid)` (`ps -o command= -p <pgid>` in `defaultLeaseOptions`, bounded to `PROCESS_COMMAND_TIMEOUT_MS`, defined in `src/lease.ts` and re-exported by `src/sync-budget.ts`), it sends `SIGCONT` to the group, emits `resume` with `reason: "dead-owner"`, clears the mark and the claim under the mutex and then removes the record. No resume gate applies (CPU, memory, step and room are skipped), because only the owner's own tick could pass one. A null leader, a missing or an owner's record, or a changed command means no signal: the mark and the claim are cleared under the mutex, so the holder is not looked at again on each acquire, and the record stays for the watchdog. A lookup that throws (a `ps` timeout under load), or a `SIGCONT` that throws, means nothing more is done: the claim expires and a later acquire tries again. The lease never rewrites another process's holder file without the mutex: when that last clear finds the mutex busy or its write fails, it warns, the claim is left to expire (the mark stays set on the running group until then) and the record is kept, so a later acquire takes the group again and signals it again. At most one group is continued per `attempt()` (the oldest), so a blocking `ps` runs at most once per acquire; the next acquire takes the next one. Nothing is ever sent `SIGTERM`.

A ticket is eligible while its `pid` is alive and its mtime is within 15 s of the reader's clock (the symmetric rule `isWithinWindow`). A ticket whose process was stopped stops refreshing and is passed over, without being reaped, so it cannot block the line; it keeps its `seq` and is eligible again once the waiter resumes. A ticket whose `pid` is dead, or that cannot be parsed, is reaped by any waiter. A waiter removes its own ticket when it is admitted, when it gives up (`maxWaitMs`, a stop rule, an I/O error) and when `acquireLease` returns or throws. `tryAcquireLease` writes no ticket and is admitted only when a slot is free and no eligible ticket that counts as ahead waits (one whose recorded capacity is at or below the live count, or that recorded `ready: false`, does not count). A nested acquire that names a live holder (`inheritedHolderId`, or a detached id that is already live) is admitted at once and never queues. The hook's 450 s wait is unchanged (past it the command is rerouted through heavy-queue, or denied when heavy-queue is missing), and a rerun after a denial joins at the back. Builds that predate tickets ignore `waiting/`, so one of them can still take a free slot ahead of the line. A holder is live while its heartbeat is fresh, or its recorded child PID is alive and its start is within 2 h of now (a start further in the future is past the bound too). The holder refreshes its holder file's mtime every 30 s from an unref'd timer that release clears, and the heartbeat is fresh while that mtime is within 90 s of now, using the mutex's rule: a future-dated mtime counts as fresh up to 90 s ahead and stale beyond. The heartbeat needs the holder's event loop: a caller that blocks it for 90 s (`execSync`, `spawnSync`) without recording its child's PID through `setChildPid` is reaped while its command still runs, and stays out of the count until it releases, since neither the heartbeat nor `setChildPid` recreates a reaped holder's file. `LeaseOptions.now` must be wall-clock epoch milliseconds, because heartbeats are compared with file mtimes. The wrapper PID is not consulted, so a recycled one cannot pin a slot; a stale heartbeat with no live child is reaped with reason `stale-heartbeat`. A detached holder (`HolderMeta.detached`, used by hook mode) has no wrapper to beat: it records its caller's `id` and `expiresAt`, the PID it records is the session's, and the heartbeat rule never applies to it. It is live while that PID is alive and `expiresAt` is ahead (reaped as `dead-session` when the PID is dead, and as `expired` once `now() >= expiresAt` or when `expiresAt` is more than 750 s ahead: the 660 s cap a writer may set (`DETACHED_TTL_MAX_MS` in `src/lease.ts`), plus 90 s so a small backward clock step never reaps a holder written within the cap). A detached id must match `[A-Za-z0-9_-]{1,160}`, its session PID must be a positive integer below 2^31 and its `expiresAt` finite, or acquiring throws a `TypeError`. Acquiring an id whose holder is already live is admitted at once, with no second holder file or count, so two hook installs handling one call share one slot. `releaseHolder(opts, id)` removes one by id from any process and emits its `release` event; it leaves a non-detached holder and a corrupt file alone, and does not read a lease or holders directory that breaks the directory rule. The lease fails open (an unleased handle and one warning) on a directory I/O error, including a holder file it cannot read, or a mutex busy for 30 s, except at `critical`, where that counts as no free slot; `leaseStatus` then reports no live holders rather than throw. Only an unparseable or malformed holder file, including one whose PID or child PID is not a positive integer below 2^31 or whose `expiresAt` is present but not a finite number, is reaped as corrupt. The directory is created with mode 0700 at the first acquire, never by `defaultLeaseOptions()`; an existing lease, holders or waiting directory this user owns is tightened to 0700, and one that is a symlink, not a directory, or another user's is an I/O error (platforms without uids skip the ownership check). A holder records its caller's label verbatim when given; otherwise it records the command up to and including its first `=` or `://`, followed by `…`, so `NAME=value` credentials and `user:token@` URLs are cut off whatever quoting surrounds them (a marker that is itself split by quotes, such as `https:"//"`, is not seen). The lease does no shell parsing. This is paste-safety for `status` output and the event log, not a security boundary. Secrets with neither marker before them (`-p pass`, `-u user:pass`, `Authorization:` headers) are not removed; pass a label for such commands. The recorded text is truncated to 200 characters. `onEvent` and `warn` run only after the lease releases its mutex. A callback that throws never changes what the lease does, and a throwing `onEvent` is reported once through `warn`.

The lease directory has one rule, in `src/lease-dir.ts`: a real directory (not a symlink) that this user owns, at mode 0700. Every lease record goes through it: `ensureOwnSubdir` creates `holders/`, `waiting/`, `sessions/`, `sessions-waiting/`, `simulator/`, `simulator-waiting/` and `engines/` under it, and `writeLeaseRecord` writes a root-level record (`level.json`, and later ones) only while the directory passes the rule, never creating it and returning `false` when it refuses; the event sink applies the same `isOwnDir` check. `readRecordDir(dir, sub)` is the one read-only reader of a record subdirectory (`suspensions/`, `engines/`): it returns `{ stem, text, mtimeMs }` for each canonical `<pid>.json` (no leading zero, no temp name) and nothing for a missing, symlinked or foreign subdirectory, creating nothing; `readSuspensions` and the watchdog's engine reader validate the bodies on top of it. Every JSON record in the lease directory (tickets, holders, `engines/<pid>.json`, `level.json`) is written with `writeFileAtomic` (`src/atomic-write.ts`): a temp file unique per process and call, mode 0600, an optional mtime applied before the rename, and the temp file removed when the write fails. A new record uses it too, so an unlocked writer never shares a temp name with another process. A writer killed between its write and rename leaves its temp file (`<file>.<pid>.<hex>.tmp`) behind. An acquire removes those whose pid is dead, under the mutex, from its class's holder and ticket directories and the lease root (`headroom.json`, `level.json`, `cpu.json`, `lastAdmit`); `leaseStatus` and the scanners never delete, and a temp file of a live pid stays. The engine registry does the same for `engines/` when an engine starts. `suspensions/` is swept by `writeSuspension` itself, before it writes (the same dead-pid rule), since the lease's acquire does not visit it; its exclusive `writeFileAtomic` write removes its own temp file on every path, and the watchdog's reader writes nothing there. `defaultLeaseOptions(env, { level, warn })` takes two optional overrides: `level` is the sampler to use instead of building one, and `warn` is the one writer for the lease's diagnostics, the sink's, the `CO_LEASE_SLOTS` policy's and the sampler it builds (without it each writes to stderr, and the lease and the sink share one default that prints the message as is, each starting `lease:`). The CLI passes its own `err`, so every line it prints is identifiable: the policy's and the sampler's lines now start `memory-pressure:` (for example `memory-pressure: ignoring invalid CO_LEASE_SLOTS="many"; keeping 4`) and the lease's and the sink's start `lease:`. The injected writer is wrapped once so a throwing one never changes what the lease, policy, sampler or sink does; such a writer is silenced (the lines it throws on are dropped and nothing reports the throw), so pass a bound function, and the `warn` on the returned options is that wrapper, not your function. `defaultLeaseOptions()` wires `onEvent` to `leaseEventSink` (`src/lease-events.ts`), which appends one JSON line per event to `events.jsonl` in the lease directory (`CO_LEASE_DIR`, default `${XDG_STATE_HOME:-$HOME/.local/state}/claude-orchestrator/lease`). It appends only while that directory exists and is one the lease accepts (a real directory this user owns), so read-only modes create nothing and a directory the lease refused gets no write; it appends only to a regular `events.jsonl` (mode 0600), never through a symlink and never waiting on a FIFO. Past 5 MB the file is renamed to a single `events.jsonl.1`, replacing any previous one, and a fresh file starts; when that rename fails, the event is still appended and the sink warns once (a rename that finds the file already rotated by another process is not a failure and is not reported). Two processes that rotate at once can lose one generation of lines. A write failure is swallowed and never fails an acquire or a release. Each line is the lease's event as it is plus `ts` (ISO 8601) and `class` (`heavy` or `sessions`; absent in older lines, which are heavy). Fields by `type`: `acquire` (`id`, `waitedMs`, `level`, `live`, `capacity`, and `override: true` only when `CO_PRESSURE_OVERRIDE=critical-as-warning` actually mapped a `critical` reading to `warning`), `release` (`id`, `heldMs`, `exitCode` when given), `timeout` (`refused` of `max-wait`, `stopped` or `disk-full`, `waitedMs`, and `level` for `stopped`), `reap` (`id`, `reason`: `stale-heartbeat`, `orphan-bound`, `corrupt`, `dead-session` or `expired`, plus any reason a later slice adds, written unchanged), and `fail-open` (`reason` of `io-error` or `mutex-busy`, `waitedMs`, and the error's `code` and `message` for `io-error`), and `blocked` (a refused poll of a ticketed waiter whose reason set, or whose `wouldFitLiveOnly`, differs from its previous poll's, at most 20 per ticket; `src/lease-blocked.ts`). A `blocked` event has `id`, `waitedMs`, `level`, `step`, `reasons` (any of `memory`: the waiter does not fit the budget with the tickets ahead counted; `cpu`, `spacing` and `suspended`: a gate of a gated waiter, only when it held the poll; `behindGated`; `ahead`: a ticket counts as ahead, so it never appears alone; `exclusive`: a live holder or ahead ticket weighs more than the budget, weight mode and step above 0 only; `step0`), `aheadCount`, `wouldFitLiveOnly` (the waiter would have fit against the live holders alone, ignoring the tickets ahead; a gate, `behindGated` or step 0 would still hold a backfill, so it is not by itself an admission), `head` (the first ticket ahead in admission order among the fresh tickets that count as ahead; a stale ticket and one that does not count, such as one whose owner could not be admitted, is never the head: `seq`, and `weight`, `ready` and its own `fits` when known) and, in weight mode, `taken` and `budget` in bytes. An `acquire` after a refusal, and a `timeout` of a waiter that was refused, add `blockedMs` (milliseconds per reason; each interval between two refused polls goes to the earlier poll's reasons) and `backfillMs` (the time of polls where `wouldFitLiveOnly` held and none of `cpu`, `spacing`, `suspended`, `behindGated` or `step0` did); the time before the first refused poll, when the first polls found the mutex busy, is in neither; a waiter admitted at its first poll, and `tryAcquireLease`, write neither. A holder reaped while its command still runs later emits its own `release`, so one id can show both a `reap` and a `release`. The same `override` is recorded in the holder file. `PressureSampler.overridden()` reports it: true when the last level the sampler returned was mapped from `critical`.

- `CO_LEASE_DIR` — see above.
- `CO_LEASE_HOLDER` — the holder id of an admitted lease, passed only in the child's env (`handle.childEnv()`), never set in the holder's own `process.env`. A nested acquire in that child (`defaultLeaseOptions()` reads it as `inheritedHolderId`) is admitted at once while the holder is live. The CLI also sets it itself when it borrows its session's hook slot (see the hook-mode CLI rule); an inherited value takes precedence over that lookup.

#### `claude-orchestrator-lease`

Holds a slot for exactly as long as a command lives, for callers that run heavy commands outside the engine (a main session running a repo's CI, or a command wrapped by hand). Invoke it as `node "${CO_HOME:-$HOME/Developer/claude-orchestrator}/dist/src/cli-lease.js"` (also the `claude-orchestrator-lease` bin):

```
claude-orchestrator-lease [--max-wait <sec>] [--label <text>] -- <cmd> [args...]
claude-orchestrator-lease [--max-wait <sec>] [--label <text>] --shell '<command line>'
claude-orchestrator-lease status
```

- The command runs with inherited stdio and the caller's environment plus `CO_LEASE_HOLDER`. `--shell` always runs `/bin/sh -c`, never `$SHELL`, so shell functions and aliases are unavailable (a `--shell` command that exits 127 gets a hint). Once admitted, `lease: admitted after <n>s (pressure=<level>, <live>/<capacity> live)` goes to stderr.
- `--label` is recorded in the holder in place of the command; use it for anything that starts with `NAME=value` words or carries a secret.
- The command's exit code is passed through. A command that cannot be started exits 127 when it is not found and 126 otherwise (for example, a script with no `#!` line), with the slot released. `SIGINT`, `SIGTERM` and `SIGHUP` are forwarded to the child; if it is still alive 10 s later it gets `SIGKILL`, the slot is released, and the wrapper exits 128+n. A signal that arrives while the wrapper is still waiting for a slot kills it, with nothing held. The child's PID is recorded in the holder, so a wrapper killed with `SIGKILL` keeps its slot while the child lives.
- **Exit 75**: no slot within the wait cap (`--max-wait <sec>`, else `CO_LEASE_MAX_WAIT`, else 100 s, under the Bash tool's 120 s timeout). The message lists who holds the slots; rerun the command, this is not a test failure. While waiting, one progress line is printed per minute. `--max-wait 0` does not wait.
- **Exit 78**: the lease is misconfigured (for example a relative `CO_LEASE_DIR`); the command is not run. Usage errors exit 64. If the lease directory is unusable the command runs unleased after one warning.
- `status` prints `{ level, capacity, live: [{ pid, command, ageSec, suspended?, priority? }], waiting?: [{ seq, label, gated, ready?, priority? }], weights?: { used, budget, free? }, simulator?: { capacity, live, waiting? }, unowned? }` as JSON (`weights` in bytes, only in weight mode; `weights.free` is `{ freeBytes, reserve, settled }`, the inputs of `budget`, present only with a free-memory reading; `unowned` is `{ simulators, claude, others: [{ pid, command, bytes }] }`, the memory the lease does not own: processes under a `CoreSimulator/Devices` or `CoreSimulator/Volumes` path or a `.simruntime` root, `claude` processes other than the direct children of a live session holder (the holder is the engine, so this also leaves out an engine's `claude -p` merge-conflict or decompose run while it holds a session slot), and up to five other processes of 500 MB or more that a heavy holder does not own (its recorded command, or for a hook holder the processes under its session, and their descendants); a simulator booted by a leased `xcodebuild` still counts under `simulators`, since it outlives the command; it comes from a separate `ps` call cached 5 s in `unowned.json`, and is left out when `ps` fails) (`override: true` on a holder admitted while `CO_PRESSURE_OVERRIDE` actually turned a `critical` reading into `warning`). `suspended: true` marks a holder whose group is stopped, and `waiting` lists the heavy class's eligible tickets in admission order, high priority first and then `seq` (`gated`: waits behind heavy-queue's gates; `ready`: they passed at its last poll; `priority: "high"` on a high ticket, and on a high holder in `live`), read without the mutex and without removing any (a ticket of a dead process stays on disk and is left out); it is left out when none waits. `simulator` is the simulator slot's capacity (1, or 0 at `critical`), its live holders and, only while a simulator command waits, its eligible tickets in the same shape. It never creates the lease directory; in an existing one, reading the pressure level refreshes `level.json`.

#### `claude-orchestrator-heavy-queue`

The front end for heavy-queue's syntax (the Python queue at `~/.local/share/heavy-queue/heavy-queue`), backed by the lease, so a command waits in one line instead of two. Invoke it as `node "${CO_HOME:-$HOME/Developer/claude-orchestrator}/dist/src/cli-heavy-queue.js"` (also the `claude-orchestrator-heavy-queue` bin):

```
claude-orchestrator-heavy-queue run --label "<session>: <what>" [--priority normal|high] [--no-suspend] -- <cmd> [args...]
claude-orchestrator-heavy-queue run --label "<session>: <what>" [--priority normal|high] [--no-suspend] --shell '<command line>'
claude-orchestrator-heavy-queue status
claude-orchestrator-heavy-queue watch [--interval <sec>]
claude-orchestrator-heavy-queue stats [--since <duration>] [--json]
```

- `run` calls `runLeased` in-process (`src/lease-run.ts`) with `gated`, `background` and `suspendable`: its own gated holder (no ancestor hook-slot borrow, so inside a script the hook already leases it waits for a second slot, at worst until the hook's holder expires, 11 minutes at most; run it directly in the Bash call), the command under `nice -n 10` in its own process group, and the holder suspendable by the governor unless `--no-suspend`, `HEAVY_QUEUE_NO_SUSPEND=1` or a never-suspend command (xcodebuild, simctl, docker, podman, ssh). `--label` defaults to `unlabelled`. The options come in any order before `--` / `--shell`, each at most once; an unknown `--priority` value or a repeated option is a usage error. `--priority high` changes the run's place in line, its CPU priority and its suspension (see Priority above).
- It waits with no cap: no `--max-wait`, `CO_LEASE_MAX_WAIT` ignored, never exit 75. A waiter holds a ticket in `waiting/`, not a slot. The once-a-minute progress line stays.
- Exit codes: the command's own; usage errors 2; disk full 74; a misconfigured lease 78. `HEAVY_QUEUE_STATE` and `HEAVY_QUEUE_METRICS` are dropped: state is the lease directory, and `events.jsonl` is the record.
- `status` is `claude-orchestrator-lease status` (the same JSON, from `runStatus`), including `suspended` marks, `priority` and the `waiting` tickets in admission order, each with `waitedSec`, the seconds it has waited since its start (the wait its last refused poll recorded plus the ticket's age on the lease clock, so within a second of the true wait; left out for a ticket from a build that records no `waitedMs`). `WaitingTicket.waitedSec` is exported through the types `src/index.ts` already exports. `status` also carries `stats`, the last 24 hours in a few figures (`since`, `started`, `over60s`, `medianWaitSec`, `p90WaitSec`, `maxWaitSec`, `waitedHours`, `heldHours`, `waitedToHeld`, `suspensions`, `timeouts` and `unattributed`, the figures of `stats` for a 24-hour window: its timeouts count heavy and simulator `timeout` events, and its waited hours include simulator timeouts and simulator tickets); it is computed from the log by one `StatsCache` per process (`LeaseCliDeps.queueSummary`, wired in `cliLeaseDeps`), and a log that exists but cannot be read (the lease directory or either file refused as a symlink, FIFO or foreign entry, or failing with an I/O error) puts `"statsError": true` in its place instead, so `status` never fails because of the log and a broken log never shows as an idle queue (a missing log is an empty window, and `stats` keeps reading an unreadable file as absent); with no `queueSummary` dependency neither key is printed.
- `watch` is a live view of the same reading (`statusView`, `src/heavy-queue-watch.ts`): a header with the local time, pressure level, capacity and the memory weights against the budget, the lease's warnings under it (each once, never on stderr, which would write over the screen); a RUNNING table (pid, age, priority, running or SUSPENDED, command); a WAITING table in admission order (seq, priority, the wait so far as `m:ss` or `h:mm:ss` (`?` without a recorded wait), and the gate at the ticket's last poll: `ready`, `blocked`, `ungated`, or `unknown` for a ticket from a build that records no readiness); a SIMULATOR SLOT table (pid, age, command, or `free`) and, while a simulator command waits, a SIMULATOR WAITING table (seq, priority, wait, label), both drawn only when the lease reports the slot; and the unowned memory, each process by its program's name. It redraws every `--interval` seconds (2 by default, 0.1 to 2147483) in the terminal's alternate screen, cut one column short of the width and to the rows (a taller frame ends `… N more lines`), and restores the screen and exits 0 on Ctrl-C, SIGTERM or a closed output pipe. Control characters in a command or label are drawn as spaces. A failed read is drawn as `status unavailable: <reason>` and the watch goes on; a misconfigured lease exits 78 at start, as `status` does. When stdout is not a terminal it writes whole plain frames one after another with no escape codes. The options are built once, so it takes no mutex, ticket or holder, and like `status` a read refreshes the shared pressure reading and the unowned-memory cache only when they are stale; the hook never counts it as heavy (the CLI rule). Under the header (and the lease's warnings) it draws one line from the same `stats`: `last 24 h  412 started  61 waited >60 s  wait median 0:00 p90 6:40 max 2:33:33  waited 31.9 h / held 48.7 h (0.66)  14 suspensions  5 timeouts  (as of 11:59:50)`, or `last 24 h  stats unavailable` for `statsError`, and no line for a view with neither key. It reads the summary from the `statusView` it already draws each frame, so there is no second path: the cache serves a summary for 30 s and recomputes after that whether or not the log changed (so the 24-hour window keeps moving over an idle log), and never more often than that. Public API: `LeaseCliDeps.queueSummary`, `StatsCache` and the `QueueSummary` type (the last two exported from `src/index.ts`).
- `stats [--since <duration>] [--json]` (`src/lease-stats.ts`) summarizes the heavy queue from `events.jsonl` and its rotated `events.jsonl.1`, plus the live queue: `<duration>` is a whole number with `m`, `h` or `d` (`90m`, `24h`, `7d`), from 1 minute to 90 days, default `24h`, anything else exits 2; text tables by default, the same figures as JSON with `--json`; 78 on a misconfigured lease. It takes no mutex, ticket or holder and writes no file of its own, but like `status` its read of the live queue may refresh the shared pressure reading (`headroom.json`, `level.json`, a `pressure.jsonl` line) when that reading is stale; both files are read through `readOwnFile`, so a symlink, FIFO or foreign file reads as absent and never blocks; if a rotation lands between the two reads (both names report one inode), the rotated text is kept so each event counts once. Only heavy-class events count (an event with no `class` is heavy): of the simulator class only `timeout` counts (a command that gave up in the simulator slot), and sessions events are ignored. Definitions: the window is the `since` time to now; a job started is a heavy `acquire` in the window, its wait the event's `waitedMs`; "over 60 s" means more than 60 000 ms; median, 90th percentile and longest are nearest rank (`sorted[ceil(p * n) - 1]`, the lower middle for an even count); priorities are `high`, `normal` and `unknown` (no `priority`: an older build); a high start "passed" a normal job when it falls inside that job's wait `[ts - waitedMs, ts)` or a current normal ticket's wait; hours waited are the overlap with the window of every heavy `acquire`, heavy `timeout`, heavy `fail-open` and simulator `timeout` wait and of each current ticket's wait so far (`waitedSec`); hours held are the overlap of every `release`'s `heldMs` and every live holder's run (suspended time included), so a reaped holder's time is not counted. By owner: the trimmed text of the job's own `label` before its first `:`, cut to 40 characters (no colon or an empty prefix is `(other)`); a heavy-queue run or hook command that gave no `--label` falls under `(no label)` and the engine's post-checks under `post-check` (their `post-check: <ref>` label); an event with no `priority` is `(older build)`, a `fail-open` is `(fail-open)`, and current tickets are `(waiting now)` since an unlabelled ticket's label is command text. Text shows the 15 largest owners and folds the rest into one row; JSON lists all. Labels are the caller's own text and nothing else (never a command line), so they appear in the report as typed. Why jobs waited sums each reason's `blockedMs` over the heavy `acquire` and `timeout` events (interval-weighted; reasons overlap, so shares can pass 100%), with a footer for jobs that waited with no summary. The report also counts suspensions (events and distinct holders), timeouts by refusal, fail-open and reaps, and names what it cannot see: waiters killed or interrupted while waiting write no event, and a reaped holder writes no `release`. Times are computed from the UTC `ts`, shown in local time in text and ISO-8601 UTC in JSON. Public API (`src/index.ts`): `readEventWindow`, `computeQueueStats`, `formatQueueStats`, `EVENTS_FILE` and the `QueueStats` type.

**Cutover runbook.** The PR that adds the front end installs nothing. While the Python script is at the path, the hook keeps taking a slot for `heavy-queue run`; once the shim is there, the hook rule goes inert for it (see the hook's rules below). Do the cutover once, with the owner's go-ahead, since it replaces a file every peer session calls.

1. Build and update the primary checkout (`npm run build`, with `dist/src/cli-heavy-queue.js` present).
2. Wait for an empty queue: `heavy-queue status` shows nothing running and nothing suspended.
3. Write the shim beside the script, then swap it in with atomic renames (`dist/` files are not executable, so a symlink would not run):

   ```sh
   cd ~/.local/share/heavy-queue
   printf '#!/bin/sh\nexec node "$HOME/Developer/claude-orchestrator/dist/src/cli-heavy-queue.js" "$@"\n' > heavy-queue.shim
   chmod 755 heavy-queue.shim
   cp -p heavy-queue heavy-queue.python.bak   # the Python script stays beside the shim
   mv heavy-queue.shim heavy-queue            # atomic: a caller sees the script or the shim, never neither
   ```

   `~/.local/state/heavy-queue` stays as history. Check the swap with `heavy-queue status` and one `heavy-queue run --label cutover -- true`.
4. Roll back by renaming the script back: `mv heavy-queue.python.bak heavy-queue`. The hook rule reads the file at the path for `cli-heavy-queue.js`, so it goes inert by itself and the hook takes a slot for `heavy-queue run` as before; no code is reverted.
5. After the cutover (and once the session slots of #175 are in), update the owner's two memory notes about heavy commands and shared CPU to say the lease is the one line.

#### Suspension records (`claude-orchestrator-lease suspend` / `resume`)

A deliberate stop needs a record a watchdog outside the stopped tree can read, so a recorded stop is told apart from an unexplained one. These are manual commands, for a person or for a session acting on the owner's explicit request; nothing calls them automatically.

```
claude-orchestrator-lease suspend <pgid> --by <who> --reason <why> [--remind <n>m|<n>h] [--record-only]
claude-orchestrator-lease resume <pgid>
```

- `suspend` writes `<lease dir>/suspensions/<pgid>.json` (a `SuspensionRecord`: `{ pgid, by, reason, at, remindAt, leader }`, mode 0600, written and read only through `src/suspensions.ts`; the directory is created at 0700 under the lease's directory rule, so a symlinked or foreign `suspensions/` is refused) and then sends `SIGSTOP` to the group. `remindAt` is `at` plus `--remind` (a positive integer with an `m` or `h` unit, at most `720h`, default `2h`; anything else exits 64). `leader` is the command of the member whose pid is the pgid, or `null` when the leader has exited. `--record-only` writes the record and sends no signal, for a group that is already stopped. If the signal fails the record is removed again.
- `resume` sends `SIGCONT` to the group and then removes the record. With no record it still sends the signal and prints that no record existed; a group that is gone (`ESRCH`) has its record removed.
- Both refuse (exit 1, nothing written, no signal): a pgid that is not a pid, 0 and 1, the caller's own group, the group of any ancestor of the caller (walked through the same scan's `ppid` column; a link missing from the scan, or a chain that does not reach pid 1 within 64 steps, refuses, so a cut-short scan never lets a session stop its own tree), and a group with any member owned by another user. `suspend` also refuses a group with no live members and a group that already has a record.
- Ancestry, group membership, ownership and the leader's command come from one bounded scan of `PS_TABLE_ARGS` (`src/ps.ts`); `kill(-pgid, 0)` is never used as a probe. `ps`, the signals and the clock are injected (`src/suspensions.ts`), so the tests signal only `sleep` children they spawned.

#### Watchdog (`claude-orchestrator-watchdog`)

A stopped engine takes its in-tree stall monitor with it, so the report has to come from outside every tree. The watchdog is a separate bin that sends no signal (its dependencies are `ps`, the clock and the file system):

```bash
claude-orchestrator-watchdog check   # scan once; update watchdog.json, watchdog.log and watchdog.brief
claude-orchestrator-watchdog brief   # print watchdog.brief, then a disk-full line when the lease volume is under 2% free (nothing when all is well)
claude-orchestrator-watchdog print-plist         # print the LaunchAgent plist (refuses from a git worktree)
claude-orchestrator-watchdog print-status-line   # print the status-line shell fragment (spawns no node)
claude-orchestrator-watchdog print-claude-md-line   # print the global CLAUDE.md line on suspend/resume (refuses from a git worktree)
```

Its state lives in the lease directory (`CO_LEASE_DIR`): `watchdog.json` (first-seen-stopped times and the latest findings) and `watchdog.brief` (the findings on one line, empty when all is well; a status line can read it on every refresh; `brief` adds a second, live disk-full line, written to no file) are written atomically; `watchdog.log` is appended (regular files only, symlinks not followed). `check` never creates the lease directory and writes nothing when it is missing, a symlink or another user's. Run it from a scheduler; installing one is a separate step.

- **Scan.** One `ps -axo pid=,ppid=,pgid=,uid=,stat=,etime=,rss=,command=` per run through `ps.ts`, with a 60 s timeout. A scan that throws or returns no rows skips the cycle: the previous state stays and the skip is logged.
- **Scope.** A stopped group (every member's `stat` starts with `T`) that contains or descends from a `claude` process, or belongs to a registered engine. A `claude` process is one whose executable (the first word of its command, by basename) is `claude`; an argument naming claude does not count. A job stopped with Ctrl-Z outside those trees is not reported.
- **Unrecorded stopped group.** Reported 5 minutes after it was first seen stopped (5 to 7 minutes after the stop at a 2-minute interval), unless the group has a valid suspension record (`readSuspensions`: a canonical `<pgid>.json` whose body validates; a partial or invalid record, or one in a symlinked or foreign `suspensions/`, does not count).
- **Engine registry.** A record in `engines/` is fresh while its mtime is within 3 refresh periods (90 s) of the clock. A stale record whose pid has no row in the scan is a dead engine, reported once per `runId`; the record is left in place (it belongs to the engine's directory). A stale record whose pid is alive is a stopped or wedged engine. When its whole group is stopped, the stopped-group rule reports it by its `pgid` (or the scan's `pgid` for its pid when the record holds `null`). Otherwise it is reported as an engine, whatever the group's state: 5 minutes after its last refresh when the engine's own process is stopped (`stat` `T`), and, when it is running, once its record is older than its `stallTimeout` plus 10 minutes (40 minutes at ship-dag's 1800 s default; a healthy engine stops refreshing while a long synchronous command blocks it), never at `stallTimeout` 0, because the engine's sessions share its group and keep it from being stopped throughout. It keeps that report until the stopped-group rule reports the group. A pid counts as the engine's only when its process (by `etime`) started no later than the record's `startedAt`; a later process holds a reused pid, and the engine is reported dead.
- **Due suspension reminder.** A valid record whose `remindAt` has passed while every member of its group is stopped, in any tree (`c.procs`, not the scope above). A due record whose group has no live members is reported once as stale; the record is left in place.
- **Old lease suspension.** A record with `by: "lease"` whose `at` is 30 minutes or more old, whatever the group's state.
- **Silent engine.** A fresh engine record whose activity, the newest mtime among the regular `<logDir>/*.log` files (else `startedAt`), is older than `stallTimeout` plus 10 minutes (40 at the 1800 s default); never at `stallTimeout` 0. Exclusive with the stalled-engine report, which needs a stale record.
- **Idle booted simulator.** A booted device is the `launchd_sim` row whose command names `CoreSimulator/Devices/<udid>/`; its runtime processes count toward its rss total when they descend from that row (rows with an unreadable rss are skipped, and the total is left out when none is readable). It is idle when no `xcodebuild` or `simctl` process runs anywhere in the scan (the same `runsTool` rule the never-suspend list uses, so a command that only names one of them as an argument, such as `grep simctl`, also counts as running and can only hold a report back, never cause one), and is reported once per UDID 5 minutes after it was first seen idle, with `xcrun simctl shutdown <udid>` for the owner to run. At the LaunchAgent's 120 s interval the finding appears 6–8 minutes after the device goes idle: it is first seen idle up to 120 s after it goes idle, and the 5-minute threshold is reached on the third check after that. The watchdog never shuts a simulator down.

**Install runbook.** The package prints; it installs nothing. Each of the three steps below is the owner's, taken with a go-ahead at install time. Run the printers from the primary checkout (`print-plist` and `print-claude-md-line` refuse from a git worktree, whose `dist` is removed at cleanup). `print-plist` names the first absolute `PATH` entry whose `node` resolves to the running one, unresolved (Homebrew's `/opt/homebrew/bin/node`), so the next `brew upgrade node` does not remove it; with no such entry it names the running path (`process.execPath`). A keg-only Homebrew node (`node@22`) is not linked into `bin/`, so run the printer with its `opt` path (`/opt/homebrew/opt/node@22/bin/node dist/src/cli-watchdog.js print-plist`) and put that directory on `PATH`, or the plist names its version-specific `Cellar` path.

1. **LaunchAgent** (`check` every 120 s at background priority, stderr to `<lease dir>/watchdog.err`, and `CO_LEASE_DIR` pinned to the lease directory resolved when it is printed, since launchd's environment has no `CO_LEASE_DIR` or `XDG_STATE_HOME`; print it from the shell whose lease directory the status line reads). Print to a temporary file and move it only when the printer succeeds, so a refusal never truncates an installed plist:

   ```bash
   node dist/src/cli-watchdog.js print-plist > /tmp/watchdog.plist && mv /tmp/watchdog.plist ~/Library/LaunchAgents/com.jakebromberg.claude-orchestrator-watchdog.plist
   launchctl bootstrap gui/$UID ~/Library/LaunchAgents/com.jakebromberg.claude-orchestrator-watchdog.plist
   launchctl kickstart -k gui/$UID/com.jakebromberg.claude-orchestrator-watchdog   # then check that <lease dir>/watchdog.json is non-empty
   ```

   Remove: `launchctl bootout gui/$UID/com.jakebromberg.claude-orchestrator-watchdog && rm ~/Library/LaunchAgents/com.jakebromberg.claude-orchestrator-watchdog.plist`.
2. **Status line:** `node dist/src/cli-watchdog.js print-status-line` prints a shell fragment that prints `watchdog.brief`, the disk-full line and a stale-watchdog line, each only when present, with the 2% threshold filled in and no `node`. The stale line appears when `watchdog.json` is missing from an existing lease directory or its mtime (BSD `stat -f %m`) is older than 3 × the plist's 120 s `StartInterval`; it means the LaunchAgent stopped running `check` (for example its `node` path no longer exists), and the fix is to re-run `print-plist` and reload the agent. Append it to the `statusLine` command in `~/.claude/settings.json`, after a `; ` separator, so it prints as a second line below the existing one; a normal status line is unchanged. The fragment is shell, and the command is a JSON string: escape each `\` as `\\` and each `"` as `\"` when you paste it, and make sure the existing command's output ends with a newline. Remove: delete the fragment from that command.
3. **CLAUDE.md line:** `node dist/src/cli-watchdog.js print-claude-md-line` prints a list item telling sessions to record a deliberate stop with `suspend` and `resume`, never `kill -STOP`, with the checkout's `dist/src/cli-lease.js` named by absolute path (the `claude-orchestrator-lease` bin is on `PATH` only when the package is installed globally). Add it as the last item of the "Machine-wide lease for heavy commands" section of `~/.claude/CLAUDE.md`. Remove: delete the line.

The rules are a list (`RULES` in `watchdog.ts`) of functions from the scan to findings, so a new rule needs no change to the reporters.

#### Hook mode (`claude-orchestrator-lease hook`)

Agents run most heavy commands through the Bash tool, where prompt text cannot enforce a machine-wide limit. `hook` is the command for a user-level Claude Code `PreToolUse`/`PostToolUse`/`PostToolUseFailure` hook on `Bash`: it reads the hook's JSON from stdin (`hook_event_name`, `tool_name`, `tool_use_id`, `cwd`, and `tool_input`'s `command`, `timeout` and `run_in_background`; nothing else) and the environment variables `CO_LEASE_HOOK`, `CO_LEASE_SESSION_PID`, `BASH_DEFAULT_TIMEOUT_MS` and the lease's own, and decides whether the command is heavy. It rewrites a command only to move it to heavy-queue after the 450 s wait (below). Unparseable input, a non-Bash tool, or any error exits 0 silently (hook mode builds its lease options with a silent writer, so a bad `CO_LEASE_SLOTS`, a failed pressure read or an unwritable lease directory prints nothing).

- **What each event does.** All three check `tool_use_id` against `^[A-Za-z0-9_-]{1,128}$` first; an id that fails is malformed input, and the hook does nothing. Holder ids are `hook-<tool_use_id>`.
  - `PreToolUse`, for a heavy command, once the hook has a valid `CO_LEASE_SESSION_PID` and usable lease options (otherwise it does nothing, background calls included; a lease directory that fails only at acquire still denies a background call, while a foreground one fails open): with `tool_input.run_in_background: true` it denies the call (`lease: run heavy commands in the foreground so the lease can track them`). Otherwise it waits up to 450 s for a slot (the printed `PreToolUse` entry has `timeout: 500`, because a hook that times out lets the call through unleased). **Admitted:** it records a detached holder for the Claude Code process and prints the admitted line (`lease: admitted after <n>s (pressure=<level>, <live>/<capacity> live)`, the CLI's own formatter) as `additionalContext`, with no `permissionDecision`, so the normal permission flow runs on the unchanged command. **Not admitted within 450 s:** when heavy-queue is an executable file at its path (`~/.local/share/heavy-queue/heavy-queue`) and is the front-end shim (the same test that exempts `heavy-queue run` from the hook), the hook does not deny. It prints `permissionDecision: "allow"` with an `updatedInput` that replaces the command with `<heavy-queue> run --label "lease-hook: <first 60 characters of the command>" --shell '<the original command, single-quoted>'`, keeps every other field of the call's input (`updatedInput` replaces the whole input object) and sets `run_in_background: true`, since the queue waits with no cap and can pass the Bash tool's 10 minute foreground limit. The queue takes its own slot and returns the command's exit code unchanged; it runs the command with `/bin/sh -c`, so a command that needs the Bash tool's own shell (shell-specific syntax, aliases, functions from its shell snapshot) can behave differently after a reroute. The reason (`lease: no slot freed in 450s, so the command was moved to the heavy-queue; …`) is sent as `permissionDecisionReason` and also as `additionalContext`, since an allow's reason reaches only the debug log. Because the decision is an allow, the rerouted call skips the permission prompt (deny and ask rules still apply). Anything else is a deny with the CLI's no-slot line (`lease: no slot after <n>s … rerun the command — this is not a test failure`) as the reason: a missing, non-executable or non-shim heavy-queue, and every refusal that is not a plain wait that ran out (a full disk, below). Claude Code prefixes every `PreToolUse` deny reason with `PreToolUse:Bash hook error: `, so the model reads `PreToolUse:Bash hook error: lease: no slot after 450s …` (observed on Claude Code 2.1.288); match `lease: no slot after` as a substring, not anchored at the start, and do not read "error" as a broken hook. A full disk (`ENOSPC` or `EDQUOT` from the lease's own write) is never failed open: the hook denies with `lease: the disk is full (ENOSPC); free space before running heavy commands — do not rerun` (not the no-slot line, so a session does not retry), the CLI prints it and exits 74, and `tryAcquireLease` returns `null`; each emits a `timeout` event with `refused: "disk-full"` and writes nothing. `claude-orchestrator-watchdog brief` also reads `statfsSync` on the lease directory's volume when it runs and prints a disk-full line below 2% free, writing no file. Any other I/O error keeps the rule: a fail-open below `critical` (an unwritable directory, a mutex busy for 30 s) writes no holder and prints nothing, so the call runs unleased; at `critical` it counts as no free slot. Without a valid `CO_LEASE_SESSION_PID` the call also runs unleased.
  - `PostToolUse` and `PostToolUseFailure` remove holder `hook-<tool_use_id>` if it exists and is a detached holder. Idempotent, and silent.
  - The holder's liveness PID is `CO_LEASE_SESSION_PID`, which the printed settings line sets from the hook shell's `$PPID` before its pipe (node's own parent inside a pipeline is a short-lived subshell). The holder expires at admission + the call's Bash timeout (`tool_input.timeout`, else `BASH_DEFAULT_TIMEOUT_MS`, else 120 000 ms, capped at 600 000 ms) + 60 s, so at most 660 s after admission, and is reaped as `dead-session` or `expired` (both appear in `events.jsonl`) when the session PID dies or that time passes.
  - **What the lease cannot see.** It tracks the session, not the command's process. A command auto-backgrounded at its Bash timeout fires its release hook while it keeps running, so its slot frees early (observed on Claude Code 2.1.288). A call this hook admitted but another hook or the classifier then refused fires no release hook, so its slot holds until `expiresAt` (3 minutes at the default timeout, up to 11 at 600 s); a user `PreToolUse` hook that blocks an admitted call does the same (neither case has been tested). An interrupted call fires neither `PostToolUse` nor `PostToolUseFailure` (despite the latter's `is_interrupt` field): its holder stays live, counting toward capacity, until `expiresAt` (3 minutes at the default timeout, up to 11 at 600 s), when it is reaped as `expired` (observed on Claude Code 2.1.288 in headless sessions; Esc in the interactive app is untested). If the session exits first, the dead-session rule above reaps it sooner. A killed session fires no release hook either way, and its holder is reaped as `dead-session` at the next acquire (observed on Claude Code 2.1.288). SIGKILL also orphans the running command: its shell and children are reparented to PID 1 and finish unleased, while SIGTERM kills the command's process group (observed on Claude Code 2.1.288). A slot wait is silent: during the 450 s wait the session writes no stream-json output until the hook decides (observed on Claude Code 2.1.288). The engine's detector is `stallTimeout` (`src/engine.ts`, `StallMonitor` on log growth; per-issue `stallTimeout` overrides the config value, `0` disables it) and has no built-in default. The monitor checks the stdout log every 10 s (`STALL_CHECK_INTERVAL_MS`) and adds 10 s per check that sees no growth, so it kills a session up to about 20 s after `stallTimeout` of silence. A `stallTimeout` must be clearly above about 460 s (the 450 s wait plus hook start-up), or it kills a session that is waiting for a slot. An admitted command can also run silently for up to its Bash timeout, which is 600 s at most unless `BASH_MAX_TIMEOUT_MS` is raised (the lease caps the call timeout it uses for `expiresAt` at 10 minutes, see below, and the command itself is not capped), so pick a value above the longest Bash timeout your sessions use, such as the 1800 ship-dag configs use. Releasing a session's other `hook-*` holders on its next `PreToolUse` would shorten an interrupted call's hold, but parallel Bash calls in one session make that unsafe without more design. `PreToolUse` runs before the permission prompt, so the `expiresAt` clock starts there: a call that waits more than about 60 s for a user's approval can be reaped as `expired` while it still runs, and a call the user denies at the prompt fires no release hook and holds its slot until `expiresAt`. A call timeout above 10 minutes (a raised `BASH_MAX_TIMEOUT_MS` or `BASH_DEFAULT_TIMEOUT_MS`) is capped at 10, so such a call's slot frees before it ends. Every lease client that shares the directory must understand detached holders: a lease build from before hook mode part 2 judges `hook-*` holders by the heartbeat rule and reaps them as `stale-heartbeat` after 90 s, so upgrade the engine and any other clients before installing the hook.
- `CO_LEASE_HOOK=on` is the gate. Anything else, including unset, makes the hook a no-op. Set it on engine invocations, or launch a session as `CO_LEASE_HOOK=on claude`.
- A command is heavy by two rules. The matcher errs toward heavy: a miss runs a heavy command unleased, while a false match costs only a wait.
  1. **The CLI rule.** A command whose text contains `cli-lease.js`, `claude-orchestrator-lease`, `cli-heavy-queue.js` or `claude-orchestrator-heavy-queue` anywhere is never heavy, and so is one that names `heavy-queue run` while the file at `~/.local/share/heavy-queue/heavy-queue` contains `cli-heavy-queue.js` (the shim; the Python script there keeps today's behaviour, where `heavy-queue run --shell 'npm run lint && npm test'` takes a slot and the single-command form is light), so the hook never takes a slot for a command whose text names the CLI, and the CLI never waits behind the hook for its own command. This is a whole-text check, not a parse: a CLI reached indirectly, for example through an `npm test` script that wraps its runner in the CLI, is not seen, so the hook takes a slot for `npm test`. The CLI inside does not wait for a second one: before acquiring (when `CO_LEASE_HOLDER` is unset) it looks for a live hook holder (one with `expiresAt` set) whose session PID is one of its ancestors, found by a bounded `ps -o ppid=` walk from its parent, and borrows that slot through the same live-id rule as `CO_LEASE_HOLDER`: it prints `lease: running inside this session's hook slot (hook-<id>)`, passes `CO_LEASE_HOLDER=hook-<id>` to its command, and emits no `acquire` or `release` event. A holder whose session PID is not an ancestor never admits this way, and a failed ancestor lookup falls back to a normal acquire. **Known gap:** the match is per session, not per Bash call, because the CLI cannot see its own `tool_use_id`. A CLI reached through a call the matcher classed light (`./ci.sh` wrapping the CLI) borrows a slot held by a concurrent heavy call of the same session, and runs uncounted while both run. The walk also reaches past the nearest session, so a Claude Code session launched inside another session's heavy call (an engine worker under an outer `make orchestrate`, say) can borrow the outer session's hook slot. A command that borrowed a slot runs uncounted until it ends, even after that slot is released or expires; the release or expiry only stops new borrows. The trade is that a command which only mentions the CLI (`cat …/cli-lease.js; npm test`, `claude-orchestrator-lease status && npm test`) runs unleased, which is no worse than having no hook.
  2. **The raw split.** Everything else is split into segments at `&&`, `||`, `;`, `|`, a single `&`, newlines, `(`, `)`, backticks, `{` and `}` (a backslash-newline is joined first). Quotes, heredocs and comments are not tracked: a separator inside quotes, a heredoc body or a comment still splits, so the text after it can match (that false match costs only a wait), and an apostrophe in a commit message can never hide a later command. Each segment's leading words are stripped one whitespace token at a time, with leading quote characters ignored: `NAME=value` (a quoted value runs to its closing quote), `nohup`, `exec`, `command`, `if`, `elif`, `while`, `until`, `then`, `do`, `else`, `!`, `env`, `time`, `nice`, `timeout` and `taskpolicy` (each also by its path, `/usr/sbin/taskpolicy`), and `sh`/`bash`/`zsh`. After `env`, `time`, `nice`, `timeout` and `taskpolicy` the option tokens (starting with `-`) are skipped before the operand: `-u` and `-C` (`env`), `-n` (`nice`), `-k`/`-s` (`timeout`) and `-t`/`-l`/`-d`/`-g`/`-c`/`-p` (`taskpolicy`) take one separate argument, while `--signal=KILL`, `-n10`, `-10` and `-p` take none, and `timeout` then skips its duration (`timeout -k 5 600 npm test`, `nice -10 npm test`, `env -u FOO npm test`). After `sh`/`bash`/`zsh` the option tokens are skipped up to the flag that ends in `c` (`-c`, `-lc`), and a flag ending in `o` takes an argument (`bash -euo pipefail -c '…'`, `bash --login -c '…'`); a shell with no such flag is the command word. A token after the command word that is wholly quoted, with no other quote inside, is tested without its quotes, so `npm "test"` is heavy, while `""` and `"O'Brien"` keep theirs for git's quoted option values. The command word, with its quotes and any leading path (`./`, `.venv/bin/`) removed, and the rest of the segment are then tested against the patterns. So `out=$(npm test 2>&1)`, `bash -c 'npm ci && npm test'` and `if ! npm test; then …` are heavy. A command word that fails is stripped as well, once per segment, when it looks like the tail of a word that a separator split: it is glued to the `)`, `}` or backtick before it, or it holds an odd number of `"` or `'`. This is a heuristic, not a parse. It makes `PYTHONPATH=$(pwd)/src pytest` and `FOO="a;b" npm test` heavy, and it can still make some prose heavy, which costs only a wait. A tail of punctuation only (`): make …`, `), make …`) is prose and is not stripped, and a contraction's apostrophe (`Let's make`, `don't`, `we're`) is not a quote (any other letter-quote-letter is, so `FOO='a;b'c npm test` stays heavy), so Conventional Commits subjects and contractions in heredocs stay light. When a word still fails in a segment that follows `)`, `}` or a backtick, the matcher scans forward once to the first token with an odd quote count and resumes after it, so a value of several words (`NODE_OPTIONS="--require ${PWD}/setup.js --max-old-space-size=4096" npm test`, `MSG="a $(date) b c" npm test`) no longer hides the command. Documented gaps: an option that takes a value and is not listed (`npm --registry URL test`) hides the command, a multi-word quoted value split at `;`, `|`, `&`, a newline, `(` or `{` (`FOO="a;b c" npm test`: the forward scan runs only after `)`, `}` or a backtick), a single-quoted value whose closing quote is glued to a contraction-shaped suffix (`'s`, `'t`, `'d`, `'m`, `'re`, `'ve`, `'ll`), because the suffix is not counted as a quote (`FOO=a'b;c'd npm test`), a versioned interpreter or an interpreter option before `-m` (`python3.12 -m pytest`, `python -X dev -m pytest`), and a GNU long option that takes a separate argument (`timeout --signal KILL 600 npm test`, `env --unset FOO npm test`) do too. With the default patterns, matching is linear in the length of the command. This is not shell parsing: no expansion, no aliases, no functions.

  Defaults: `npm ci|install|i|test|t`, `npm run test|build|typecheck|lint|ci…`, `npx vitest|jest|tsc|playwright` (npm and npx accept options first: `--prefix`/`-C`, `--workspace`/`-w` and `--package`/`-p` with a value, other options alone or as `--name=value`, as in `npm --prefix app test` and `npx -y tsc`), bare `vitest`/`jest`/`tsc`, `node --test`, `pytest`, `uv run … pytest|mypy`, `mypy`, `python[3] -m pytest|mypy|pip install`, `pip[3] install`, `uv sync|pip install`, `[xcrun] xcodebuild`, `scripts/ios-unit-tests.sh` (a repo's own iOS test wrapper script, alone or run by `bash`, `sh` or `zsh`), `[xcrun] simctl boot`, `swift build|test`, `cargo build|test|check|clippy`, `gradlew`, `go build|test|vet`, `deno test`, `make`, `scripts/test*.sh`, `scripts/ci` (a repo's declared local CI; run it directly, since `sh scripts/ci` makes `sh` the command word and is not heavy). `git push` is never heavy, in any form (owner rule, 2026-12-09): the hook takes no slot for it, reads no hook file and runs no `git` process for it, so a push never waits on the lease and is never denied by it. A chain that holds a push and a separately heavy command is heavy because of that command. Only `git bisect run` and `git rebase -x/--exec` (as heavy as its command) are heavy among git commands. A command that runs tests or apps on an iOS simulator also takes the simulator slot (see Simulator slot above): `[xcrun] xcodebuild` with a `test` or `test-without-building` action (`build-for-testing` alone is not one) and either `-sdk iphonesimulator` or a `-destination` that names `iOS Simulator`, starts with a bare `id=` or is a shell variable (`$DEST`; all taken as a simulator), where `test` is the action and not the value of an option (`-scheme test … build` is a build), `scripts/ios-unit-tests.sh`, and `simctl boot`; a destination with `platform=macOS` or a device (`platform=iOS,…`) is not one, and the same CLI rule applies to the hook. `runLeased` classifies the command it was given (the argv joined with spaces, or the `--shell` text) the same way, even when the text names the CLI. The pre-filter lets these through to `node`. A hook that admits one prints `lease: admitted after <n>s (pressure=<level>, <live>/<capacity> live, simulator slot 1/1)`, and, for a wait of 450 s on the simulator slot, reroutes through heavy-queue like the heavy slot, or denies with the no-slot line that names it when heavy-queue is missing. Both holders are released together on `PostToolUse` and `PostToolUseFailure`. A pattern must end at a word boundary: it is not followed by a word character, `.`, `/` or `-`, so `./make/foo.sh` and `vitest.config.ts` are not heavy. Extra patterns from `CO_LEASE_PATTERNS_FILE` are tested at the same command word with the same end boundary, so an extra `pnpm run test` does not match `pnpm run test-unit`; write `pnpm run test[\w:-]*` to include it. The matcher is exported as `isHeavyCommand(command, extraPatterns?)`.
- `CO_LEASE_PATTERNS_FILE` names a JSON array of extra patterns (regex sources, tested at the same command word). A missing or malformed file, or a pattern that is not a regex, adds nothing.
- `claude-orchestrator-lease hook --print-settings-entry` prints the `hooks` settings to install as JSON: one `Bash` entry each for `PreToolUse` (`timeout: 500`), `PostToolUse` and `PostToolUseFailure`. Each runs the gate and a word pre-filter in the shell, so most Bash calls never start `node` (the pre-filter is bypassed while `CO_LEASE_PATTERNS_FILE` is set). The pre-filter is `grep -E` over the whole hook JSON, so on `PostToolUse` it also sees the tool's output; each default pattern contributes a short ERE that every command it matches contains (`git.*(bisect|rebase)`, `node --test`, `go (build|test|vet)`, `uv (sync|pip)`, and the bare tool names, which must end at a word boundary, so `tsconfig.json` and `git status` never start `node`). The line points at the `cli-lease.js` of the build that printed it, not at `CO_HOME`: that path is the printing build's own location, so print the entries again and install them after that build moves (a removed worktree, a cleared npx cache, a rebuilt `dist/`). When the file is gone, a call that passes the pre-filter exits 0 and prints one stderr line naming the path and saying to print and install the entries again, instead of a stack trace. Two installs from different builds each run for every call; they share one slot, because an id whose holder is live is admitted at once. Installing it is your step; nothing here edits `~/.claude/settings.json`.

## Quick Start

### 1. Create a YAML config

```yaml
# orchestrator.yaml
name: "My Orchestrator"
configDir: "./my-orchestrator"
worktreeDir: "./worktrees"
projectRoot: "."
stallTimeout: 1800
allowedTools: [Bash, Read, Write, Edit]

branchPrefix: "feature/"
retryableStatuses: [failed, interrupted]
promptTemplate: "./prompt.md"       # supports {{ISSUE_NUMBER}}, {{SLUG}}, {{DESCRIPTION}}, {{projectRoot}}
claudeArgs:
  - "--add-dir"
  - "{{projectRoot}}"

postSessionCheck:
  commands: ["npm test", "npx tsc --noEmit"]
  cwd: "scripts"                    # relative to worktree root

summary:
  title: "Status"
  columns:
    - { header: "Issue", width: 6, value: "issue.number", prefix: "#" }
    - { header: "Description", width: 30, value: "issue.description" }
    - { header: "Wave", width: 6, value: "issue.wave" }
    - { header: "Status", width: 14, value: "status" }

issues:
  - { number: 1, slug: setup, dependsOn: [], description: "Initial setup" }
  - { number: 2, slug: api, dependsOn: [1], description: "Build API layer" }
  - { number: 3, slug: ui, dependsOn: [1], description: "Build UI components" }
  - { number: 4, slug: deploy, dependsOn: [2, 3], description: "Deploy to prod" }
```

Paths are resolved relative to the YAML file's directory. Most hooks are derived automatically from the YAML fields (branch naming, retry logic, summary table, prompt interpolation, etc.).

### 2. Wire it up

`setUpWorktree` and `removeWorktree` have no universal default and must be provided as hook overrides:

```typescript
// orchestrate.ts
import { createMain, loadYamlConfig } from "@funlandresearch/claude-orchestrator";
import type { HooksOverride } from "@funlandresearch/claude-orchestrator";

const hooksOverride: HooksOverride = {
  async setUpWorktree(issue) { /* create git worktree + install deps */ },
  async removeWorktree(issue) { /* remove git worktree */ },
};
```

#### Cross-repo checkouts: `deriveWorktreeHooks`

For a DAG that spans repos, wiring `setUpWorktree`/`removeWorktree` by hand is repetitive. `deriveWorktreeHooks` packages the common shape — locate each issue's checkout, fork a branch off that repo's own base branch, and place the worktree in the sibling `<repo>-worktrees/` directory:

```typescript
import { deriveWorktreeHooks } from "@funlandresearch/claude-orchestrator";
import type { HooksOverride } from "@funlandresearch/claude-orchestrator";

// Defaults: reposDir = ~/Developer/WXYC, branch = orchestrator/<slug>,
// base branch derived per-repo from `git rev-parse --abbrev-ref origin/HEAD`.
const hooksOverride: HooksOverride = { ...deriveWorktreeHooks() };
```

Each issue's `repo` (`owner/repo`, e.g. `WXYC/library-metadata-lookup`) resolves to the checkout `<reposDir>/library-metadata-lookup` — the owner is the parent directory. The base branch is **derived, never assumed**: a repo whose `origin/HEAD` points at `master` (such as `wxyc-ios-64`) forks from `origin/master`, while repos on `main` fork from `origin/main`. Forking from the `origin/` remote-tracking ref (rather than the local branch of the same name) starts each worktree from the freshest fetched state. Override any of `reposDir`, `repoOf`, `worktreeRoot`, `baseBranchOf`, or `getBranchName` to fit a different layout:

```typescript
const hooksOverride: HooksOverride = {
  ...deriveWorktreeHooks({
    reposDir: "/srv/checkouts",
    baseBranchOf: (repoDir) => (repoDir.endsWith("wxyc-ios-64") ? "origin/master" : "origin/main"),
  }),
};
```

**Warm slots.** A repo whose default branch (`origin/HEAD`) has `scripts/worktree-slot.sh` keeps a pool of warm worktrees, and `deriveWorktreeHooks` takes one instead of creating a fresh worktree: `setUpWorktree` runs the script's `acquire --base <the repo's base ref> --label <slug> <branch>` and uses the path it prints (a slot is `<root>/slot-<n>/<checkout folder>`, one folder deeper than `<repo>-worktrees/<slug>`), `getWorktreePath` finds it again by its branch, and `removeWorktree` runs `release <path>` (never `--force`; a refusal is logged and the slot stays held); the fresh path is removed as before, and any other worktree that has the branch checked out is left alone with a warning. When `acquire` fails, because every slot is held or for any other reason, it logs one `[worktree-slots]` line and creates the fresh worktree as before. A repo without the script is unchanged. No `--pid` is passed unless you set `slots: { pid: () => … }`: a slot whose pid is gone is taken over by the next `acquire` once its tree is clean, and the engine's own pid is gone when the wave ends while the PR is still being reviewed, rebased and merged, so by default a slot stays held until `release` (a crashed engine leaks its slots until `release --force`). `slots: false` turns the whole thing off; `slots.env`, `readScript`, `runScript` and `warn` are the seams.

`deriveWorktreeHooks` only lays out the worktree; it installs no dependencies. When a repo's `postSessionCheck` needs them (e.g. `npm test`), wrap `setUpWorktree` to install after the worktree exists:

```typescript
const wt = deriveWorktreeHooks();
const hooksOverride: HooksOverride = {
  ...wt,
  async setUpWorktree(issue) {
    await wt.setUpWorktree(issue);
    execFileSync("npm", ["ci"], { cwd: wt.getWorktreePath(issue), stdio: "pipe" });
  },
};
```

createMain({
  configs: {
    myconfig: (projectRoot) =>
      loadYamlConfig(`${projectRoot}/orchestrator.yaml`, { hooksOverride }),
  },
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
```

#### Per-repo settings: the `repos:` map

`deriveWorktreeHooks` places each repo's worktree correctly; the `repos:` map handles the other half — that each repo has its own base branch, CI profile, and collision domains. Keyed by `owner/repo`, every entry may override `baseBranch`, `postSessionCheck`, `sequentialPaths`, and `appendableFiles` for the issues that declare that `repo` (or inherit it from `defaultRepo`):

```yaml
defaultRepo: WXYC/Backend-Service
baseBranch: main                       # top-level default for every repo
postSessionCheck:
  commands: ["npm run ci:testmock"]    # default check profile
repos:
  WXYC/wxyc-ios-64:
    baseBranch: master                 # iOS forks from master, not main
    postSessionCheck:
      commands: ["xcodebuild test -scheme WXYC"]
  WXYC/library-metadata-lookup:
    postSessionCheck:
      commands: ["ruff check .", "pytest -q"]
issues:
  - { number: 924, slug: lml-perf, dependsOn: [], description: "...", repo: WXYC/library-metadata-lookup }
  - { number: 685, slug: ios-tab, dependsOn: [924], description: "...", repo: WXYC/wxyc-ios-64 }
```

Resolution is **replace, not deep-merge**: an entry that sets `postSessionCheck` uses only its own commands, and one that omits a field inherits the top-level value for it. The resolved `baseBranch` flows into that repo's collision diffs, counter seeding, **and the merge step's intra-wave rebase** — so a merged iOS PR is rebased onto `origin/master` and a Backend-Service one onto `origin/main`, and each PR's conflict-resolution prompt names its own base. (Without this, a cross-repo `after-wave` merge would rebase every PR onto `origin/main`, which doesn't exist for a `master`-based repo.) Collision detection also considers only same-repo peers, since files in different repos can't collide. A `repos:` key that no issue references (nor `defaultRepo`) is a hard load error — an unused key is almost always a typo that would otherwise silently leave the real repo on the wrong base branch.

#### Per-issue model & effort

Each issue runs its own implement session, so each picks its own model and effort tier rather than sharing one model for the whole run. The default is **Sonnet**, with effort set by an optional `complexity` tag (`mechanical`→`low`, `normal`→`medium`, `complex`→`high`). Set `defaultModel`/`defaultEffort` at the top level to move the baseline, and override per issue with `model`, `effort`, or `complexity`:

```yaml
defaultModel: sonnet     # baseline model for every issue (default: sonnet)
defaultEffort: medium    # baseline effort when an issue sets neither effort nor complexity

issues:
  - { number: 1, slug: bump-dep, dependsOn: [], description: "Bump lodash", complexity: mechanical }   # sonnet / low
  - { number: 2, slug: api, dependsOn: [1], description: "New endpoint", complexity: normal }           # sonnet / medium
  - { number: 3, slug: migration, dependsOn: [1], description: "Schema change", complexity: complex }   # sonnet / high
  - { number: 4, slug: hairy, dependsOn: [1], description: "Concurrency rework", model: opus, effort: max }
  - number: 5
    slug: ios-feature
    dependsOn: [1]
    description: "iOS On Tour tab"
    repo: WXYC/wxyc-ios-64
    extraDirs: ["../wxyc-shared"]   # extra read-only dirs (`--add-dir`); relative paths resolve against the config file
```

Precedence for effort is explicit `effort` → `complexity` tier → `defaultEffort` → `medium`. A [CI-failure retry](#ci-failure-retry) bumps effort one tier per attempt (capped at `max`) while keeping the model — subject to the guardrail below. That guardrail: a Haiku-class model resolved to `high` effort or above is promoted to Sonnet instead — a weak model straining costs more per token than a stronger model deliberating less. `model` accepts an alias (`haiku`/`sonnet`/`opus`) or a full model id.

On the implement and retry spawns, a config's `claudeArgs`/`getClaudeArgs` output is appended after these, so it can still override the model via the CLI's last-`--model` rule; the merge-conflict resolver always runs at the issue's own tier. This Sonnet-tiered baseline replaces the previous hardcoded Opus for **every** config, including a programmatic `OrchestratorConfig` with no `model`/`defaultModel` — a bare config that ran Opus before now runs Sonnet. Set `model: opus` (per issue) or `defaultModel: opus` (run-wide) to opt back in.

#### Mode-nodes: `deploy` / `publish` / `gate`

Not every DAG node is a code change. A **mode-node** runs a configured shell `command` instead of spawning a Claude session — no worktree, no model/effort — so a cross-repo run can model deploy/publish steps as first-class nodes with real dependency ordering. Its `command`'s exit code is the outcome: `0` marks the node succeeded (releasing its dependents), any non-zero marks it failed (the node records the real exit code and logs the command's `stderr`/`stdout`, so a failed deploy is diagnosable). Because the command is the whole node, prefer a self-contained trigger (`gh workflow run …`) over anything that assumes a checkout. The command is bounded by the node's `stallTimeout` (per-issue, else the config default; `0` disables the bound) so a hung command is killed instead of hanging the engine (it runs asynchronously, so the event loop and the lease heartbeats keep running while it does) — set it higher for a command that legitimately blocks, e.g. one that waits on a deploy. A bounded command is unattended: it runs in its own process group and session, so it has no controlling terminal and an interactive `sudo`, `ssh` or `git` credential prompt fails at once instead of asking you (use non-interactive credentials), and signals sent to the engine's process group (a group `SIGKILL`, a `claude-orchestrator-lease suspend` `SIGSTOP`) do not reach it. A timeout sends the group `SIGTERM`, then `SIGKILL` 5 s later, whether or not the shell has already exited (the kill is cancelled only once no member of the group is left); if the engine exits first, any group still live gets `SIGKILL` at once. Mode-node commands are not lease holders, so lease suspension does not apply to them.

```yaml
issues:
  - { number: 924, slug: lml-perf, repo: WXYC/library-metadata-lookup, dependsOn: [], description: "LML lane isolation", complexity: complex }
  - number: 1
    slug: deploy-lml
    repo: WXYC/library-metadata-lookup
    mode: deploy
    command: "gh workflow run deploy.yml -R WXYC/library-metadata-lookup"
    dependsOn: [924]                       # deploys only after the implement node lands
  - number: 82
    slug: canary-validate
    repo: WXYC/wxyc-canary
    mode: gate
    command: "gh workflow run canary-smoke.yml -R WXYC/wxyc-canary"
    dependsOn: [1]                         # validates the live deploy
```

`mode` accepts `deploy`, `publish`, or `gate` (an unrecognized value is a load error). A mode-node never has a PR, so the merge step skips it, and cleanup leaves it alone.

A bounded command (one with a timeout) runs unattended in its own process group. If it exits 0 but leaves a background member in that group that holds no output pipe (for example `./start-preview.sh > log 2>&1 &`), the node resolves when the shell closes, the member has no time bound, and it is SIGKILLed, with no SIGTERM and no grace, when the engine exits. This differs from the old `execSync` run, which left such a member running after the engine exited. To detach work for good, move it out of the group (`setsid`, or `nohup` in a new session).

##### The cutover gate (cross-repo HITL)

"Satisfied" isn't "consumable" across a repo boundary: a merged upstream PR isn't live downstream until it's published or deployed. So before releasing an issue, the engine stops for a **cutover confirmation** when either:

- the issue is a **command-less mode-node** — a pure manual gate (`mode: gate` with no `command`) the engine can't run itself, e.g. "deploy by hand, then confirm"; or
- the issue has a **bare cross-repo dependency** — a dep in another repo that's a plain Claude node. (If that cross-repo dep is instead a mode-node, no extra confirmation is needed: a command node's exit-0 *is* the cutover, and a manual gate's own confirmation already served as one.)

Confirmation comes from an optional `confirmCutover(issue, reason)` hook (return `true` to release, `false` to hold). **When the hook is absent, gated issues hold** — they're left `pending`, their dependents skip, and a later full re-run (`run-all`, once the upstream is live or with the hook wired) re-evaluates the gate and picks them up. Note that `--retry-failed` does **not** resume a held gate — a held gate is `pending`, not `failed`, so only a full `run-all` revisits it; the end-of-run summary lists what was held. This is the conservative default: a cross-repo run must wire `confirmCutover`, or model explicit command mode-nodes, to progress unattended. So `publish → BS consumes → deploy → canary` flows automatically when the publish/deploy/canary steps are command mode-nodes, and only a raw cross-repo hand-off pauses for a human.

### 3. Run it

```bash
npx tsx orchestrate.ts myconfig              # Run all waves (up to 4 in parallel)
npx tsx orchestrate.ts myconfig --plan       # Preview the wave partition (read-only)
npx tsx orchestrate.ts myconfig --parallel 8 # Run up to 8 issues concurrently
npx tsx orchestrate.ts myconfig --no-adaptive # No hysteresis; session-pool steps 1-3 read as 4 (critical still stops)
npx tsx orchestrate.ts myconfig --status     # Show status table
npx tsx orchestrate.ts myconfig --wave 1     # Run wave 1 only
npx tsx orchestrate.ts myconfig 1 2 3        # Run specific issues
npx tsx orchestrate.ts myconfig --retry-failed
npx tsx orchestrate.ts myconfig --merge      # Merge succeeded PRs
npx tsx orchestrate.ts myconfig --watch      # Live dashboard
npx tsx orchestrate.ts myconfig --detach     # Run in background
npx tsx orchestrate.ts myconfig --tail       # Reattach to background run
npx tsx orchestrate.ts myconfig --cleanup    # Remove worktrees and logs
```

## Programmatic Configuration

For full control, you can skip the YAML file and build configs in TypeScript:

```typescript
// orchestrate.ts
import { createMain, validateConfig, createPrintSummary } from "@funlandresearch/claude-orchestrator";
import type { IssueSpec, OrchestratorConfig } from "@funlandresearch/claude-orchestrator";

const ISSUES: IssueSpec[] = [
  { number: 1, slug: "setup",  dependsOn: [],  description: "Initial setup" },
  { number: 2, slug: "build",  dependsOn: [1], description: "Build pipeline" },
  { number: 3, slug: "deploy", dependsOn: [2], description: "Deploy to prod" },
];

function createMyConfig(projectRoot: string): OrchestratorConfig {
  return validateConfig({
    name: "My Orchestrator",
    configDir: `${projectRoot}/my-orchestrator`,
    worktreeDir: `${projectRoot}/worktrees`,
    projectRoot,
    stallTimeout: 1800,
    issues: ISSUES,
    hooks: {
      showHelp() { console.log("Usage: npx tsx orchestrate.ts myconfig [options]"); },
      shouldSkipIssue() { return { skip: false }; },
      isRetryableStatus(s) { return s === "failed" || s === "interrupted"; },
      async preflightCheck() {},
      async preRunSetup() {},
      async setUpWorktree(issue) { /* create git worktree */ },
      async removeWorktree(issue) { /* remove git worktree */ },
      getWorktreePath(issue) { return `${projectRoot}/worktrees/${issue.slug}`; },
      getBranchName(issue) { return `feature/${issue.slug}`; },
      async interpolatePrompt(issue) { return `Fix issue #${issue.number}: ${issue.description}`; },
      getClaudeArgs() { return []; },
      printSummary: createPrintSummary({
        title: "Status",
        columns: [
          { header: "Issue", width: 6, value: (i) => "#" + i.number },
          { header: "Description", width: 30, value: (i) => i.description },
          { header: "Status", width: 14, value: (_, s) => s },
        ],
      }),
    },
  });
}

createMain({
  configs: { myconfig: createMyConfig },
}).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
```

`ConfigFactory` accepts both sync and async return values, so `loadYamlConfig` (async) and `validateConfig` (sync) both work directly with `createMain`.

## Architecture

The engine uses dependency injection for all external interactions:

- **`StatusStore`** - Read/write issue statuses (file-backed or in-memory)
- **`MetadataStore`** - PR URLs, exit codes, timing, files changed
- **`DeathStore`** - Append-only record of the rows whose engine died while they were `running`
- **`ProcessRunner`** - Spawn Claude processes
- **`Logger`** - Console output
- **`OrchestratorHooks`** - Project-specific behavior (worktree setup, prompts, etc.)

All behavioral tests run in-memory without spawning real processes.

### What `succeeded` means

`succeeded` is a claim that the run's work landed, not that its process exited cleanly — an agent that ends its turn mid-task exits 0. Before recording it, the engine counts commits on the issue's branch (`git rev-list --count origin/<base>..HEAD`, with `<base>` from the `getBaseBranch` hook); a clean exit over a branch holding zero commits is recorded as `failed`. When the count can't be determined at all — worktree already removed, no `origin/<base>` ref, git unavailable — the engine warns and leaves the session's own result in place. Only positive evidence of zero commits downgrades a run.

The PR a session opened is recovered by scraping its log, and is verified before it is recorded. Candidates are filtered to the issue's own `owner/repo` — which requires a repo to compare against, so the filter applies only when the issue carries a `repo` or the run sets `defaultRepo`; without either, every PR URL in the log stays a candidate and the identity check below is the only thing standing between a quoted URL and the store. Each candidate is then checked newest-first with `gh pr view <n> --repo <owner/repo> --json state,headRefName`, which must confirm the PR exists, is open, and has this run's branch as its head; the first that passes is recorded. Verifying more than one matters because the log is appended across retries and a same-repo PR URL can be printed *after* the real one (upstream handoff notes quoted into `UPSTREAM_CONTEXT` do exactly that), so a single rejection is not proof the session opened nothing. If none verify, the scrape is dropped with a warning and existing metadata is left untouched. This matters beyond reporting — `--merge` hands `metadata.prUrl` straight to `gh pr merge`, so a PR URL merely quoted somewhere in a multi-megabyte transcript must never reach it.

### Wave Scheduling

Issues declare dependencies via `dependsOn`. The engine computes waves using
topological sort: wave 1 has no dependencies, wave 2 depends on wave 1, etc.
Within a wave, issues run in parallel up to `--parallel N`.

#### Caveat: parallel issues that produce sequentially-numbered files

Two issues running in the same wave each see the same `origin/main` checkout. If both create a sequentially-numbered file by reading the highest existing number and adding one (Drizzle migrations `NNNN_*.sql`, Rails-style migrations, knex, append-only changelogs, etc.), they will independently pick the **same** number. The collision only surfaces at merge time, requiring manual renumbering of the second PR.

Workaround: mark issues that produce these artifacts as `serial: true` in YAML (or set `serial: true` on the `IssueSpec` programmatically). A serial issue runs alone in its own wave — no other issue runs in parallel with it. Within each base wave, all non-serial issues run together first, then each serial issue runs by itself in issue-number order. Issues in later base waves wait until all serials in earlier base waves finish.

```yaml
issues:
  - { number: 1, slug: schema-column,  dependsOn: [], description: "Add column X", serial: true }
  - { number: 2, slug: scheduled-job, dependsOn: [], description: "Add cron job", serial: true }
  - { number: 3, slug: ui-tweak,      dependsOn: [], description: "Tweak button" }             # runs in parallel with #4
  - { number: 4, slug: docs-update,   dependsOn: [], description: "Update README" }            # runs in parallel with #3
```

This is a brute-force serialization — an issue that only depends on a non-serial sibling will still wait until any serial siblings in the same base wave finish. Use it sparingly, only on issues that genuinely conflict on shared sequential state.

#### Detection: `sequentialPaths` collision check

For projects that don't want to give up parallelism but do want a safety net, configure `sequentialPaths` to detect collisions in `postSessionCheck`. After each session completes successfully (and any configured `commands` pass), the orchestrator scans the current branch's added files matching the pattern, then walks peer worktrees and `origin/<baseBranch>` for the same captured key. On a collision, the session is marked failed; if `retryOnCheckFailure` is enabled, the failure context — including the suggested next-safe number — is injected into the retry prompt.

```yaml
baseBranch: main           # optional, defaults to "main"; override per repo under `repos:`
sequentialPaths:
  - dir: shared/database/src/migrations
    pattern: "(\\d{4})_.*\\.sql"
```

`baseBranch`, `postSessionCheck`, `sequentialPaths`, and `appendableFiles` can all be overridden per repo via the [`repos:` map](#per-repo-settings-the-repos-map) — in a cross-repo DAG the scan targets each issue's repo base branch (iOS `origin/master`, others `origin/main`) and only same-repo peers.

The pattern must compile as a JavaScript regex and contain at least one capture group; group 1 is the unique key (typically a zero-padded number). Multiple `sequentialPaths` entries are independent number spaces.

If the `git fetch origin <baseBranch>` that precedes the scan fails or times out, the scan still runs against the locally known `origin/<baseBranch>` and logs one `[collision-check]` warning that the base may be stale.

This is **detection, not synchronization**. Two parallel issues finishing near-simultaneously can both fail the check; that's the documented limitation. Detection complements `serial: true` rather than replacing it: keep `serial: true` for high-collision-risk issues, and let detection catch the rest.

#### Coordination: `sequentialDomains` + `claim` CLI

For guaranteed-unique numbering — the synchronization that detection alone can't provide — configure `sequentialDomains` and instruct agents to claim a number from the orchestrator instead of computing one locally. The orchestrator hands out monotonically-increasing numbers per domain, persisted in `<configDir>/counters/<domain>.json`, with a per-domain lockfile so concurrent claims (across parallel sessions or the orchestrator's `--detach` background mode) are safe.

```yaml
baseBranch: main
sequentialDomains:
  migrations:
    paths:
      - dir: shared/database/src/migrations
        pattern: "(\\d{4})_.*\\.sql"
    width: 4   # zero-padding for the formatted output (e.g. "0057")
```

When `sequentialDomains` is set, the orchestrator exposes a `{{CLAIM_NUMBER}}` template variable that resolves to a partial command:

```
node /abs/path/to/dist/src/cli-claim.js --config <yaml> --issue <n> --domain
```

Your prompt template instructs the agent to invoke the helper with the desired domain appended, e.g.:

```text
Before writing a migration file, claim a number:

  num=$({{CLAIM_NUMBER}} migrations)

Then write the file as `shared/database/src/migrations/${num}_<slug>.sql`.
```

The helper prints just the formatted number (`0057`) to stdout. Claims are idempotent per `(domain, issueNumber)` so a retry of the same session reuses the same number rather than burning a new slot.

On the first claim for a domain the counter is seeded by scanning `origin/<baseBranch>` for the highest existing key, so `0001-0056` already on `main` correctly produces `0057` as the first hand-out. The seed runs once per domain; if migrations are merged out-of-band between orchestrator runs, delete the affected `<configDir>/counters/<domain>.json` to force a re-seed.

`sequentialDomains` and `sequentialPaths` are independent and complementary: claim is the primary synchronization, detection is the backstop in case an agent skips the claim step. Both can be configured together.

### Hook Interface

Each config provides an `OrchestratorHooks` object:

| Hook | Description |
|------|-------------|
| `showHelp()` | Print usage text |
| `shouldSkipIssue(issue)` | Return `{ skip, reason? }` to skip issues |
| `isRetryableStatus(status)` | Which statuses `--retry-failed` retries |
| `preflightCheck()` | Validate environment before running |
| `preRunSetup()` | One-time setup (e.g., cache issue bodies) |
| `setUpWorktree(issue)` | Create git worktree and install deps |
| `removeWorktree(issue)` | Remove git worktree |
| `getWorktreePath(issue)` | Return worktree directory path |
| `getBranchName(issue)` | Return branch name for the issue |
| `interpolatePrompt(issue)` | Build the Claude prompt |
| `getClaudeArgs(issue)` | Extra CLI args for claude |
| `printSummary(issues, getStatus)` | Display status table |
| `postSessionCheck?(issue, path, ctx?)` | Optional post-session validation (returns `PostCheckResult` with `passed`, `summary`, `output`, and `stopped` when it did not run at `critical` memory pressure). `ctx` is a `PostSessionCheckContext` (`{ lease?: LeaseOptions; runningSessions?(): number }`): with `ctx.lease` a check takes one lease slot with `acquireLease({ ...ctx.lease, inheritedHolderId: undefined }, …)` (`stopWhen` from `stopAtCritical(level, live + runningSessions())`), must report each child's PID through `setChildPid`, and must not block the event loop. A check that ignores `ctx.lease` runs unleased. |
| `onStatusChange?(issue, old, new)` | Optional hook called on every status transition (used by label sync) |

### Agent-to-Agent Communication

Upstream agents can write a `HANDOFF.md` file in their worktree root. When downstream issues start, the orchestrator reads `HANDOFF.md` from each dependency's worktree and injects the content into the prompt template via `{{UPSTREAM_CONTEXT}}`.

### GitHub Integration

- **Issue comments**: Set `issueComments: { repo: "owner/repo" }` in YAML to post run summary comments on GitHub issues after each run.
- **Label sync**: Set `labelSync: { prefix: "orchestrator" }` in YAML to sync status labels (e.g., `orchestrator:running`, `orchestrator:succeeded`) on GitHub issues as statuses change.

### CI Failure Retry

Set `retryOnCheckFailure: { maxRetries: 2 }` in YAML to automatically retry agent sessions when `postSessionCheck` fails. The failure output is injected into the retry prompt so the agent has context to fix the issues. Each retry also escalates the session's [effort](#per-issue-model--effort) one tier (capped at `max`), keeping the model fixed (except the Haiku guardrail, which may promote a weak model to Sonnet once effort reaches `high`).

### Task Decomposition

Use `--decompose` to invoke an LLM to break a feature description into structured issues:

```bash
echo "Add user authentication with OAuth" | npx tsx orchestrate.ts myconfig --decompose
npx tsx orchestrate.ts myconfig --decompose --file spec.md
npx tsx orchestrate.ts myconfig --decompose --issue 42 --repo owner/repo
npx tsx orchestrate.ts myconfig --decompose --file spec.md --create-issues --repo owner/repo
```

### Web Dashboard

Use `--dashboard` to start a read-only HTTP dashboard with live status updates:

```bash
npx tsx orchestrate.ts myconfig --dashboard              # http://127.0.0.1:3000
npx tsx orchestrate.ts myconfig --dashboard --port 8080   # custom port
```

The dashboard shows issues grouped by wave with status badges, PR links, and expandable log tails. Updates are streamed via Server-Sent Events.

### Engine death markers

When an engine dies mid-wave, the rows it was running keep a stale `running` status. On the next start, `resetStaleStatuses` resets each such row to `pending` and first appends one line, `{ "at": "<ISO time>", "status": "running" }`, to `<configDir>/deaths/issue-<encodedRef>.jsonl` (the `FileDeathStore`; `InMemoryDeathStore` in tests). Deaths are detected only this way, never from wall-clock gaps or pids. A row in any other status gets no line.

The file is append-only and nothing clears it: a relaunch, a retry, `NO_STOP` and a later success all leave it alone. Each report row gains `engineDeaths: [{ at }]`, the ref's deaths oldest first, and omits the field when there are none. `status`, `failureReason` and `stopStage` are unchanged, so a row can read `succeeded` with `engineDeaths` of length 1. Readers that do not know the field ignore it.

## Test Utilities

Import test helpers from `claude-orchestrator/testing`:

```typescript
import { InMemoryStatusStore, InMemoryMetadataStore, InMemoryDeathStore, createSilentLogger, scriptedPressureSampler } from "@funlandresearch/claude-orchestrator/testing";
```

`scriptedPressureSampler(levels, options?)` builds a fake `PressureSampler`: `levels` is one level, a list (one level per reading, then the last one held), or a function read on every call. `options.fresh` makes `fresh()` disagree with the cached reading, and `options.overridden` adds `overridden()`.

## Development

```bash
npm test           # Run tests
npm run typecheck  # Type-check
npm run build      # Build to dist/
```

## License

MIT
