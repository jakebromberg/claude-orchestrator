import { type BlockedReason } from "./lease-blocked.js";
import type { HolderInfo, LeaseEvent, LeaseOptions, LeaseStatus, WaitingTicket } from "./lease.js";
/** An event as `events.jsonl` stores it: the event with the `ts` its sink prefixed. */
export type StatEvent = LeaseEvent & {
    ts: string;
};
/** The events at or after a time, oldest first, with where the log starts and how many lines could not be read. */
export interface EventWindow {
    events: StatEvent[];
    logFrom: string | null;
    skippedLines: number;
}
/** How the log is read: the one reader of a lease-directory file (injectable for tests), and whether a log that cannot be read throws. */
export interface EventReadDeps {
    readOwnFile?: (path: string) => {
        text: string;
        mtimeMs: number;
        ino: number;
    } | undefined;
    /**
     * Off (the `stats` contract): a directory or file that cannot be read reads as empty. On: only a missing directory or
     * file reads as empty, and one that exists but cannot be read (refused by `isOwnDir` or `readOwnFile`, or failing with an
     * I/O error) throws, so the 24 hour summary shows a broken log as unavailable instead of as an idle queue.
     */
    strict?: boolean;
}
/** What `heavy-queue stats` reports for waits: counts and nearest-rank percentiles of the waits of jobs started. */
export interface WaitStats {
    started: number;
    over60s: number;
    medianSec: number | null;
    p90Sec: number | null;
    maxSec: number | null;
}
export interface OwnerStats {
    owner: string;
    jobs: number;
    heldHours: number | null;
    waitedHours: number;
    medianWaitSec: number | null;
    maxWaitSec: number | null;
}
export interface ReasonStats {
    reason: BlockedReason;
    hours: number;
    share: number;
    jobs: number;
}
export interface QueueStats {
    window: {
        since: string;
        until: string;
        logFrom: string | null;
        skippedLines: number;
    };
    started: number;
    unattributed: number;
    waits: {
        all: WaitStats;
        high: WaitStats;
        normal: WaitStats;
        unknown: WaitStats;
    };
    highPassedNormal: number;
    waitingNow: {
        count: number;
        longestSec: number | null;
    };
    hours: {
        waited: number;
        held: number;
        waitedToHeld: number | null;
        waitedEndedUnadmitted: number;
        waitedStillWaiting: number;
        heldStillRunning: number;
    };
    owners: OwnerStats[];
    reasons: {
        jobs: number;
        waitedHours: number;
        byReason: ReasonStats[];
        noSummary: {
            jobs: number;
            hours: number;
        };
    };
    suspensions: {
        events: number;
        jobs: number;
    };
    timeouts: {
        total: number;
        maxWait: number;
        stopped: number;
        diskFull: number;
        simulator: number;
    };
    failOpen: number;
    reaps: number;
    notCovered: ("killed-waiters" | "reaped-holders")[];
}
/** The live part of the queue: the heavy and simulator tickets waiting now, and the heavy holders running. */
export interface CurrentQueue {
    waiting: readonly WaitingTicket[];
    live: readonly HolderInfo[];
}
export declare const currentQueue: (status: LeaseStatus) => CurrentQueue;
/** The display name of each reason a job waited; a `Record`, so a reason added to `BLOCKED_REASONS` fails the typecheck until it is named. */
export declare const REASON_NAMES: Record<BlockedReason, string>;
/**
 * The events of `dir`'s log at or after `sinceMs`, oldest first. Read-only and lock-free: the directory must pass
 * `isOwnDir`, each file is read through `readOwnFile` (so a symlink, FIFO or foreign file reads as absent and nothing
 * blocks), a missing file reads as empty, and a line is parsed only when its `ts` prefix is in the window. A rotation
 * between the two reads leaves both names on one file; the later read, the rotated name, is kept so each event counts once.
 * With `deps.strict`, only a missing directory or file reads as empty, and one that exists but is refused or fails to read throws.
 */
export declare function readEventWindow(dir: string, sinceMs: number, deps?: EventReadDeps): EventWindow;
/**
 * The figures of `heavy-queue stats` from the events at or after `sinceMs` and the live queue, as of `nowMs`. Pure: every
 * figure follows the definitions in the README. A wait overlapping the window is clipped to it; events before `sinceMs` are
 * ignored (a wait that overlaps the window ends in it or is still going, so its event is at or after `sinceMs`).
 */
export declare function computeQueueStats(events: readonly StatEvent[], current: CurrentQueue, sinceMs: number, nowMs: number, log?: {
    logFrom: string | null;
    skippedLines: number;
}): QueueStats;
/** The 24 hour figures `status` and `watch` show: a few of `QueueStats`' own, taken for a window ending when the summary was computed. */
export interface QueueSummary {
    since: string;
    started: number;
    over60s: number;
    medianWaitSec: number | null;
    p90WaitSec: number | null;
    maxWaitSec: number | null;
    waitedHours: number;
    heldHours: number;
    waitedToHeld: number | null;
    suspensions: number;
    timeouts: number;
    unattributed: number;
}
/** How long a computed summary is served before the log is read again. */
export declare const STATS_CACHE_MS = 30000;
/** The 24 hour figures of `stats`, for the view; the window's start is `since`, and the summary was computed 24 hours after it. */
export declare function summaryOf(stats: QueueStats): QueueSummary;
/**
 * The summary of the last 24 hours ending at `nowMs`, from the log under `dir` and the live queue in `status`. Read-only; a
 * missing log is an empty window, and a log that exists but cannot be read throws (the strict read), so `status` reports
 * `statsError` instead of an idle queue.
 */
export declare function summarizeQueue(dir: string, status: LeaseStatus, nowMs: number, deps?: Pick<EventReadDeps, "readOwnFile">): QueueSummary;
/**
 * Serves one `QueueSummary` for 30 s: the first call after that recomputes whether or not the log changed, so the 24 hour
 * window keeps moving over an idle log and the log is never read more often. A failed compute is held for the same 30 s and
 * rethrown, so a broken log is not re-read at every frame. `status` and `watch` call it through `LeaseCliDeps.queueSummary`.
 */
export declare class StatsCache {
    private readonly compute;
    private readonly clock;
    private held;
    constructor(compute: (nowMs: number, opts: LeaseOptions, status: LeaseStatus) => QueueSummary, clock?: () => number);
    get(opts: LeaseOptions, status: LeaseStatus): QueueSummary;
}
/** The text of `heavy-queue stats`: the tables of the README's example, with times in `timeZone` (default: the machine's). */
export declare function formatQueueStats(stats: QueueStats, opts?: {
    timeZone?: string;
}): string;
