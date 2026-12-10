import { type BlockedReason } from "./lease-blocked.js";
import type { HolderInfo, LeaseEvent, LeaseStatus, WaitingTicket } from "./lease.js";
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
/** Injectable for tests: the one reader of a lease-directory file. */
export interface EventReadDeps {
    readOwnFile?: (path: string) => {
        text: string;
        mtimeMs: number;
        ino: number;
    } | undefined;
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
/** The text of `heavy-queue stats`: the tables of the README's example, with times in `timeZone` (default: the machine's). */
export declare function formatQueueStats(stats: QueueStats, opts?: {
    timeZone?: string;
}): string;
