/**
 * The lease CLI's run function and its dependency seam, with no load-time work so
 * other modules can import it. `cli-lease.ts` (the bin, which runs a startup check
 * at load) re-exports these names and must never be imported by the library.
 *
 * Pure helpers (`parseLeaseArgs`, `runLeased`, `runStatus`) take every external
 * interaction through `LeaseCliDeps`; `cliLeaseDeps` wires real I/O.
 */
import { execFileSync, spawn } from "node:child_process";
import { constants } from "node:os";
import { describeBoundedFailure } from "./bounded-failure.js";
import { runsOnSimulator } from "./lease-hook.js";
import { StatsCache, summarizeQueue } from "./lease-stats.js";
import { weightFor } from "./lease-weights.js";
import { acquireLease, defaultLeaseOptions, leaseStatus, PROCESS_COMMAND_TIMEOUT_MS, resumeOldest, SUSPEND_MIN_RUN_MS, suspendNewest } from "./lease.js";
import { formatAdmitted, formatHalted, formatRefusal, refusalExitCode, seconds, throttledProgress } from "./lease-messages.js";
import { ps, PS_START_ENV, psAncestors, runsTool, signalGroup, XCODE_TOOLS, procStart } from "./ps.js";
import { sampleUnowned } from "./unowned-memory.js";
import { isHaltRecord, readSuspensions, removeLeaseSuspension } from "./suspensions.js";
const DEFAULT_MAX_WAIT_SEC = 100;
const ANCESTOR_DEPTH = 32;
const GRACE_MS = 10_000;
const FORWARDED = ["SIGINT", "SIGTERM", "SIGHUP"];
const NICE = "/usr/bin/nice";
const NICE_INCREMENT = "10";
const EX_CONFIG = 78;
const GOVERN_MS = 2_000;
/** A halt runs on a loaded machine, so its `ps` gets longer than the lease's own. */
const HALT_PS_TIMEOUT_MS = 10_000;
const TMUTIL_TIMEOUT_MS = 5_000;
/** Commands whose work runs outside their own process group, so SIGSTOP would pause only the client (heavy-queue's `UNSUSPENDABLE`). */
const NEVER_SUSPEND = [...XCODE_TOOLS, "docker", "podman", "ssh"];
function parseSeconds(text) {
    const n = Number(text);
    return text !== undefined && text.trim() !== "" && Number.isFinite(n) && n >= 0 ? n : undefined;
}
/** The label the caller gave, as the job label that reaches the events and the holder record; nothing when none was given. */
const jobLabelOf = (label) => (label === undefined ? {} : { jobLabel: label });
export function parseLeaseArgs(argv) {
    if (argv[0] && !argv[0].startsWith("-")) {
        if (argv[0] !== "status")
            throw new Error(`Unknown subcommand: ${argv[0]}`);
        if (argv.length > 1)
            throw new Error("status takes no arguments");
        return { kind: "status" };
    }
    let maxWaitSec;
    let label;
    const value = (i, flag) => {
        const v = argv[i + 1];
        if (v === undefined || v === "")
            throw new Error(`${flag} requires an argument`);
        return v;
    };
    for (let i = 0; i < argv.length; i += 2) {
        const arg = argv[i];
        if (arg === "--") {
            if (i + 1 >= argv.length)
                throw new Error("no command after --");
            return { kind: "run", maxWaitSec, label, ...jobLabelOf(label), argv: argv.slice(i + 1) };
        }
        if (arg === "--shell") {
            const shell = value(i, "--shell");
            if (i + 2 !== argv.length)
                throw new Error("--shell must be the last argument");
            return { kind: "run", maxWaitSec, label, ...jobLabelOf(label), shell };
        }
        if (arg === "--max-wait") {
            if (maxWaitSec !== undefined)
                throw new Error("--max-wait given more than once");
            maxWaitSec = parseSeconds(value(i, "--max-wait"));
            if (maxWaitSec === undefined)
                throw new Error("--max-wait must be a number of seconds, 0 or more");
        }
        else if (arg === "--label") {
            if (label !== undefined)
                throw new Error("--label given more than once");
            label = value(i, "--label");
        }
        else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    throw new Error("a command is required: -- <cmd> [args...] or --shell '<command line>'");
}
function optionsOrReport(d) {
    try {
        return d.leaseOptions();
    }
    catch (err) {
        d.err(`lease: ${err.message}`);
        return undefined;
    }
}
/** The id of a live hook holder (`expiresAt` set) whose session PID is one of this CLI's ancestors; `undefined` when none or the ancestors are unreadable. */
function ancestorHookSlot(opts, d) {
    try {
        // Read the holders first, so a CLI start with no live hook holder spawns no `ps`.
        const hooks = d.leaseStatus(opts).live.filter((h) => h.expiresAt !== undefined);
        if (hooks.length === 0)
            return undefined;
        const up = new Set(d.ancestors());
        return hooks.find((h) => up.has(h.pid))?.id;
    }
    catch {
        return undefined;
    }
}
const holderView = (h, frozen) => ({ ...(frozen?.has(h.id) && { frozen: true }), pid: h.pid, command: h.command, ageSec: h.ageSec, ...(h.override && { override: true }), ...(h.suspended && { suspended: true }), ...(h.priority && { priority: h.priority }) });
/** The ids of the holders a halt froze, from its records. `status` never fails on them: unreadable records mark nothing. */
function frozenJobs(opts) {
    try {
        return new Set(readSuspensions(opts.dir).flatMap((r) => (isHaltRecord(r) && r.job !== undefined ? r.job : [])));
    }
    catch {
        return new Set();
    }
}
/** Reads the lease into the shape `status` prints; throws what `leaseOptions` or `leaseStatus` throws. */
export function statusView(d, opts) {
    const status = d.leaseStatus(opts);
    const { level, capacity, live, weights, sessions, waiting, simulator, halted } = status;
    const summary = queueSummaryOf(d, opts, status);
    const unowned = d.unowned?.(opts, (sessions?.live ?? []).map((h) => h.pid), live.flatMap((h) => h.childPid ?? (h.expiresAt !== undefined ? h.pid : [])));
    const frozen = frozenJobs(opts);
    const slot = simulator && { capacity: simulator.capacity, live: simulator.live.map((h) => holderView(h, frozen)), ...(simulator.waiting?.length && { waiting: simulator.waiting }) };
    return { ...(halted && { halted }), level, capacity, live: live.map((h) => holderView(h, frozen)), ...(waiting?.length && { waiting }), ...(weights && { weights }), ...(slot && { simulator: slot }), ...(unowned && { unowned }), ...summary };
}
/** The view's `stats`, or `statsError` when the summary throws (a log problem never fails `status`), or neither with no `queueSummary`. */
function queueSummaryOf(d, opts, status) {
    if (!d.queueSummary)
        return undefined;
    try {
        return { stats: d.queueSummary(opts, status) };
    }
    catch {
        return { statsError: true };
    }
}
export function runStatus(d) {
    const opts = optionsOrReport(d);
    if (!opts)
        return EX_CONFIG;
    d.out(`${JSON.stringify(statusView(d, opts), null, 2)}\n`);
    return 0;
}
/** Waits for a slot, runs the command with it held, and returns the exit code to pass through. */
export async function runLeased(args, d) {
    const opts = optionsOrReport(d);
    if (!opts)
        return EX_CONFIG;
    const envWait = args.uncapped ? undefined : d.env.CO_LEASE_MAX_WAIT || undefined;
    const fromEnv = parseSeconds(envWait);
    if (envWait !== undefined && fromEnv === undefined && args.maxWaitSec === undefined) {
        d.err(`lease: ignoring invalid CO_LEASE_MAX_WAIT=${JSON.stringify(envWait)}; using ${DEFAULT_MAX_WAIT_SEC}s`);
    }
    const maxWaitMs = args.uncapped ? undefined : (args.maxWaitSec ?? fromEnv ?? DEFAULT_MAX_WAIT_SEC) * 1000;
    const [cmd, cmdArgs] = args.shell !== undefined ? ["/bin/sh", ["-c", args.shell]] : [args.argv[0], args.argv.slice(1)];
    const high = args.priority === "high";
    // Every background run, high or normal, uses `nice -n 10`, so priority only orders the line and never starves an older holder of CPU
    // (not `taskpolicy -b`, whose PRIO_DARWIN_BG + IOPOL_THROTTLE starves builds to 0% CPU under normal-priority load).
    const [file, fileArgs] = args.background ? [NICE, ["-n", NICE_INCREMENT, cmd, ...cmdArgs]] : [cmd, cmdArgs];
    const ownHolder = args.gated || args.background || args.suspendable;
    const command = args.shell ?? args.argv.join(" ");
    // Only a holder that governs itself is ranked as a suspension candidate: a background group and a governor.
    const governor = args.suspendable && args.background && !high ? d.governor : undefined;
    const suspendable = governor !== undefined && !args.noSuspend && d.env.HEAVY_QUEUE_NO_SUSPEND !== "1" && !runsTool(command, NEVER_SUSPEND);
    // A background child leads its own group (pid = pgid), so a signal goes to the group, continued first in case it is stopped.
    const signalChild = (sig) => {
        if (!args.background || child.pid === undefined)
            return void child.kill(sig);
        for (const s of ["SIGCONT", sig]) {
            try {
                signalGroup(child.pid, s, d.signals.kill);
            }
            catch {
                // signalGroup returns false for a vanished group; this catches any other error (such as EPERM), which is ignored.
            }
        }
    };
    // Installed before acquiring: a signal's default action would otherwise kill the wrapper between the holder file's
    // write and the spawn, leaving a slot that no child holds. A handler can only run while waiting or once the child exists,
    // never in between. While waiting, a simulator command may already hold the simulator slot (it waits for its heavy slot
    // holding it), so the handler aborts the wait first, which gives that slot back synchronously, and then re-raises the signal
    // to kill the wrapper as before.
    const waiting = new AbortController();
    let abortedBy;
    let child;
    let signalled;
    let grace;
    let stopGoverning;
    let finish = (_code) => { };
    const handlers = FORWARDED.map((sig) => {
        const forward = () => {
            if (child === undefined) {
                abortedBy ??= sig;
                waiting.abort();
                unhook();
                d.signals.kill(d.signals.pid, sig);
                return;
            }
            signalled ??= constants.signals[sig];
            signalChild(sig);
            grace ??= setTimeout(() => {
                signalChild("SIGKILL");
                finish(128 + signalled);
            }, GRACE_MS);
        };
        d.signals.on(sig, forward);
        return [sig, forward];
    });
    const unhook = () => handlers.forEach(([sig, forward]) => d.signals.off(sig, forward));
    // A hook slot the session already holds is borrowed through `inheritedHolderId`, never waited for a second time.
    const hookSlot = opts.inheritedHolderId || ownHolder ? undefined : ancestorHookSlot(opts, d);
    const weight = weightFor(command, d.cwd, d.env, d.err);
    // Classified from the command it was given, even one that names this CLI: the wrapper takes the slot for the command it runs.
    const simulator = runsOnSimulator(command);
    const got = await d.acquire(hookSlot ? { ...opts, inheritedHolderId: hookSlot } : opts, { command, label: args.label, ...(args.jobLabel !== undefined && { jobLabel: args.jobLabel }), cwd: d.cwd, gated: args.gated, suspendable: suspendable || undefined, ...(high && { priority: "high" }), ...(weight !== undefined && { weight }), ...(simulator && { simulator: true }) }, {
        maxWaitMs,
        signal: waiting.signal,
        onWait: throttledProgress((s) => d.err(`lease: waiting ${seconds(s.waitedMs)}s for ${s.slot === "simulator" ? "the simulator slot" : "a slot"} (${s.halted ? `${formatHalted(s.halted.reason)}; it starts after they resume, ` : ""}pressure=${s.level}, ${s.live.length}/${s.capacity} live)`), { skipFirst: true }),
    });
    if (abortedBy !== undefined && ("leased" in got || got.refused === "stopped")) {
        // The aborted wait's own outcome; reached only when the re-raised signal did not end the process.
        if ("leased" in got)
            got.release();
        return 128 + (constants.signals[abortedBy] ?? 0);
    }
    if (!("leased" in got)) {
        unhook();
        d.err(formatRefusal(got, d.leaseStatus(opts)));
        return refusalExitCode(got);
    }
    if (hookSlot && got.leased && got.id === hookSlot)
        d.err(`lease: running inside this session's hook slot (${hookSlot})`);
    else if (got.leased)
        d.err(formatAdmitted(got.admission));
    return new Promise((resolve) => {
        let settled = false;
        finish = (code) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(grace);
            stopGoverning?.();
            unhook();
            got.release({ exitCode: code });
            resolve(code);
        };
        const cannotRun = (e) => {
            d.err(`lease: cannot run ${file}: ${e.message}`);
            finish(e.code === "ENOENT" || file === "" ? 127 : 126);
        };
        try {
            // Same env merge as `runShellAsync`: `childEnv()` is only the holder-id delta.
            child = d.spawn(file, fileArgs, { env: { ...d.env, ...got.childEnv() }, ...(args.background && { detached: true }) });
        }
        catch (e) {
            // Node throws, rather than emitting 'error', for an empty program name and most errnos (ENOEXEC, ENOTDIR, ELOOP).
            return cannotRun(e);
        }
        child.once("error", cannotRun);
        child.once("close", (code, signal) => {
            const exit = signalled !== undefined ? 128 + signalled : (code ?? 128 + (constants.signals[signal] ?? 0));
            if (args.shell !== undefined && exit === 127) {
                d.err("lease: command not found inside the wrapper; shell functions and aliases are not available under --shell");
            }
            finish(exit);
        });
        if (child.pid === undefined)
            return;
        try {
            if (args.background)
                got.setChildPid(child.pid, child.pid);
            else
                got.setChildPid(child.pid);
        }
        catch (e) {
            child.kill("SIGKILL");
            d.err(`lease: could not record the child PID: ${e.message}`);
            finish(1);
            return;
        }
        if (suspendable && governor) {
            // The group is the child's own (pid = pgid). The leader's command (`LeaseOptions.processCommand`) is read once, outside the lease's mutex, after the 20 s a holder must run before it can be suspended.
            const pgid = child.pid;
            const now = opts.now ?? Date.now;
            const startedAt = now();
            let leader;
            let suspended = false;
            const unGovern = governor.every(() => {
                // A forwarded signal means the command is stopping: a SIGSTOP now would hold its cleanup until the grace SIGKILL.
                if (settled || signalled !== undefined)
                    return unGovern();
                if (now() - startedAt < SUSPEND_MIN_RUN_MS)
                    return;
                try {
                    // A suspended run is only ever resumed; the mark is also cleared when the owner resumed the group (`resumeOldest`).
                    if (suspended) {
                        const resumed = resumeOldest(opts, got, pgid, (g) => signalGroup(g, "SIGCONT", d.signals.kill));
                        if (resumed)
                            suspended = false;
                        if (resumed === "resumed")
                            d.err("lease: resumed (SIGCONT) after the machine recovered");
                        return;
                    }
                    if (leader === undefined)
                        leader = opts.processCommand?.(pgid) ?? null;
                    if (!suspendNewest(opts, got, pgid, leader, (g) => signalGroup(g, "SIGSTOP", d.signals.kill)))
                        return;
                    suspended = true;
                    d.err("lease: paused on purpose (SIGSTOP) while the machine is overloaded; do not kill or re-run it");
                }
                catch (e) {
                    d.err(`lease: ${suspended ? "resume" : "suspend"} check failed: ${describeBoundedFailure(e, PROCESS_COMMAND_TIMEOUT_MS)}`);
                }
            }, GOVERN_MS);
            // A group that was suspended and is now going away takes the lease's record with it, never one another writer put there since; the holder file, and with it the mark, goes with the release.
            stopGoverning = () => {
                unGovern();
                try {
                    if (suspended)
                        removeLeaseSuspension(opts.dir, pgid);
                }
                catch (e) {
                    d.err(`lease: could not remove the suspension record for group ${pgid}: ${e.message}`);
                }
            };
        }
    });
}
// ---------------------------------------------------------------------------
// CLI entry point — only runs when invoked directly.
// ---------------------------------------------------------------------------
/**
 * The deps `main` runs with: every lease, sink, policy and sampler diagnostic goes through `err`.
 * `base.env` replaces `process.env` everywhere the CLI reads the environment (the lease options, `CO_LEASE_MAX_WAIT` and the child's env);
 * `base.level` replaces the sampler, so none is built. `main` passes neither; tests pass both to stay hermetic.
 */
export function cliLeaseDeps(err, base = {}) {
    const { env = process.env, level } = base;
    const summaries = new StatsCache((nowMs, opts, status) => summarizeQueue(opts.dir, status, nowMs));
    return {
        leaseOptions: (warn = err) => defaultLeaseOptions(env, { warn, level }),
        acquire: acquireLease,
        leaseStatus,
        queueSummary: (opts, status) => summaries.get(opts, status),
        unowned: (opts, sessionPids, leasedRoots) => sampleUnowned({ dir: opts.dir, now: opts.now }, sessionPids, leasedRoots),
        ancestors: () => psAncestors(process.ppid, ANCESTOR_DEPTH),
        processes: {
            ps: (args) => ps(args, { timeoutMs: HALT_PS_TIMEOUT_MS, env: PS_START_ENV }),
            kill: (pid, signal) => void process.kill(pid, signal),
            pid: process.pid,
            uid: process.getuid?.(),
            ...(process.platform === "linux" && { stableStart: procStart }),
            cpu: () => ps(["-axo", "pid=,time=,command="], { timeoutMs: HALT_PS_TIMEOUT_MS, env: { LC_ALL: "C" } }),
            ...(process.platform === "darwin" && { tmutil: () => execFileSync("tmutil", ["status"], { encoding: "utf8", timeout: TMUTIL_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }) }),
        },
        governor: { every: (fn, ms) => { const t = setInterval(fn, ms); t.unref(); return () => clearInterval(t); } },
        spawn: (file, fileArgs, opts) => spawn(file, fileArgs, { stdio: "inherit", env: opts.env, detached: opts.detached }),
        env,
        cwd: process.cwd(),
        out: (text) => process.stdout.write(text),
        err,
        signals: process,
    };
}
//# sourceMappingURL=lease-run.js.map