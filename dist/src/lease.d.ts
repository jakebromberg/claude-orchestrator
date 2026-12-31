import { type FreeBudget } from "./headroom.js";
import { type HeadroomSampler } from "./headroom-sampler.js";
import { type Halt, type HaltView } from "./halt.js";
import { ensureOwnSubdir, isOwnDir } from "./lease-dir.js";
import { type BlockedDetail, type BlockedReason, type BlockedSummary, type QueueDepth } from "./lease-blocked.js";
import { type MemorySignals, type PressureLevel, type PressurePolicy, type PressureSampler } from "./memory-pressure.js";
import { isPid, pidAlive } from "./ps.js";
export { ensureOwnSubdir, isOwnDir, isPid, pidAlive };
/**
 * Bound on the default `LeaseOptions.processCommand` (a `ps` call): `attempt()` continues at most one dead owner's group,
 * so an acquire, which the engine's post-check makes on its event loop, blocks for one lookup at most. Re-exported by `sync-budget.ts`.
 */
export declare const PROCESS_COMMAND_TIMEOUT_MS = 2000;
/**
 * How long `attempt()`'s claim on a dead owner's group (`HolderRecord.claimedAt`) excludes other acquires, well above `PROCESS_COMMAND_TIMEOUT_MS`:
 * a claim that is not cleared (a lookup that threw, a busy mutex or a failed write) expires after this, and a later acquire takes the group again.
 */
export declare const DEAD_OWNER_CLAIM_MS = 30000;
/** A holder's mtime heartbeat period, and how old a beat may be before the holder is reaped; a blocking stretch in an engine that holds a session slot must fit in the difference (`__tests__/sync-call-budget.test.ts`). */
export declare const HEARTBEAT_MS = 30000;
export declare const HEARTBEAT_STALE_MS = 90000;
/** The longest a detached holder may be set to live: the largest Bash call timeout (10 min) plus hook mode's 60 s grace. */
export declare const DETACHED_TTL_MAX_MS = 660000;
/** The damped control loops' timings. Each is a `LeaseOptions.control` field and defaults to the constant beside it. */
export interface ControlTimings {
    /** A suspended holder stays stopped at least this long before it may be resumed. */
    minStopMs: number;
    /** A holder that was resumed is not suspended again until it has run this long. */
    resumedMinRunMs: number;
    /** The gate reads the CPU busy share averaged over this window. */
    cpuWindowMs: number;
    /** After a gated start the next waits this long. */
    settleMs: number;
}
/** Under overload a stopped holder frees the machine at once, so a resume threshold alone resumes it within a tick and the next tick stops it again: it stays stopped this long first. */
export declare const SUSPEND_MIN_STOP_MS = 90000;
/** A resumed holder takes a while to load the machine again, so it is not stopped again before it has run this long (a holder never resumed keeps `SUSPEND_MIN_RUN_MS` from its start). */
export declare const RESUMED_MIN_RUN_MS = 60000;
/** A newly admitted job takes tens of seconds to show its load, so a single reading sees a dip and admits a burst: the gate reads the average over this window. */
export declare const GATE_CPU_WINDOW_MS = 30000;
/** After a gated start the next waits this long, longer than the averaging window so that the average has taken in the start's load before it is judged. */
export declare const GATE_SETTLE_MS = 45000;
/** The longest window the gate can average over: `cpu.json` keeps at most 40 samples a poll apart (2 s at the least), which span 80 s, and the average needs half the window spanned; a longer one would never average, so it reads as this. */
export declare const GATE_CPU_WINDOW_MAX_MS = 160000;
/** A holder is suspended only after running this long, and at most one is suspended per `SUSPEND_SPACING_MS`, machine-wide. */
export declare const SUSPEND_MIN_RUN_MS = 20000;
type ReapReason = "stale-heartbeat" | "orphan-bound" | "corrupt" | "dead-session" | "expired";
export type LeaseEvent = ({
    type: "acquire";
    id: string;
    waitedMs: number;
    level: PressureLevel;
    step: number;
    live: number;
    capacity: number;
    override?: true;
    weights?: Weights & {
        weight: number;
    };
    /** The job's priority and the label its caller gave (see `HolderMeta.jobLabel`): written for the heavy and simulator classes (`priority` always, `label` only when given), never for sessions, and absent on an event an older build wrote. */
    priority?: LeasePriority;
    label?: string;
    /** Only on a ticket that was refused at least once, as on `timeout`: see `BlockedSummary`. `backfillMs` is the time of polls where the waiter fit against the live holders alone and no gate, `behindGated` or step 0 held it. Each interval between two refused polls goes to the earlier poll's reasons. */
    blockedMs?: Partial<Record<BlockedReason, number>>;
    backfillMs?: number;
    /** The line the waiter joined, measured at its first poll past the mutex (see `QueueDepth`): on the heavy, simulator and sessions classes, and absent on a `tryAcquireLease` admission and on an event an older build wrote, which is unknown and never 0. */
    joined?: QueueDepth;
}
/** A refused poll of a ticketed waiter whose reason set differs from its previous poll's (at most 20 per ticket); `waitedMs` is the wait so far. */
 | ({
    type: "blocked";
    id: string;
    waitedMs: number;
    level: PressureLevel;
    step: number;
} & BlockedDetail) | {
    type: "release";
    id: string;
    heldMs: number;
    exitCode?: number;
    priority?: LeasePriority;
    label?: string;
} | {
    type: "reap";
    id: string;
    reason: ReapReason;
}
/** `level` is the confirmed level of a `stopped` refusal. `halted` is a wait ended by `LeaseWait.stopOnHalt`, not a timeout. */
 | ({
    type: "timeout";
    refused: "max-wait" | "stopped" | "disk-full" | "halted";
    waitedMs: number;
    level?: PressureLevel;
    priority?: LeasePriority;
    label?: string;
    joined?: QueueDepth;
} & Partial<BlockedSummary>)
/** `code` and `message` describe the I/O error; a busy mutex has neither. */
 | {
    type: "fail-open";
    reason: "mutex-busy" | "io-error";
    waitedMs: number;
    code?: string;
    message?: string;
}
/** A SIGSTOP or SIGCONT the lease sent to a holder's group; `reason` is the trigger, or `dead-owner` for the continue of a group whose front end is gone. */
 | {
    type: "suspend" | "resume";
    id: string;
    pgid: number;
    reason: string;
}
/** The owner's halt of the whole queue, and its end (`resume` is taken by the SIGCONT above). Neither carries a `class`. */
 | {
    type: "halt";
    reason: string;
} | {
    type: "halt-resume";
    haltedMs: number;
}) & {
    /** The holder class the event is about; absent in a record an older writer wrote, which means `heavy`. */
    class?: "heavy" | "sessions" | "simulator";
};
/** Cumulative CPU tick counters over all cores. */
export interface CpuTicks {
    idle: number;
    total: number;
}
/** `LeaseOptions.cpuTimes` in production: the `os.cpus()` counters, so no process is spawned. */
export declare function osCpuTicks(): CpuTicks;
export interface LeaseOptions {
    dir: string;
    level: PressureSampler;
    /**
     * The machine-wide headroom step. When set, heavy capacity is `headroomCapacity(step, policy)` and `level` is only a
     * view of it (`defaultLeaseOptions` builds both from one sampler); when absent, capacity comes from `level` alone
     * (`warning` → `policy.heavyWarning`), a path for tests and callers that inject `level`; production callers always have it.
     */
    headroom?: HeadroomSampler;
    policy: PressurePolicy;
    /** The machine-wide ceiling of implementer sessions (`CO_LEASE_SESSION_SLOTS`, default 6); steps below 4 are capped by it. */
    sessionSlots?: number;
    /** The percentage of the machine's memory the heavy class leaves unbudgeted (`CO_LEASE_RESERVE_PCT`, default 25). */
    reservePct?: number;
    /** Bytes a heavy command with no weight of its own is charged, capped at the usable bytes (`CO_LEASE_UNMATCHED_GB`, default 4 GiB). Absent or not a positive number takes the default. */
    unmatchedBytes?: number;
    isAlive?(pid: number): boolean;
    /**
     * Wall-clock epoch milliseconds (default `Date.now`). It dates heartbeats, which are compared with mtimes the kernel
     * sets on writes, so any other clock (monotonic, scripted, offset) makes live holders read as stale and reaped.
     */
    now?(): number;
    sleep?(ms: number): Promise<void>;
    pollMs?: number;
    /** Overrides of the control loops' timings (`ControlTimings`); absent fields take `SUSPEND_MIN_STOP_MS`, `RESUMED_MIN_RUN_MS`, `GATE_CPU_WINDOW_MS` and `GATE_SETTLE_MS`. */
    control?: Partial<ControlTimings>;
    /** Whether the CPU rules are in force (`cpuRulesFromEnv`, `CO_LEASE_CPU_RULES`); absent means on. */
    cpuRules?: boolean;
    /** Reads the CPU tick counters for the gated tickets' CPU gate; absent, or a throw or empty read, means the CPU is unknown and passes. */
    cpuTimes?(): CpuTicks;
    /** The `CO_LEASE_HOLDER` id this process inherited; a live one admits a nested acquire at once. */
    inheritedHolderId?: string;
    /** The command line of a process group's leader (`ps -o command=` by default); throws when it cannot be read. `attempt()` compares it with a suspension record's `leader` before continuing a dead owner's group; absent, none is continued. */
    processCommand?(pgid: number): string;
    /** The start of a child, recorded on its holder for a halt to check before it signals. */
    processStart?(pid: number): number | undefined;
    /** A throw is warned about once per callback and never changes what the lease does. */
    onEvent?(e: LeaseEvent): void;
    warn?(msg: string): void;
}
/** `"high"` puts a heavy-queue waiter ahead of every normal one; absent or `"normal"` is the first-come order. */
export type LeasePriority = "normal" | "high";
/**
 * What a holder file records about the request; `label` replaces `command` when given. `detached` records a holder
 * for a process that is not this one (hook mode): `id` is used as the holder id and must match `[A-Za-z0-9_-]{1,160}`,
 * `sessionPid` is the liveness PID and must be a positive integer, and `expiresAt` must be finite (acquiring throws a
 * `TypeError` otherwise); no heartbeat runs. `expiresAt` is read when the holder is written, so it may be a getter that
 * counts from admission. Acquiring an `id` whose holder is already live admits at once without a second holder or count:
 * two hook installs handling one call share one slot, and the borrowed handle's `release` does nothing.
 */
export interface HolderMeta {
    command: string;
    label?: string;
    /** The label the caller gave for the job, as `"<owner>: <what>"` by convention; the only label recorded on events and on the holder record (`label` is display text for `command`, which heavy-queue defaults to `"unlabelled"`). Heavy and simulator classes only; cut to 200 characters. Never filled from command text. */
    jobLabel?: string;
    cwd: string;
    detached?: {
        id: string;
        sessionPid: number;
        expiresAt: number;
    };
    /** Admit only while heavy-queue's gates pass (the average CPU busy share under 0.90, nothing suspended, `GATE_SETTLE_MS` since the last gated start), or when nothing is live. Set only by the heavy-queue front end. */
    gated?: boolean;
    /** Marks a holder whose front end owns its process group and may suspend it under overload. Set only by the heavy-queue front end. */
    suspendable?: boolean;
    /** Heavy class only: `"high"` puts a waiter's ticket (`acquireLease`) ahead of every normal ticket whatever their `seq`, and tickets of one priority keep `seq` order. It changes who goes next, never how much runs at once. `tryAcquireLease` writes no ticket, so the field does not order it, but a holder it admits still records `priority: "high"`. Set only by the heavy-queue front end; absent or `"normal"` is the first-come order. */
    priority?: LeasePriority;
    /** Heavy class only: the bytes of memory the command is expected to use. Absent, or not a positive number, takes the unmatched weight (`LeaseOptions.unmatchedBytes`). Ignored while the machine's memory is unknown. */
    weight?: number;
    /**
     * `acquireLease` only: the command runs tests or apps on an iOS simulator, so it takes the simulator slot (one at a time, FIFO with the same priority
     * rule) and then its heavy slot, both under one holder id, with one wait budget across the two. Only `command`, `label`, `cwd`, `priority` and `detached`
     * reach the simulator class; `gated`, `suspendable` and `weight` belong to the heavy slot. `tryAcquireLease` ignores it.
     */
    simulator?: true;
}
interface HolderRecord {
    id: string;
    pid: number;
    childPid?: number;
    /** The command's own process group, when its front end started it in one (for the watchdog and the suspender). */
    pgid?: number;
    /** When `childPid` started (`processStart`), recorded with `pgid`. */
    childStart?: number;
    /** The front end may suspend this holder's group. */
    suspendable?: true;
    /** Written only for a high holder; absent reads as normal. */
    priority?: "high";
    /** Heavy and simulator holders: the cut job label, or `null` when the caller gave none. Absent on a record an older build wrote, and on a sessions holder. */
    label?: string | null;
    command: string;
    cwd: string;
    startedAt: number;
    /** Detached holders only: epoch ms after which the holder is expired. */
    expiresAt?: number;
    level: PressureLevel;
    override?: true;
    /** Set while the holder's group is stopped; a gated ticket is not admitted while any live holder has it. */
    suspended?: true;
    /** Epoch ms the governor last resumed this holder; its run time for `suspendNewest` counts from the later of this and `startedAt`. */
    resumedAt?: number;
    /** Epoch ms an acquire claimed this suspended holder's group to continue it, its front end being dead; others skip it for `DEAD_OWNER_CLAIM_MS`. */
    claimedAt?: number;
    /** Bytes; absent means the unmatched weight. */
    weight?: number;
    /** A simulator holder only: the heavy holder its command runs under (the inherited `CO_LEASE_HOLDER`), whose heavy slot a command under this holder's id borrows. */
    parent?: string;
}
/** A live holder as `leaseStatus` reports it. */
export interface HolderInfo extends HolderRecord {
    ageSec: number;
    /** Set when a holder with a heartbeat is live only by its child PID: its front end has stopped beating, so it cannot tick. */
    silent?: true;
}
/** Bytes the live holders weigh and the bytes the budget allows (free memory less the reserve plus the settled holders' weight with a free reading, the step's share of the usable bytes without one); reported only while holders are weighed. */
export interface Weights {
    used: number;
    budget: number;
    /** The free-memory inputs of `budget` (`FreeBudget`), present only when a free reading was used. */
    free?: FreeBudget;
}
export interface LeaseStatus {
    level: PressureLevel;
    capacity: number;
    /** The headroom step, 0 to 4; derived from `level` when no `headroom` sampler is set. */
    step: number;
    /** The kernel signals behind the step; `null` after a failed guarded read, and when no `headroom` sampler is set. */
    signals: MemorySignals | null;
    live: HolderInfo[];
    /** Set only in weight mode (class with a `budget`, machine memory known); count mode leaves it out. */
    weights?: Weights;
    /** Set by `leaseStatus` only: the session class's capacity at the same reading, and its live holders. */
    sessions?: {
        capacity: number;
        live: HolderInfo[];
    };
    /** Set by `leaseStatus` only, and only while a heavy ticket waits: the eligible tickets in admission order (high priority first, then `seq`). `ready` is absent on a ticket from a build that predates it, and `priority` on a normal one. */
    waiting?: WaitingTicket[];
    /** Set by `leaseStatus` only: the simulator slot's capacity at the same reading, its live holders, and (only while a simulator ticket waits) its eligible tickets in admission order. */
    simulator?: {
        capacity: number;
        live: HolderInfo[];
        waiting?: WaitingTicket[];
    };
    /** Set only while the owner's halt is in force (by `leaseStatus`, and on the status a waiter's `onWait` gets). */
    halted?: HaltView;
}
/** A waiting ticket as `leaseStatus` reports it. */
export type WaitingTicket = {
    seq: number;
    label: string;
    gated: boolean;
    ready?: boolean;
    priority?: "high";
    /** Seconds the waiter has waited since its start: the wait its last refused poll recorded plus the ticket's age on the lease clock. Absent on a ticket from a build that records no `waitedMs`. */
    waitedSec?: number;
};
/**
 * A holder stays live only while this process's event loop runs its 30 s heartbeat, or while a child PID recorded
 * through `setChildPid` is alive. A caller that blocks the event loop for 90 s (`execSync`, `spawnSync`) without
 * recording a child is reaped while its command still runs, and stays out of the count until it releases.
 */
export interface LeaseHandle {
    /** `null` for an unleased (fail-open) handle. */
    id: string | null;
    leased: boolean;
    /**
     * `live` counts this holder. `weights` is set in weight mode: this holder's bytes, with `used` counting it. `simulator` is set when the command
     * also took the simulator slot: that class's live holders counting this one, and its capacity.
     */
    admission: {
        waitedMs: number;
        level: PressureLevel;
        live: number;
        capacity: number;
        override?: true;
        weights?: Weights & {
            weight: number;
        };
        simulator?: {
            live: number;
            capacity: number;
        };
    };
    /** Env for the child command; the holder id is never put in `process.env`. */
    childEnv(): Record<string, string>;
    /**
     * Records the heavy command's PID right after an async spawn, so the holder stays live while that process runs,
     * even when this one is blocked or killed (up to the 2 h orphan bound). Ignored after release, for a value that is
     * not a positive integer, and once the holder has been reaped: a reaped holder's file is not recreated.
     */
    setChildPid(pid: number, pgid?: number): void;
    /** Sets or clears the holder's `suspended` mark, and records `resumedAt` when given (a resume); throws when the mark cannot be written or the holder is gone. Present on a holder this process owns. */
    setSuspended?(on: boolean, resumedAt?: number): void;
    release(outcome?: {
        exitCode?: number;
    }): void;
}
export interface LeaseRefusal {
    refused: "max-wait" | "stopped" | "disk-full" | "halted";
    waitedMs: number;
    level: PressureLevel;
    /** The live holders of the class that refused. */
    live: number;
    /** `"simulator"` when the simulator slot refused (`live` counts its holders); absent when the heavy slot did. */
    slot?: "simulator";
    /** The out-of-space error code of a `disk-full` refusal. */
    code?: string;
    /** The owner's reason, on a `halted` refusal. */
    reason?: string;
}
/**
 * The CPU busy share, under the mutex: 1 minus the idle share of the ticks since the reading in `cpu.json`. A reading
 * under 2 s old is returned as stored, one 2 to 10 s old is the base of a new delta (and is replaced), and an older,
 * future-dated or missing one is replaced and yields `null`, so the next poll has a delta. Unknown CPU reads as 0 (idle).
 */
export declare function cpuBusy(opts: LeaseOptions, nowMs: number): number | null;
/** Whether `ms` has passed since the mark `name` in the lease directory; a missing mark, or one from the future, reads as elapsed. */
export declare function markElapsed(dir: string, name: string, nowMs: number, ms: number): boolean;
/** Stamps the mark `name` in the lease directory with `nowMs`. */
export declare function writeMark(dir: string, name: string, nowMs: number): void;
/**
 * One tick of a suspendable holder's front end: suspends `handle`'s own group, `pgid`, when `handle` is the newest suspendable running holder
 * and the machine is overloaded; true when `stop` ran and sent the signal. The signals are sampled before the mutex; under it the CPU
 * busy share (`cpuBusy`, null never triggers), the 15 s `lastSuspend` mark and the ranking are read, and the record (`by: "lease"`, written through
 * `suspensions.ts`), the holder mark and the mark are written in that order; `stop` (SIGSTOP of `pgid`) runs after the mutex is released.
 * A running group therefore always has a record and a mark by the time it stops. An owner's record on the group means no mark and no signal.
 * A failed write or a `stop` that returns false or throws takes the record and the mark back. Never the oldest running holder, never one
 * under 20 s old, never one resumed under `RESUMED_MIN_RUN_MS` ago, and more holders than the step allows is not a trigger. `leader` is the group leader's command, for the record.
 */
export declare function suspendNewest(opts: LeaseOptions, handle: LeaseHandle, pgid: number, leader: string | null, stop: (pgid: number) => boolean): boolean;
/**
 * One tick of a suspended holder's front end: continues `handle`'s own group, `pgid`, when `handle` is the oldest suspended holder whose front end
 * can tick (alive and not `silent`; a dead owner's group is `attempt()`'s to continue, and a stopped front end's group stays stopped) and the machine
 * has recovered, and returns `"resumed"`. The signals are sampled before the mutex; under it the decision is made and `cont` (SIGCONT of `pgid`) runs
 * after it is released, then the holder's mark is cleared, then the record is removed, so a crash leaves a mark or a record on a running group and never
 * a stopped group without either. Recovered is the holder having been stopped for `SUSPEND_MIN_STOP_MS` (by the record's own `at`; one in the future reads as long enough; a stop whose reason names only memory or step 0 is not held for it, since it frees no CPU and a stopped job only gets paged out), CPU busy under 0.80 (`cpuBusy`; null means not yet), in count mode a free percentage above 20 (none
 * means not yet; in weight mode the room test below is stricter, since it cannot hold inside the reserve), a step of at least 1, and room: the weights
 * `weigh` gives the running holders plus this one fit its budget, with admission's slack. When no other holder is running, the minimum stop, the CPU test, step 0 and room do not
 * apply (the stopped holder would otherwise hold the whole line while load outside the lease keeps the CPU up), but memory still does: in weight mode free memory above the reserve (`weigh`'s `FreeBudget`), or without a free reading a budget above 0.
 * When the group has no record of the lease's (the owner resumed it, or replaced the record with their own) the mark is cleared at once, whatever the
 * load, with no signal and no mutex, and the result is `"cleared"`; the record is checked again right before `cont`, which narrows the window in which
 * an owner's suspend between the decision and the signal is undone. A `cont` that reports the group gone still clears the mark and the record.
 * Every exit that clears the mark, `"cleared"` included, stamps `resumedAt` with the same write, so an owner's resume gets the `RESUMED_MIN_RUN_MS` run time too. The stamp
 * is written after the `SIGCONT` (or, on `"cleared"`, with no signal) and outside the mutex, which is safe: only a holder's own front end suspends its group,
 * synchronously in the tick that is running this call, and the mark stays set until that one write clears it and stamps `resumedAt`.
 */
export declare function resumeOldest(opts: LeaseOptions, handle: LeaseHandle, pgid: number, cont: (pgid: number) => boolean): "resumed" | "cleared" | undefined;
/** The one default diagnostics writer, shared with the event sink. Messages carry their own `lease:` prefix. */
export declare function defaultWarn(msg: string): void;
/** A single non-blocking attempt: a handle, or `null` when not admitted this poll (a full disk included: it is never failed open, and emits a `timeout` event with `refused: "disk-full"`). Throws a `TypeError` on an invalid detached id, session PID or `expiresAt`. */
export declare function tryAcquireLease(opts: LeaseOptions, meta: HolderMeta): LeaseHandle | null;
/**
 * Polls (3 s ± 1 s, never spinning) until admitted, in the order waiters arrived: each waits behind a ticket in
 * `<dir>/waiting/`, which it removes when it is admitted, when it gives up and when this returns or throws. `stopWhen` is checked on every poll, and a stop is confirmed with a
 * `level.fresh()` re-read before it is returned, so one stale cached sample cannot end a wave. `onWait` runs on each poll
 * that neither admits nor refuses, and also receives `waitedMs`: the wait so far, measured on `LeaseOptions.now` the
 * same way as an admission's or refusal's `waitedMs`, so a progress line can throttle on it without a clock of its own.
 */
export declare function acquireLease(opts: LeaseOptions, meta: HolderMeta, wait?: LeaseWait): Promise<LeaseHandle | LeaseRefusal>;
/** What a session holder records; it is never detached, gated or suspendable. */
export type SessionMeta = Pick<HolderMeta, "command" | "label" | "cwd">;
/**
 * `acquireLease` for one implementer session of an engine, from the machine-wide pool of the session row (`sessions/`,
 * FIFO tickets in `sessions-waiting/`; 6, 4, 2, 1 and 0 sessions at steps 4 to 0, capped by `LeaseOptions.sessionSlots`).
 * The holder lives in the calling process and stays live only while that process's 30 s heartbeat runs: a stopped engine
 * frees its slots after 90 s, whatever its `claude` children are doing. The stop rule is `wait.stopWhen`, as for a heavy
 * acquire, and it sees the session holders and capacity. Interactive sessions take no slot.
 */
export declare function acquireSessionLease(opts: LeaseOptions, meta: SessionMeta, wait?: LeaseWait): Promise<LeaseHandle | LeaseRefusal>;
/** `onWait`'s `slot` is `"simulator"` while the command waits for the simulator slot, and absent while it waits for a heavy one; `status` is then that class's. */
type LeaseWait = {
    maxWaitMs?: number;
    onWait?(s: LeaseStatus & {
        waitedMs: number;
        slot?: "simulator";
    }): void;
    stopWhen?(s: LeaseStatus): boolean;
    /** Aborting it ends the wait with a `stopped` refusal at the next poll, and gives back, at once and synchronously, the simulator slot a simulator command holds while it waits for its heavy slot. */
    signal?: AbortSignal;
    /** Ends the wait with a `halted` refusal at the first poll that finds the owner's halt, for a caller that cannot sit it out (the hook). Absent, the wait goes on through a halt. */
    stopOnHalt?: boolean;
};
/**
 * Releases a detached holder by id from any process; idempotent. Returns whether a holder file was removed, and emits
 * one `release` event with `heldMs` for each class it removed one from (heavy, then simulator, the reverse of the order a simulator command takes
 * them). It removes only a valid detached record (one with `expiresAt`): a
 * wrapper's own holder and a corrupt file are left to their owner and the reaper. An id that is not 1 to 160 of
 * `[A-Za-z0-9_-]` names no holder, and a holders or lease directory that breaks the directory rule (a symlink, or
 * another user's) is not read, so neither can reach a file outside `holders/` or `simulator/`.
 */
export declare function releaseHolder(opts: LeaseOptions, id: string): boolean;
/**
 * Halts the heavy queue until `resumeQueue`. A second halt keeps the first record (`already`) and emits nothing. The record is written first and
 * the lease mutex then taken once, so that an admission that had not seen the record has finished when this returns: a caller that lists
 * the live holders afterwards misses none. A mutex that stays busy or cannot be taken does not fail the halt. Throws when the record cannot be written.
 */
export declare function haltQueue(opts: LeaseOptions, reason: string): Promise<{
    halt: Halt;
    already: boolean;
}>;
/** Lifts the halt and returns it, or `undefined` when there was none. Throws when the record cannot be removed. */
export declare function resumeQueue(opts: LeaseOptions): Halt | undefined;
/** Read-only: creates nothing, reaps nothing. Reports no live holders when the directory cannot be read. */
export declare function leaseStatus(opts: LeaseOptions): LeaseStatus;
/**
 * Production wiring: the real lease directory, the engine's own sampler and policy, and the `events.jsonl` sink. Creates nothing on disk.
 * `overrides.level` replaces the sampler (none is built, so the lease sizes capacity from that level alone: warning gives `heavyWarning`, 1, not the default step table's 3 or 2; a test-only path, and every production caller passes no `level`), and `overrides.warn` is the one writer for the lease, the sink,
 * the policy and the sampler it builds; without it each keeps its stderr default.
 * The writer is wrapped once so it cannot change what the lease does: a writer that throws is silenced (the line is dropped and nothing reports it), so pass a bound function,
 * and the returned `warn` is that wrapper, not the caller's function.
 */
/**
 * `CO_LEASE_CPU_RULES`: `off` (trimmed, any case) turns the CPU rules off, `on` or absent keeps them; anything else keeps them and is reported.
 * Off, a gated ticket waits on neither the CPU busy share nor a suspended holder, no holder is stopped for CPU, and a holder stopped for CPU resumes without the minimum stop or the CPU test; memory and step 0 keep their rules, and the CPU is still sampled.
 */
export declare function cpuRulesFromEnv(env?: NodeJS.ProcessEnv, warn?: (msg: string) => void): boolean;
export declare function defaultLeaseOptions(env?: NodeJS.ProcessEnv, overrides?: {
    level?: PressureSampler;
    warn?: (msg: string) => void;
}): LeaseOptions;
