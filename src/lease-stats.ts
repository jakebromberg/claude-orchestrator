/**
 * Statistics over the lease's event log (`heavy-queue stats`): where the log is read, the figures computed from it and
 * how they are printed. Read-only: no lock, no write, no ticket.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EVENTS_FILE } from "./lease-events.js";
import type { BlockedReason } from "./lease-blocked.js";
import type { HolderInfo, LeaseEvent, LeaseStatus, WaitingTicket } from "./lease.js";

/** An event as `events.jsonl` stores it: the event with the `ts` its sink prefixed. */
export type StatEvent = LeaseEvent & { ts: string };

/** The events at or after a time, oldest first, with where the log starts and how many lines could not be read. */
export interface EventWindow {
  events: StatEvent[];
  logFrom: string | null;
  skippedLines: number;
}

/** Injectable for tests: the one reader of a lease-directory file. */
export interface EventReadDeps {
  readOwnFile?: (path: string) => { text: string; mtimeMs: number; ino: number } | undefined;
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
  window: { since: string; until: string; logFrom: string | null; skippedLines: number };
  started: number;
  unattributed: number;
  waits: { all: WaitStats; high: WaitStats; normal: WaitStats; unknown: WaitStats };
  highPassedNormal: number;
  waitingNow: { count: number; longestSec: number | null };
  hours: { waited: number; held: number; waitedToHeld: number | null; waitedEndedUnadmitted: number; waitedStillWaiting: number; heldStillRunning: number };
  owners: OwnerStats[];
  reasons: { jobs: number; waitedHours: number; byReason: ReasonStats[]; noSummary: { jobs: number; hours: number } };
  suspensions: { events: number; jobs: number };
  timeouts: { total: number; maxWait: number; stopped: number; diskFull: number; simulator: number };
  failOpen: number;
  reaps: number;
  notCovered: ("killed-waiters" | "reaped-holders")[];
}

/** The live part of the queue: the heavy and simulator tickets waiting now, and the heavy holders running. */
export interface CurrentQueue {
  waiting: readonly WaitingTicket[];
  live: readonly HolderInfo[];
}

export const currentQueue = (status: LeaseStatus): CurrentQueue => ({ waiting: [...(status.waiting ?? []), ...(status.simulator?.waiting ?? [])], live: status.live });

/** The display name of each reason a job waited. */
export const REASON_NAMES = {} as Record<BlockedReason, string>;

export function readEventWindow(dir: string, _sinceMs: number, _deps: EventReadDeps = {}): EventWindow {
  const text = (name: string): string => {
    try {
      return readFileSync(join(dir, name), "utf8");
    } catch {
      return "";
    }
  };
  const lines = [`${EVENTS_FILE}.1`, EVENTS_FILE].flatMap((name) => text(name).split("\n").filter(Boolean));
  return { events: lines.map((l) => JSON.parse(l) as StatEvent), logFrom: null, skippedLines: 0 };
}

export function computeQueueStats(_events: readonly StatEvent[], _current: CurrentQueue, _sinceMs: number, _nowMs: number, _log: { logFrom: string | null; skippedLines: number } = { logFrom: null, skippedLines: 0 }): QueueStats {
  throw new Error("not implemented");
}

export function formatQueueStats(_stats: QueueStats, _opts: { timeZone?: string } = {}): string {
  throw new Error("not implemented");
}
