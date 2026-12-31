/**
 * The lease CLI's run function and its dependency seam, with no load-time work so
 * other modules can import it. `cli-lease.ts` (the bin, which runs a startup check
 * at load) re-exports these names and must never be imported by the library.
 *
 * Pure helpers (`parseLeaseArgs`, `runLeased`, `runStatus`) take every external
 * interaction through `LeaseCliDeps`; `cliLeaseDeps` wires real I/O.
 */
import type { PressureSampler } from "./memory-pressure.js";
import type { HaltProcessDeps } from "./halt-freeze.js";
import { type QueueSummary } from "./lease-stats.js";
import { acquireLease, type LeaseOptions, type LeasePriority, type LeaseStatus } from "./lease.js";
import { type UnownedMemory } from "./unowned-memory.js";
/** Exactly one of `argv` (spawned directly) and `shell` (run under `/bin/sh -c`) is set. */
export interface RunArgs {
    kind: "run";
    maxWaitSec?: number;
    label?: string;
    /** The label the caller gave, recorded on events and the holder record (`HolderMeta.jobLabel`); `label` stays the display text. */
    jobLabel?: string;
    argv?: string[];
    shell?: string;
    /** Front-end options (heavy-queue); no CLI flag sets them. Any one of the three skips the ancestor hook-slot borrow. */
    gated?: boolean;
    /** Runs the command under `nice -n 10`, whatever its priority, in its own process group; signals go to the group after a SIGCONT. */
    background?: boolean;
    /** Marks the holder as one the front end may suspend, unless `noSuspend` or `HEAVY_QUEUE_NO_SUSPEND=1` in `deps.env`. */
    suspendable?: boolean;
    noSuspend?: boolean;
    /** `"high"` (heavy-queue's `--priority high`): the ticket goes first in line, the command runs at the same `nice -n 10` as a normal run (in its own group when `background`) and the holder is never suspendable. Every capacity, weight and gate limit still applies. */
    priority?: LeasePriority;
    /** Waits for a slot with no cap, ignoring `maxWaitSec` and `CO_LEASE_MAX_WAIT` (heavy-queue's wait); no CLI flag sets it. */
    uncapped?: boolean;
}
export type LeaseArgs = RunArgs | {
    kind: "status";
};
/** The slice of a `ChildProcess` the run loop uses. */
export interface LeaseChild {
    pid?: number;
    kill(signal?: NodeJS.Signals): boolean;
    once(event: "close", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
    once(event: "error", cb: (err: NodeJS.ErrnoException) => void): unknown;
}
export interface LeaseCliDeps {
    /** Throws on a configuration error (a relative `CO_LEASE_DIR`). `warn` takes the options' warnings in place of `err`. */
    leaseOptions(warn?: (line: string) => void): LeaseOptions;
    acquire: typeof acquireLease;
    leaseStatus(opts: LeaseOptions): LeaseStatus;
    /** The 24 hour summary `status` and `watch` show; absent, they show none. A throw is reported as `statsError`. */
    queueSummary?(opts: LeaseOptions, status: LeaseStatus): QueueSummary;
    /** The memory the lease does not own, given the live session holders' pids and the heavy holders' owned roots (child pid, or a hook holder's session pid); absent or `undefined`, `status` omits it. */
    unowned?(opts: LeaseOptions, sessionPids: number[], leasedRoots: number[]): UnownedMemory | undefined;
    /** PIDs of this process's ancestors, nearest first; `[]` when they cannot be read. */
    ancestors(): number[];
    spawn(file: string, args: string[], opts: {
        env: NodeJS.ProcessEnv;
        detached?: boolean;
    }): LeaseChild;
    env: NodeJS.ProcessEnv;
    cwd: string;
    out(text: string): void;
    err(line: string): void;
    /** `process` in production: `kill(pid, sig)` on its own `pid` re-raises a signal that arrives while waiting. */
    signals: {
        on(sig: NodeJS.Signals, fn: () => void): unknown;
        off(sig: NodeJS.Signals, fn: () => void): unknown;
        kill(pid: number, sig: NodeJS.Signals): unknown;
        pid: number;
    };
    /** The process side of `halt` and `resume`; absent, they only write and remove the halt record. */
    processes?: Omit<HaltProcessDeps, "now" | "sleep"> & {
        /** `ps -axo pid=,time=,command=` output; absent, `halt` reports no load. */
        cpu?: () => string;
        /** `tmutil status` output (macOS); absent or failing, no backup is reported. */
        tmutil?: () => string;
    };
    /** What a suspendable, background run needs to suspend and resume itself; absent, it never does. */
    governor?: {
        /** Calls `fn` every `ms` until the returned function is called. */
        every(fn: () => void, ms: number): () => void;
    };
}
export declare function parseLeaseArgs(argv: string[]): LeaseArgs;
/** A live holder as `status` prints it. */
type HolderView = {
    pid: number;
    command: string;
    ageSec: number;
    override?: true;
    suspended?: true;
    frozen?: true;
    priority?: "high";
};
/** What `status` prints: the heavy class's level, capacity, live holders, waiting tickets, weights and the memory the lease does not own, and the simulator slot's capacity, holders and waiting tickets. */
export interface StatusView {
    level: LeaseStatus["level"];
    capacity: number;
    live: HolderView[];
    waiting?: NonNullable<LeaseStatus["waiting"]>;
    weights?: NonNullable<LeaseStatus["weights"]>;
    simulator?: {
        capacity: number;
        live: HolderView[];
        waiting?: NonNullable<LeaseStatus["waiting"]>;
    };
    unowned?: UnownedMemory;
    /** The last 24 hours' summary; absent with no `queueSummary` dependency. */
    stats?: QueueSummary;
    /** Set instead of `stats` when the summary could not be read. */
    statsError?: true;
    /** Set only while the owner's halt is in force. */
    halted?: LeaseStatus["halted"];
}
/** Reads the lease into the shape `status` prints; throws what `leaseOptions` or `leaseStatus` throws. */
export declare function statusView(d: Pick<LeaseCliDeps, "leaseStatus" | "unowned" | "queueSummary">, opts: LeaseOptions): StatusView;
export declare function runStatus(d: LeaseCliDeps): number;
/** Waits for a slot, runs the command with it held, and returns the exit code to pass through. */
export declare function runLeased(args: RunArgs, d: LeaseCliDeps): Promise<number>;
/**
 * The deps `main` runs with: every lease, sink, policy and sampler diagnostic goes through `err`.
 * `base.env` replaces `process.env` everywhere the CLI reads the environment (the lease options, `CO_LEASE_MAX_WAIT` and the child's env);
 * `base.level` replaces the sampler, so none is built. `main` passes neither; tests pass both to stay hermetic.
 */
export declare function cliLeaseDeps(err: (line: string) => void, base?: {
    env?: NodeJS.ProcessEnv;
    level?: PressureSampler;
}): LeaseCliDeps;
export {};
