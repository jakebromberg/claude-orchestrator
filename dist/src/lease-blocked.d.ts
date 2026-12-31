/**
 * Why a waiting ticket was refused, as the lease logs it. Logging only: nothing here is read by an admission decision,
 * which `attempt()` (`lease.ts`) takes from the values it computes; this module names the conditions among them that held
 * a poll back, and keeps the per-ticket bookkeeping that turns polls into events. Imports only types from `lease.ts`.
 */
/** The conditions that can hold a ticketed waiter's poll back, in the fixed order a reason list is written. */
export declare const BLOCKED_REASONS: readonly ["memory", "slots", "cpu", "spacing", "suspended", "behindGated", "ahead", "exclusive", "step0", "halted"];
export type BlockedReason = (typeof BLOCKED_REASONS)[number];
/** Which of a gated ticket's gates failed at one poll. */
export interface GateFailures {
    /** The CPU busy share is at or over the limit, or unknown (no reading yet). */
    cpu: boolean;
    /** The last gated start was under 20 s ago. */
    spacing: boolean;
    /** A live holder is suspended. */
    suspended: boolean;
}
/** The first ticket ahead of a waiter in admission order among the fresh tickets that count as ahead (a stale ticket, and one whose owner could not be admitted, is never the head), as that ticket's owner last recorded itself; `weight` is bytes, in weight mode only. */
export interface BlockedHead {
    seq: number;
    weight?: number;
    ready?: boolean;
    fits?: boolean;
}
/** What `attempt()` knew at a refused poll; every field is a value it already computes. */
export interface BlockInputs {
    /** `attempt()`'s `fits`: the live weights, those of the tickets ahead, and the waiter's own fit the budget (or it runs alone). */
    fits: boolean;
    /** `attempt()`'s `slotsFree`: the live holders and the tickets that could take a slot, ready or not, leave one of the capacity for the waiter. */
    slotsFree: boolean;
    /** `attempt()`'s `ready`: not gated, gates passed, or admitted past them because nothing is live. */
    ready: boolean;
    /** Set only for a gated waiter. */
    gate?: GateFailures;
    behindGated: boolean;
    /** The owner's halt held the poll (`attempt()`'s `halted`). */
    halted?: boolean;
    step: number;
    /** Weight mode: the figures below are bytes, and `exclusive` applies. Count mode leaves the byte fields out of the event. */
    weighed: boolean;
    budget: number;
    /** The weight of the live holders and the tickets ahead. */
    taken: number;
    /** The `fits` test with the tickets ahead removed: would the waiter have been admitted had it been first in line. */
    wouldFitLiveOnly: boolean;
    aheadCount: number;
    /** The heaviest weight among the live holders and the tickets ahead; 0 with none. */
    heaviest: number;
    head?: BlockedHead;
}
/** The detail a `blocked` event carries beyond its id, time and machine state. */
export interface BlockedDetail {
    reasons: BlockedReason[];
    aheadCount: number;
    /** The waiter would have fit against the live holders alone, ignoring the tickets ahead. It is not by itself a backfill's admission: a gate, `behindGated` or step 0 would still hold it (see `holdsBackfill`). */
    wouldFitLiveOnly: boolean;
    head?: BlockedHead;
    /** Bytes; weight mode only. */
    taken?: number;
    budget?: number;
}
/**
 * The reasons for one refused poll. A gate counts only when it held the poll: a gated waiter admitted past failed gates by
 * the no-wedge clause (`ready`) has none. `ahead` describes the line and is never the only reason of a refused poll.
 */
export declare function describeBlock(i: BlockInputs): BlockedDetail;
/**
 * The line a waiter stood in when it joined, as its first poll past the mutex saw it: the fresh tickets of its class other than its own (`waiting`),
 * those of them that count as ahead of it (`ahead`, what `blocked.aheadCount` counts) and the live holders (`live`). In weight mode `aheadWeight` and
 * `liveWeight` are the bytes of the last two, summed as `taken` is. Logging only, and absent on an event whose waiter never got past the mutex or that an older build wrote: unknown, never 0.
 */
export interface QueueDepth {
    waiting: number;
    ahead: number;
    live: number;
    aheadWeight?: number;
    liveWeight?: number;
}
/** What `attempt()` knew at a waiter's first poll past the mutex; the weights are set in weight mode only. */
export interface JoinInputs {
    waiting: number;
    ahead: number;
    live: number;
    aheadWeight?: number;
    liveWeight?: number;
}
/** The `joined` field of an `acquire` or `timeout` event: the counts of `i`, with the byte figures only when the poll weighed. */
export declare function describeJoin(i: JoinInputs): QueueDepth;
/** At most this many `blocked` events per ticket; the `acquire` summary still counts every interval. */
export declare const MAX_BLOCKED_EVENTS = 20;
/** Whether a backfill would have admitted a waiter at a poll: it fit against the live holders alone and none of `HOLDS_BACKFILL` held the poll. */
export declare const backfillable: (detail: Pick<BlockedDetail, "reasons" | "wouldFitLiveOnly">) => boolean;
/**
 * The summary the `acquire` and `timeout` events carry for a ticket that was refused at least once: milliseconds held per reason, and
 * `backfillMs`, the milliseconds of polls that were `backfillable`. The time before the first refused poll (a busy mutex or an error
 * on the first polls) is in neither, so the figures can sum to less than `waitedMs`.
 */
export interface BlockedSummary {
    blockedMs: Partial<Record<BlockedReason, number>>;
    backfillMs: number;
}
/**
 * One ticket's record of its refused polls. `record` returns whether the poll's reason set or its `wouldFitLiveOnly` differs from the last
 * one's, which is when an event is written (up to `MAX_BLOCKED_EVENTS`); each interval between two recorded polls is credited to the earlier
 * poll's reasons, so a poll that found the mutex busy, which records nothing, stays inside the interval it fell in. Times are the
 * `waitedMs` `attempt()` is given, on the lease's own clock.
 */
export declare class BlockedTracker {
    private last;
    private readonly ms;
    private backfillMs;
    private written;
    private joinPolled;
    private depth;
    /** Whether this is the waiter's first poll past the mutex: true once, so a measurement that throws is not retried at a later poll, which would report a later line as the join. */
    takeJoinPoll(): boolean;
    /** Keeps the depth the first poll measured. */
    setJoined(depth: QueueDepth): void;
    /** The `joined` field to spread into an `acquire` or `timeout` event, or `undefined` when no poll of this waiter measured one. */
    joinedField(): {
        joined: QueueDepth;
    } | undefined;
    private credit;
    record(waitedMs: number, detail: Pick<BlockedDetail, "reasons" | "wouldFitLiveOnly">): boolean;
    /** The summary up to the admission at `waitedMs`, or `undefined` for a ticket that was never refused. */
    summary(waitedMs: number): BlockedSummary | undefined;
}
