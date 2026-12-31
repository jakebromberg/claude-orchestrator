/**
 * Statistics over the lease's event log (`heavy-queue stats`): where the log is read, the figures computed from it and
 * how they are printed. Read-only: no lock, no write, no ticket.
 */
import { lstatSync, type Stats } from "node:fs";
import { join } from "node:path";
import { BLOCKED_REASONS, type BlockedReason } from "./lease-blocked.js";
import { isOwnDir, readOwnFile } from "./lease-dir.js";
import { EVENTS_FILE } from "./lease-events.js";
import type { HolderInfo, LeaseEvent, LeaseOptions, LeaseStatus, WaitingTicket } from "./lease.js";

/** An event as `events.jsonl` stores it: the event with the `ts` its sink prefixed. */
export type StatEvent = LeaseEvent & { ts: string };

/** The events at or after a time, oldest first, with where the log starts and how many lines could not be read. */
export interface EventWindow {
  events: StatEvent[];
  logFrom: string | null;
  skippedLines: number;
}

/** How the log is read: the one reader of a lease-directory file (injectable for tests), and whether a log that cannot be read throws. */
export interface EventReadDeps {
  readOwnFile?: (path: string) => { text: string; mtimeMs: number; ino: number } | undefined;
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

/** The display name of each reason a job waited; a `Record`, so a reason added to `BLOCKED_REASONS` fails the typecheck until it is named. */
export const REASON_NAMES: Record<BlockedReason, string> = {
  memory: "memory budget",
  slots: "no free slot",
  cpu: "CPU busy",
  spacing: "start spacing, 20 s",
  suspended: "a holder suspended",
  behindGated: "behind a gated job",
  ahead: "jobs ahead in line",
  exclusive: "an exclusive job",
  step0: "critical memory",
  halted: "halted by the owner",
};

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const OWNER_ROWS = 15;
const OWNER_CHARS = 40;
const NO_LABEL = "(no label)";
const OLDER_BUILD = "(older build)";
const WAITING_NOW = "(waiting now)";
const FAIL_OPEN = "(fail-open)";

/** The start of a line's `ts`: `{"ts":"` is 7 characters and an ISO time 24. */
const TS_AT = 7;
const TS_LENGTH = 24;

const EMPTY_WINDOW: EventWindow = { events: [], logFrom: null, skippedLines: 0 };

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/**
 * The events of `dir`'s log at or after `sinceMs`, oldest first. Read-only and lock-free: the directory must pass
 * `isOwnDir`, each file is read through `readOwnFile` (so a symlink, FIFO or foreign file reads as absent and nothing
 * blocks), a missing file reads as empty, and a line is parsed only when its `ts` prefix is in the window. A rotation
 * between the two reads leaves both names on one file; the later read, the rotated name, is kept so each event counts once.
 * With `deps.strict`, only a missing directory or file reads as empty, and one that exists but is refused or fails to read throws.
 */
export function readEventWindow(dir: string, sinceMs: number, deps: EventReadDeps = {}): EventWindow {
  const read = deps.readOwnFile ?? readOwnFile;
  const unreadable = (err: unknown): undefined => {
    if (deps.strict && !isMissing(err)) throw err;
    return undefined;
  };
  let st: Stats;
  try {
    st = lstatSync(dir);
  } catch (err) {
    unreadable(err);
    return EMPTY_WINDOW;
  }
  if (!isOwnDir(st)) {
    unreadable(new Error(`${dir} is not a directory this user owns`));
    return EMPTY_WINDOW;
  }
  const file = (name: string) => {
    const path = join(dir, name);
    try {
      return read(path) ?? unreadable(new Error(`${path} is not a regular file this user owns`));
    } catch (err) {
      return unreadable(err);
    }
  };
  const current = file(EVENTS_FILE);
  const rotated = file(`${EVENTS_FILE}.1`);
  const texts = (current && rotated && current.ino === rotated.ino ? [rotated] : [rotated, current]).flatMap((f) => (f ? [f.text] : []));
  const events: StatEvent[] = [];
  let skippedLines = 0;
  let logFrom: string | null = null;
  texts.forEach((text, i) => {
    for (const line of text.split("\n")) {
      if (line === "") continue;
      const ts = line.startsWith('{"ts":"') ? line.slice(TS_AT, TS_AT + TS_LENGTH) : "";
      const at = Date.parse(ts);
      if (Number.isNaN(at)) {
        skippedLines++;
        continue;
      }
      if (i === 0 && logFrom === null) logFrom = ts;
      if (at < sinceMs) continue;
      try {
        events.push(JSON.parse(line) as StatEvent);
      } catch {
        skippedLines++;
      }
    }
  });
  return { events, logFrom, skippedLines };
}

const isHeavy = (e: StatEvent): boolean => e.class === undefined || e.class === "heavy";

/** The owner of a job: the label text before its first colon, cut to 40 characters. */
const ownerOfLabel = (label: string): string => {
  const text = label.trim();
  const colon = text.indexOf(":");
  const prefix = colon < 0 ? "" : text.slice(0, colon).trim();
  return prefix === "" ? "(other)" : prefix.slice(0, OWNER_CHARS);
};

/** The owner an event or a holder record names: its label, else `(no label)` when it carries a priority or a null label, else `(older build)`. */
const ownerOf = (label: string | null | undefined, priority: string | undefined): string =>
  typeof label === "string" ? ownerOfLabel(label) : label === null || priority !== undefined ? NO_LABEL : OLDER_BUILD;

/** Nearest rank: `sorted[ceil(p * n) - 1]`; the median of an even count is the lower middle. */
const nearestRank = (sorted: readonly number[], p: number): number | null => (sorted.length === 0 ? null : sorted[Math.ceil(p * sorted.length) - 1]!);

const round2 = (x: number): number => Math.round(x * 100) / 100;

function waitStats(waitsMs: readonly number[]): WaitStats {
  const sorted = [...waitsMs].sort((a, b) => a - b);
  const sec = (ms: number | null): number | null => (ms === null ? null : Math.floor(ms / SEC));
  return { started: sorted.length, over60s: sorted.filter((w) => w > MIN).length, medianSec: sec(nearestRank(sorted, 0.5)), p90Sec: sec(nearestRank(sorted, 0.9)), maxSec: sec(nearestRank(sorted, 1)) };
}

interface OwnerTally {
  jobs: number;
  heldMs: number;
  waitedMs: number;
  waitsMs: number[];
}

/**
 * The figures of `heavy-queue stats` from the events at or after `sinceMs` and the live queue, as of `nowMs`. Pure: every
 * figure follows the definitions in the README. A wait overlapping the window is clipped to it; events before `sinceMs` are
 * ignored (a wait that overlaps the window ends in it or is still going, so its event is at or after `sinceMs`).
 */
export function computeQueueStats(events: readonly StatEvent[], current: CurrentQueue, sinceMs: number, nowMs: number, log: { logFrom: string | null; skippedLines: number } = { logFrom: null, skippedLines: 0 }): QueueStats {
  const overlap = (from: number, to: number): number => Math.max(0, Math.min(to, nowMs) - Math.max(from, sinceMs));
  const tallies = new Map<string, OwnerTally>();
  const tally = (owner: string): OwnerTally => {
    let t = tallies.get(owner);
    if (!t) tallies.set(owner, (t = { jobs: 0, heldMs: 0, waitedMs: 0, waitsMs: [] }));
    return t;
  };
  const waits: Record<"all" | "high" | "normal" | "unknown", number[]> = { all: [], high: [], normal: [], unknown: [] };
  const highStarts: number[] = [];
  const normalWaits: [number, number][] = [];
  const reasonMs = Object.fromEntries(BLOCKED_REASONS.map((r) => [r, 0])) as Record<BlockedReason, number>;
  const reasonJobs = { ...reasonMs };
  let waitedMs = 0;
  let heldMs = 0;
  let unadmittedMs = 0;
  let summarized = { jobs: 0, ms: 0 };
  let unsummarized = { jobs: 0, ms: 0 };
  let unattributed = 0;
  let suspendEvents = 0;
  const suspended = new Set<string>();
  const timeouts = { total: 0, maxWait: 0, stopped: 0, diskFull: 0, simulator: 0 };
  let failOpen = 0;
  let reaps = 0;

  const addWait = (at: number, wait: number, owner: string, unadmitted: boolean): void => {
    const ms = overlap(at - wait, at);
    waitedMs += ms;
    if (unadmitted) unadmittedMs += ms;
    tally(owner).waitedMs += ms;
  };
  const addReasons = (e: StatEvent & { type: "acquire" | "timeout" }): void => {
    if (e.blockedMs) {
      summarized = { jobs: summarized.jobs + 1, ms: summarized.ms + e.waitedMs };
      for (const r of BLOCKED_REASONS) {
        const ms = Math.round(e.blockedMs[r] ?? 0);
        reasonMs[r] += ms;
        if (ms > 0) reasonJobs[r]++;
      }
    } else if (e.waitedMs > 0) unsummarized = { jobs: unsummarized.jobs + 1, ms: unsummarized.ms + e.waitedMs };
  };

  for (const e of events) {
    const at = Date.parse(e.ts);
    if (Number.isNaN(at) || at < sinceMs || at > nowMs) continue;
    if (e.class === "sessions" || (e.class === "simulator" && e.type !== "timeout")) continue;
    switch (e.type) {
      case "acquire": {
        const group = e.priority === "high" ? "high" : e.priority === "normal" ? "normal" : "unknown";
        waits.all.push(e.waitedMs);
        waits[group].push(e.waitedMs);
        if (group === "unknown") unattributed++;
        if (group === "high") highStarts.push(at);
        if (group === "normal") normalWaits.push([at - e.waitedMs, at]);
        const owner = ownerOf(e.label, e.priority);
        const t = tally(owner);
        t.jobs++;
        t.waitsMs.push(e.waitedMs);
        addWait(at, e.waitedMs, owner, false);
        addReasons(e);
        break;
      }
      case "release":
        heldMs += overlap(at - e.heldMs, at);
        tally(ownerOf(e.label, e.priority)).heldMs += overlap(at - e.heldMs, at);
        break;
      case "timeout":
        // A wait the halt ended moved to the queue, which is no timeout.
        if (e.refused === "halted") {
          if (e.class !== "simulator") addReasons(e);
          addWait(at, e.waitedMs, ownerOf(e.label, e.priority), true);
          break;
        }
        timeouts.total++;
        if (e.refused === "max-wait") timeouts.maxWait++;
        else if (e.refused === "stopped") timeouts.stopped++;
        else timeouts.diskFull++;
        if (e.class === "simulator") timeouts.simulator++;
        else addReasons(e);
        addWait(at, e.waitedMs, ownerOf(e.label, e.priority), true);
        break;
      case "fail-open":
        failOpen++;
        addWait(at, e.waitedMs, FAIL_OPEN, true);
        break;
      case "suspend":
        suspendEvents++;
        suspended.add(e.id);
        break;
      case "reap":
        reaps++;
        break;
      default:
        break;
    }
  }

  const stillWaitingMs = current.waiting.flatMap((t) => (t.waitedSec === undefined ? [] : [t.waitedSec * SEC]));
  for (const ms of stillWaitingMs) waitedMs += overlap(nowMs - ms, nowMs);
  const stillMs = stillWaitingMs.reduce((sum, ms) => sum + overlap(nowMs - ms, nowMs), 0);
  current.waiting.forEach((t) => {
    if (t.waitedSec !== undefined && t.priority !== "high") normalWaits.push([nowMs - t.waitedSec * SEC, nowMs + 1]);
  });
  for (const h of current.live) {
    const ms = overlap(h.startedAt, nowMs);
    heldMs += ms;
    tally(ownerOf(h.label, undefined)).heldMs += ms;
  }
  const highPassedNormal = highStarts.filter((h) => normalWaits.some(([from, to]) => from <= h && h < to)).length;

  const owners: OwnerStats[] = [...tallies]
    .map(([owner, t]) => ({ owner, t, size: t.heldMs + t.waitedMs }))
    .sort((a, b) => b.size - a.size || (a.owner < b.owner ? -1 : 1))
    .map(({ owner, t }) => {
      const w = waitStats(t.waitsMs);
      return { owner, jobs: t.jobs, heldHours: round2(t.heldMs / HOUR), waitedHours: round2(t.waitedMs / HOUR), medianWaitSec: w.medianSec, maxWaitSec: w.maxSec };
    });
  const longestSec = stillWaitingMs.length === 0 ? null : Math.max(...stillWaitingMs) / SEC;
  if (current.waiting.length > 0) owners.push({ owner: WAITING_NOW, jobs: current.waiting.length, heldHours: null, waitedHours: round2(stillMs / HOUR), medianWaitSec: null, maxWaitSec: longestSec });

  const reasonOrder = (r: BlockedReason): number => BLOCKED_REASONS.indexOf(r);
  const byReason: ReasonStats[] = [...BLOCKED_REASONS]
    .sort((a, b) => reasonMs[b] - reasonMs[a] || reasonOrder(a) - reasonOrder(b))
    .map((reason) => ({ reason, hours: round2(reasonMs[reason] / HOUR), share: summarized.ms > 0 ? round2(reasonMs[reason] / summarized.ms) : 0, jobs: reasonJobs[reason] }));

  return {
    window: { since: new Date(sinceMs).toISOString(), until: new Date(nowMs).toISOString(), logFrom: log.logFrom, skippedLines: log.skippedLines },
    started: waits.all.length,
    unattributed,
    waits: { all: waitStats(waits.all), high: waitStats(waits.high), normal: waitStats(waits.normal), unknown: waitStats(waits.unknown) },
    highPassedNormal,
    waitingNow: { count: current.waiting.length, longestSec },
    hours: {
      waited: round2(waitedMs / HOUR),
      held: round2(heldMs / HOUR),
      waitedToHeld: heldMs > 0 ? round2(waitedMs / heldMs) : null,
      waitedEndedUnadmitted: round2(unadmittedMs / HOUR),
      waitedStillWaiting: round2(stillMs / HOUR),
      heldStillRunning: current.live.length,
    },
    owners,
    reasons: { jobs: summarized.jobs, waitedHours: round2(summarized.ms / HOUR), byReason, noSummary: { jobs: unsummarized.jobs, hours: round2(unsummarized.ms / HOUR) } },
    suspensions: { events: suspendEvents, jobs: suspended.size },
    timeouts,
    failOpen,
    reaps,
    notCovered: ["killed-waiters", "reaped-holders"],
  };
}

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

/** The summary's window: the last 24 hours. */
const SUMMARY_WINDOW_MS = DAY;
/** How long a computed summary is served before the log is read again. */
export const STATS_CACHE_MS = 30_000;

/** The 24 hour figures of `stats`, for the view; the window's start is `since`, and the summary was computed 24 hours after it. */
export function summaryOf(stats: QueueStats): QueueSummary {
  const { all } = stats.waits;
  return {
    since: stats.window.since,
    started: stats.started,
    over60s: all.over60s,
    medianWaitSec: all.medianSec,
    p90WaitSec: all.p90Sec,
    maxWaitSec: all.maxSec,
    waitedHours: stats.hours.waited,
    heldHours: stats.hours.held,
    waitedToHeld: stats.hours.waitedToHeld,
    suspensions: stats.suspensions.events,
    timeouts: stats.timeouts.total,
    unattributed: stats.unattributed,
  };
}

/**
 * The summary of the last 24 hours ending at `nowMs`, from the log under `dir` and the live queue in `status`. Read-only; a
 * missing log is an empty window, and a log that exists but cannot be read throws (the strict read), so `status` reports
 * `statsError` instead of an idle queue.
 */
export function summarizeQueue(dir: string, status: LeaseStatus, nowMs: number, deps: Pick<EventReadDeps, "readOwnFile"> = {}): QueueSummary {
  const sinceMs = nowMs - SUMMARY_WINDOW_MS;
  const window = readEventWindow(dir, sinceMs, { ...deps, strict: true });
  return summaryOf(computeQueueStats(window.events, currentQueue(status), sinceMs, nowMs, window));
}

type Held = { at: number; summary: QueueSummary } | { at: number; error: unknown };

/**
 * Serves one `QueueSummary` for 30 s: the first call after that recomputes whether or not the log changed, so the 24 hour
 * window keeps moving over an idle log and the log is never read more often. A failed compute is held for the same 30 s and
 * rethrown, so a broken log is not re-read at every frame. `status` and `watch` call it through `LeaseCliDeps.queueSummary`.
 */
export class StatsCache {
  private readonly compute: (nowMs: number, opts: LeaseOptions, status: LeaseStatus) => QueueSummary;
  private readonly clock: () => number;
  private held: Held | undefined;

  constructor(compute: (nowMs: number, opts: LeaseOptions, status: LeaseStatus) => QueueSummary, clock: () => number = Date.now) {
    this.compute = compute;
    this.clock = clock;
  }

  get(opts: LeaseOptions, status: LeaseStatus): QueueSummary {
    const now = this.clock();
    if (!this.held || now - this.held.at >= STATS_CACHE_MS) {
      try {
        this.held = { at: now, summary: this.compute(now, opts, status) };
      } catch (error) {
        this.held = { at: now, error };
      }
    }
    if ("error" in this.held) throw this.held.error;
    return this.held.summary;
  }
}

const plural = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;
const dash = "–";
const hours1 = (h: number | null): string => (h === null ? dash : h.toFixed(1));

/** `m:ss`, or `h:mm:ss` from an hour on; a dash for none. */
function duration(sec: number | null): string {
  if (sec === null) return dash;
  const s = Math.floor(sec);
  const [h, m, r] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60), s % 60];
  const pad = (n: number): string => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

function localTime(iso: string, timeZone: string | undefined): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(new Date(iso));
  const p = (type: string): string => parts.find((x) => x.type === type)?.value ?? "";
  return `${p("year")}-${p("month")}-${p("day")} ${p("hour")}:${p("minute")} ${p("timeZoneName")}`;
}

/** The window's length as the heading names it: whole days from two, whole hours, else minutes. */
function windowName(ms: number): string {
  if (ms % DAY === 0 && ms >= 2 * DAY) return `${ms / DAY} d`;
  return ms % HOUR === 0 ? `${ms / HOUR} h` : `${Math.round(ms / MIN)} min`;
}

/** Rows as two-space-indented lines with each column padded to its widest cell and two spaces between columns. */
function table(rows: string[][]): string[] {
  const widths = rows[0]!.map((_, c) => Math.max(...rows.map((r) => (r[c] ?? "").length)));
  return rows.map((r) => `  ${r.map((cell, c) => cell.padEnd(widths[c]!)).join("  ").trimEnd()}`);
}

/** The text of `heavy-queue stats`: the tables of the README's example, with times in `timeZone` (default: the machine's). */
export function formatQueueStats(stats: QueueStats, opts: { timeZone?: string } = {}): string {
  const tz = opts.timeZone;
  const { window: w } = stats;
  const span = Date.parse(w.until) - Date.parse(w.since);
  const lines: string[] = [`heavy queue stats  last ${windowName(span)}  ${localTime(w.since, tz)} to ${localTime(w.until, tz)}`];
  lines.push(w.logFrom === null ? "log: none found" : `log from ${localTime(w.logFrom, tz)}${Date.parse(w.logFrom) > Date.parse(w.since) ? " (the window reaches back before it)" : ""}`);
  if (w.skippedLines > 0) lines.push(`${plural(w.skippedLines, "line")} of the log could not be read`);
  lines.push(`owner and priority known for ${stats.started - stats.unattributed} of ${stats.started} jobs started${stats.unattributed > 0 ? ` (${stats.unattributed} from an older build)` : ""}`);
  const gaps = stats.notCovered.map((g) => (g === "killed-waiters" ? "waiters killed while waiting" : stats.reaps === 0 ? "held time of reaped holders" : `${plural(stats.reaps, "reaped holder")}${stats.reaps === 1 ? "'s" : "'"} held time`));
  if (gaps.length > 0) lines.push(`not covered: ${gaps.join("; ")}`);

  const waitRow = (name: string, s: WaitStats): string[] => [name, String(s.started), String(s.over60s), duration(s.medianSec), duration(s.p90Sec), duration(s.maxSec)];
  lines.push("", "WAITS (jobs started in the window)", ...table([["PRI", "STARTED", ">60 s", "MEDIAN", "P90", "MAX"], waitRow("all", stats.waits.all), waitRow("high", stats.waits.high), waitRow("normal", stats.waits.normal), waitRow("unknown", stats.waits.unknown)]));
  lines.push(`  high starts that passed a waiting normal job: ${stats.highPassedNormal}`);
  lines.push(`  waiting now: ${stats.waitingNow.count}${stats.waitingNow.count > 0 && stats.waitingNow.longestSec !== null ? `, longest so far ${duration(stats.waitingNow.longestSec)}` : ""}`);

  const h = stats.hours;
  lines.push("", "TIME IN THE WINDOW", `  waited ${hours1(h.waited)} h  held ${hours1(h.held)} h  waited/held ${h.waitedToHeld === null ? dash : h.waitedToHeld.toFixed(2)}`);
  lines.push(`  waited includes ${hours1(h.waitedEndedUnadmitted)} h of waits that ended in a timeout or fail-open and ${hours1(h.waitedStillWaiting)} h of jobs still waiting; held includes suspended time and ${plural(h.heldStillRunning, "holder")} still running`);

  const ordinary = stats.owners.filter((o) => o.owner !== WAITING_NOW);
  const shown = ordinary.slice(0, OWNER_ROWS);
  const rest = ordinary.slice(OWNER_ROWS);
  const ownerRow = (o: OwnerStats): string[] => [o.owner, String(o.jobs), hours1(o.heldHours), hours1(o.waitedHours), duration(o.medianWaitSec), duration(o.maxWaitSec)];
  const ownerRows = [["OWNER", "JOBS", "HELD h", "WAITED h", "MEDIAN WAIT", "MAX WAIT"], ...shown.map(ownerRow), ...stats.owners.filter((o) => o.owner === WAITING_NOW).map(ownerRow)];
  if (rest.length > 0) ownerRows.push([`… ${plural(rest.length, "more owner")}`, String(rest.reduce((s, o) => s + o.jobs, 0)), hours1(rest.reduce((s, o) => s + (o.heldHours ?? 0), 0)), hours1(rest.reduce((s, o) => s + o.waitedHours, 0))]);
  lines.push("", 'BY OWNER (label text before the first ":")', ...table(ownerRows));

  const r = stats.reasons;
  lines.push("", `WHY JOBS WAITED (waiting time each reason held, from ${plural(r.jobs, "job")}; reasons overlap)`);
  lines.push(...table([["REASON", "HOURS", "SHARE", "JOBS"], ...r.byReason.map((x) => [REASON_NAMES[x.reason], hours1(x.hours), `${Math.round(x.share * 100)}%`, String(x.jobs)])]));
  if (r.noSummary.jobs > 0) lines.push(`  ${plural(r.noSummary.jobs, "job")} waited ${hours1(r.noSummary.hours)} h with no reason recorded (older build, or no refused poll)`);

  const t = stats.timeouts;
  lines.push("", `SUSPENSIONS  ${stats.suspensions.events} (${plural(stats.suspensions.jobs, "job")})`);
  lines.push(`TIMEOUTS     ${t.total} (max-wait ${t.maxWait}, stopped ${t.stopped}, disk-full ${t.diskFull}; ${t.simulator} in the simulator slot); fail-open ${stats.failOpen}`);
  return lines.join("\n");
}
