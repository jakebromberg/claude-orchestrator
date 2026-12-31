/**
 * Hook mode for `claude-orchestrator-lease`: a Claude Code `PreToolUse` /
 * `PostToolUse` / `PostToolUseFailure` hook on `Bash` that decides whether a
 * command is heavy. `PreToolUse` takes a lease slot for a heavy command (waiting up to 450 s) as a detached holder
 * of the Claude Code process (`CO_LEASE_SESSION_PID`) and lets the command run unchanged; the Post events release it
 * by id. When no slot frees within the 450 s and heavy-queue is an executable file at its path, the hook rewrites the
 * command once, to `heavy-queue run --label … --shell '<command>'` as a background call, since the queue waits with no
 * cap and returns the command's own exit code; every other refusal, and a missing heavy-queue, is a deny. Apart from
 * that reroute the hook never rewrites a command and never fails a call: any error prints nothing and exits 0.
 *
 * The matcher has three rules and errs toward heavy: a miss runs a heavy command unleased, a false match costs only a
 * wait. (1) Text that contains `cli-lease.js` or `claude-orchestrator-lease` anywhere is not heavy, so the hook never
 * takes a slot for a command whose text names the CLI; the trade is that a command which only mentions the CLI runs
 * unleased. A CLI reached indirectly (an `npm test` script that wraps its runner) is not seen.
 * (2) Otherwise the command is tokenized in a single linear pass that tracks single/double/ANSI-C quotes, comments,
 * heredocs, arithmetic/parameter expansions and command substitutions (`$(...)` and backticks), so words inside
 * quoted arguments, heredoc bodies or comments are ignored (except heredocs fed to `sh`/`bash`/`zsh`). Each segment
 * strips leading assignments, prefix words and wrappers (`env`, `time`, `nice`, `timeout`, `taskpolicy`), unwraps
 * shell `-c` scripts and `git rebase -x/--exec` commands, and matches against anchored heavy patterns while excluding
 * light informational/dry-run invocations. `git push` is never heavy (owner rule, 2026-12-09): no hook, flag or repo
 * condition makes it so, and the matcher reads nothing from disk for it. A chain that holds a push and a separately heavy
 * segment is heavy because of that segment. `git bisect run` is heavy, and `git rebase -x/--exec` is as heavy as its command.
 *
 * (3) A heavy segment that the machine's light rules (`light.json`, `lease-weights.ts`) cover whole takes no slot. In doubt (an uncovered segment, a
 * simulator run, a directory change the hook cannot follow, a bad file) the command stays heavy.
 *
 * While the owner's halt is in force (`halt.ts`) no heavy command waits here: it is rerouted to the queue at once, background calls included, and a
 * halt that begins during a wait ends it at the next poll. Light rules do not apply during a halt, in either hook.
 *
 * A heavy command that runs tests or apps on an iOS simulator also takes the simulator slot (`isSimulatorHookCommand`, same two rules):
 * `xcodebuild` with a `test` or `test-without-building` action and a destination that names an iOS simulator (or a bare `id=`, taken as
 * one) or `-sdk iphonesimulator`, a repo's iOS test wrapper script (`scripts/ios-unit-tests.sh`), or `simctl boot`; a `platform=macOS` destination is not one.
 */
import { type LeaseOptions } from "./lease.js";
/**
 * Whether `command` is heavy: it does not mention this CLI (`cli-lease.js`, `claude-orchestrator-lease` or the
 * heavy-queue front end's names), nor `heavy-queue run` while `heavyQueueShim()` says the shim is installed, and a
 * parsed command segment matches a default rule, a git rule (`git bisect run`, or `git rebase -x/--exec` running a heavy
 * command), or an `extraPatterns` regex. `git push` is never heavy (owner rule, 2026-12-09). `isLight` is asked about the
 * text of each segment a default rule or an extra pattern matched, from its command word, and true makes that segment not heavy.
 */
export declare function isHeavyCommand(command: string, extraPatterns?: readonly string[], heavyQueueShim?: () => boolean, isLight?: (segment: string) => boolean): boolean;
/** Whether `command` runs tests or apps on an iOS simulator, whatever else it names: a `claude-orchestrator-lease` mention does not hide it (`runLeased` classifies the command it was given). Errs toward a match. */
export declare const runsOnSimulator: (command: string) => boolean;
/** `runsOnSimulator` under the hook's exclusions, the same as `isHeavyCommand`'s: a command that names this CLI, or `heavy-queue run` while the shim is installed, is not one. */
export declare const isSimulatorHookCommand: (command: string, heavyQueueShim?: () => boolean) => boolean;
/**
 * Whether a hook's stdin is a heavy `PreToolUse` `Bash` call with the gate (`CO_LEASE_HOOK=on`) open.
 * Reads only `hook_event_name`, `tool_name` and `tool_input.command`; malformed input is not heavy and never throws.
 */
export declare function isHeavyHookCall(stdin: string, env: NodeJS.ProcessEnv, heavyQueuePath?: string): boolean;
export interface HookIo {
    env: NodeJS.ProcessEnv;
    readStdin(): Promise<string>;
    out(text: string): void;
    /** Test seam: merged over the options built from `env` (the clock, sleeper, liveness probe, sampler and `onEvent`). */
    lease?: Partial<LeaseOptions>;
    /** Test seam: where heavy-queue lives (default `~/.local/share/heavy-queue/heavy-queue`). */
    heavyQueuePath?: string;
}
/** The `hook` subcommand's arguments after `hook` (`--antigravity` selects that tool's input, answer and settings entry). Always returns 0 for live hook invocations; `--write-entry-script` propagates build errors. */
export declare function runHook(args: string[], io: HookIo): Promise<number>;
/** Default path for the generated thin shell entry script beside `cliLeasePath`. */
export declare function defaultHookEntryPath(cliLeasePath?: string): string;
/** The `grep -E` pre-filter expression for `PreToolUse` commands. */
export declare function preFilterWords(): string;
/**
 * Generates the executable POSIX `/bin/sh` entry script (`dist/src/lease-hook-entry.sh`).
 * - `pre` mode (default): runs the `CO_LEASE_HOOK` gate and `grep -qE` pre-filter (bypassed when
 *   `CO_LEASE_PATTERNS_FILE` is set) so non-heavy calls never start `node`.
 * - `post` mode (`PostToolUse` / `PostToolUseFailure`): exits immediately without reading stdin when no
 *   `hook-*.json` holder exists in the lease directory, and otherwise checks whether any `tool_use_id` in
 *   the payload has an active holder file before starting `node` (avoiding `grep` over multi-MB stdout).
 * `$PPID` is captured before the pipe because node's parent inside a pipeline is a forked subshell.
 */
export declare function hookEntryScript(cliLeasePath?: string): string;
/** Atomically writes the executable thin shell entry script beside `cliLeasePath` and returns its path. */
export declare function writeHookEntryScript(cliLeasePath?: string, entryPath?: string): string;
export interface HookEntry {
    matcher: "Bash";
    hooks: [{
        type: "command";
        command: string;
        timeout?: number;
    }];
}
/**
 * The `hooks` settings for the user to install, one `Bash` entry per event. Each delegates via `exec /bin/sh` to the
 * build-generated `lease-hook-entry.sh` beside `cliLeasePath`, so `~/.claude/settings.json` never drifts when
 * `DEFAULT_PATTERNS` changes and `$PPID` stays the parent session PID.
 */
export declare function settingsEntries(cliLeasePath?: string): {
    hooks: Record<"PreToolUse" | "PostToolUse" | "PostToolUseFailure", [HookEntry]>;
};
/** An Antigravity `hooks.json` file: named hooks, each with its events. */
export type AntigravityEntries = Record<"heavy-queue", {
    PreToolUse: [{
        matcher: "run_command";
        hooks: [{
            type: "command";
            command: string;
            timeout: number;
        }];
    }];
}>;
/**
 * The `~/.gemini/config/hooks.json` entry for the user to install. It exports the gate itself, since Antigravity's settings pass a hook no
 * environment. The hook never waits for a slot, so the timeout only bounds a slow start; past it Antigravity runs the command.
 */
export declare function antigravityEntries(cliLeasePath?: string): AntigravityEntries;
