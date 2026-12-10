import { describe, expect, it } from "vitest";
import { BLOCKED_REASONS } from "../src/lease-blocked.js";
import type { HolderInfo, WaitingTicket } from "../src/lease.js";
import type { LeaseOptions, LeaseStatus } from "../src/lease.js";
import { computeQueueStats, REASON_NAMES, StatsCache, summaryOf, type CurrentQueue, type QueueSummary, type StatEvent } from "../src/lease-stats.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 9, 20, 0, 0);
const SINCE = NOW - 24 * HOUR;

let seq = 0;
/** An event `agoMs` before NOW. */
const ev = (agoMs: number, e: Record<string, unknown>): StatEvent => ({ ts: new Date(NOW - agoMs).toISOString(), ...e }) as StatEvent;
const acquire = (agoMs: number, waitedSec: number, extra: Record<string, unknown> = {}): StatEvent =>
  ev(agoMs, { type: "acquire", id: `a${seq++}`, waitedMs: waitedSec * 1000, level: "normal", step: 4, live: 0, capacity: 1, priority: "normal", ...extra });
const release = (agoMs: number, heldMs: number, extra: Record<string, unknown> = {}): StatEvent => ev(agoMs, { type: "release", id: `r${seq++}`, heldMs, priority: "normal", ...extra });
const timeout = (agoMs: number, waitedMs: number, extra: Record<string, unknown> = {}): StatEvent => ev(agoMs, { type: "timeout", refused: "max-wait", waitedMs, priority: "normal", ...extra });
const failOpen = (agoMs: number, waitedMs: number, extra: Record<string, unknown> = {}): StatEvent => ev(agoMs, { type: "fail-open", reason: "io-error", waitedMs, ...extra });

const holder = (startedAgoMs: number, extra: Record<string, unknown> = {}): HolderInfo => ({ id: `h${seq++}`, pid: 1, command: "x", cwd: "/", startedAt: NOW - startedAgoMs, level: "normal", ageSec: 0, ...extra }) as HolderInfo;
const ticket = (waitedSec: number | undefined, extra: Partial<WaitingTicket> = {}): WaitingTicket => ({ seq: seq++, label: "cmd", gated: true, ...(waitedSec !== undefined && { waitedSec }), ...extra });
const NOBODY: CurrentQueue = { waiting: [], live: [] };

const stats = (events: StatEvent[], current: CurrentQueue = NOBODY, since = SINCE) => computeQueueStats(events, current, since, NOW);
const owners = (events: StatEvent[], current: CurrentQueue = NOBODY) => Object.fromEntries(stats(events, current).owners.map((o) => [o.owner, o]));

describe("the window and the jobs started", () => {
  it("reports the window as ISO times and the log's own start and skipped lines", () => {
    const s = computeQueueStats([], NOBODY, SINCE, NOW, { logFrom: "2026-11-22T18:35:54.450Z", skippedLines: 3 });
    expect(s.window).toEqual({ since: new Date(SINCE).toISOString(), until: new Date(NOW).toISOString(), logFrom: "2026-11-22T18:35:54.450Z", skippedLines: 3 });
    expect([s.started, s.unattributed, s.suspensions, s.reaps, s.failOpen]).toEqual([0, 0, { events: 0, jobs: 0 }, 0, 0]);
    expect(s.notCovered).toEqual(["killed-waiters", "reaped-holders"]);
  });

  it("counts an acquire in the window and ignores one before it", () => {
    const s = stats([acquire(HOUR, 5), acquire(25 * HOUR, 5)]);
    expect(s.started).toBe(1);
    expect(s.waits.all.started).toBe(1);
  });

  it.each<[string, number[], { median: number | null; p90: number | null; max: number | null }]>([
    ["none", [], { median: null, p90: null, max: null }],
    ["one", [5], { median: 5, p90: 5, max: 5 }],
    ["four, the lower middle", [1, 2, 3, 4], { median: 2, p90: 4, max: 4 }],
    ["nine zeros and 600", [0, 0, 0, 0, 0, 0, 0, 0, 0, 600], { median: 0, p90: 0, max: 600 }],
    ["one to ten, nearest rank", [3, 1, 2, 5, 4, 10, 9, 8, 7, 6], { median: 5, p90: 9, max: 10 }],
  ])("takes the median, 90th percentile and longest of %s by nearest rank", (_name, waits, want) => {
    const s = stats(waits.map((w, i) => acquire(HOUR + i * MIN, w)));
    expect([s.waits.all.medianSec, s.waits.all.p90Sec, s.waits.all.maxSec]).toEqual([want.median, want.p90, want.max]);
  });

  it.each<[number, number]>([[59_999, 0], [60_000, 0], [60_001, 1], [600_000, 1]])("counts a wait of %i ms over 60 s %i times (only more than 60 s)", (waitedMs, over) => {
    expect(stats([acquire(HOUR, 0, { waitedMs })]).waits.all.over60s).toBe(over);
  });

  it("splits by priority, with a job from an older build under unknown", () => {
    const s = stats([acquire(HOUR, 4, { priority: "high" }), acquire(HOUR, 10), acquire(HOUR, 20), acquire(HOUR, 30, { priority: undefined })]);
    expect([s.waits.all.started, s.waits.high.started, s.waits.normal.started, s.waits.unknown.started]).toEqual([4, 1, 2, 1]);
    expect([s.waits.high.maxSec, s.waits.normal.medianSec, s.waits.unknown.maxSec]).toEqual([4, 10, 30]);
    expect(s.unattributed).toBe(1);
  });

  it("counts an event with no class as heavy, and ignores the sessions class and a simulator acquire, release and fail-open", () => {
    const s = stats([
      acquire(HOUR, 1),
      acquire(HOUR, 1, { class: "heavy" }),
      acquire(HOUR, 1, { class: "sessions" }),
      acquire(HOUR, 1, { class: "simulator" }),
      release(HOUR, HOUR, { class: "simulator" }),
      failOpen(HOUR, MIN, { class: "simulator" }),
      ev(HOUR, { type: "suspend", id: "s", pgid: 1, reason: "r", class: "sessions" }),
    ]);
    expect(s.started).toBe(2);
    expect(s.hours).toMatchObject({ waited: 0, held: 0 });
    expect([s.failOpen, s.suspensions.events]).toEqual([0, 0]);
  });
});

describe("high starts that passed a waiting normal job", () => {
  const normalWaiting = acquire(0, 600); // waited [now - 10 min, now)
  it.each<[string, StatEvent[], CurrentQueue, number]>([
    ["inside a normal job's wait", [acquire(5 * MIN, 1, { priority: "high" }), normalWaiting], NOBODY, 1],
    ["at the exact end of that wait (the normal job's own start)", [acquire(0, 1, { priority: "high" }), normalWaiting], NOBODY, 0],
    ["at the exact start of that wait", [acquire(10 * MIN, 1, { priority: "high" }), normalWaiting], NOBODY, 1],
    ["with no normal job waiting", [acquire(5 * MIN, 1, { priority: "high" }), acquire(HOUR, 600)], NOBODY, 0],
    ["inside a current normal ticket's wait", [acquire(5 * MIN, 1, { priority: "high" })], { waiting: [ticket(900)], live: [] }, 1],
    ["not inside a current high ticket's wait", [acquire(5 * MIN, 1, { priority: "high" })], { waiting: [ticket(900, { priority: "high" })], live: [] }, 0],
    ["not inside a high job's wait", [acquire(5 * MIN, 1, { priority: "high" }), acquire(0, 600, { priority: "high" })], NOBODY, 0],
  ])("counts a high start %s", (_name, events, current, want) => {
    expect(stats(events, current).highPassedNormal).toBe(want);
  });
});

describe("hours waited and held in the window", () => {
  it("clips a wait that began before the window to the window", () => {
    expect(stats([acquire(24 * HOUR - 10 * MIN, 30 * 60)]).hours.waited).toBeCloseTo(10 / 60, 2);
  });

  it("clips a release that began before the window, and counts a live holder from the window's start", () => {
    expect(stats([release(23 * HOUR, 3 * HOUR)]).hours.held).toBe(1);
    const s = stats([], { waiting: [], live: [holder(30 * HOUR), holder(2 * HOUR)] });
    expect(s.hours.held).toBe(26);
    expect(s.hours.heldStillRunning).toBe(2);
  });

  it("counts a current ticket's wait so far, heavy and simulator alike, and the longest", () => {
    const s = stats([], { waiting: [ticket(1800), ticket(600), ticket(undefined)], live: [] });
    expect(s.waitingNow).toEqual({ count: 3, longestSec: 1800 });
    expect(s.hours.waitedStillWaiting).toBeCloseTo(40 / 60, 2);
    expect(s.hours.waited).toBeCloseTo(40 / 60, 2);
  });

  it("counts a wait that ended in a timeout or a fail-open as waited, not as a job started", () => {
    const s = stats([timeout(HOUR, HOUR), failOpen(2 * HOUR, 30 * MIN), acquire(3 * HOUR, 30 * 60)]);
    expect(s.started).toBe(1);
    expect(s.hours.waited).toBe(2);
    expect(s.hours.waitedEndedUnadmitted).toBe(1.5);
    expect(s.hours.held).toBe(0);
    expect(s.hours.waitedToHeld).toBeNull();
  });

  it("gives the waited-to-held ratio to two places", () => {
    expect(stats([acquire(2 * HOUR, 3600), release(HOUR, 3 * HOUR)]).hours.waitedToHeld).toBe(0.33);
  });

  it("counts a simulator timeout as waited time, and a reap as a count with no held time", () => {
    const s = stats([timeout(HOUR, HOUR, { class: "simulator" }), ev(HOUR, { type: "reap", id: "x", reason: "dead-owner" })]);
    expect(s.hours.waited).toBe(1);
    expect([s.reaps, s.hours.held]).toEqual([1, 0]);
  });
});

describe("by owner", () => {
  it.each<[string, string | undefined, string]>([
    ["the text before the first colon", "1234: build", "1234"],
    ["a colon with no space", "api:gate", "api"],
    ["only the first colon", "docs: build: x", "docs"],
    ["no colon", "cutover", "(other)"],
    ["an empty prefix", ": x", "(other)"],
    ["a trimmed prefix", " app : t", "app"],
    ["a prefix cut to 40 characters", `${"p".repeat(41)}: x`, "p".repeat(40)],
    ["a priority but no label (a run without --label)", undefined, "(no label)"],
  ])("takes %s", (_name, label, owner) => {
    expect(owners([acquire(HOUR, 1, { ...(label !== undefined && { label }) })])[owner]).toMatchObject({ owner, jobs: 1 });
  });

  it("puts an event from an older build under (older build) and a fail-open under (fail-open)", () => {
    const o = owners([acquire(HOUR, 7, { priority: undefined }), failOpen(HOUR, HOUR)]);
    expect(o["(older build)"]).toMatchObject({ jobs: 1, medianWaitSec: 7, maxWaitSec: 7 });
    expect(o["(fail-open)"]).toMatchObject({ jobs: 0, waitedHours: 1, medianWaitSec: null });
  });

  it("adds held time from a release's label and waited time from an acquire's and a timeout's, a simulator timeout included", () => {
    const o = owners([acquire(5 * HOUR, 1800, { label: "api: build" }), release(4 * HOUR, 2 * HOUR, { label: "api: build" }), timeout(3 * HOUR, HOUR, { label: "api: gate", class: "simulator" })]);
    expect(o.api).toMatchObject({ jobs: 1, heldHours: 2, waitedHours: 1.5, medianWaitSec: 1800, maxWaitSec: 1800 });
  });

  it("reads a live holder's record label: a string, null, or absent", () => {
    const o = owners([], { waiting: [], live: [holder(HOUR, { label: "app: gate" }), holder(HOUR, { label: null }), holder(HOUR, {})] });
    expect([o.app?.heldHours, o["(no label)"]?.heldHours, o["(older build)"]?.heldHours]).toEqual([1, 1, 1]);
  });

  it("puts current tickets under (waiting now), with no held time and no jobs started", () => {
    const o = owners([], { waiting: [ticket(1800), ticket(600)], live: [] });
    expect(o["(waiting now)"]).toEqual({ owner: "(waiting now)", jobs: 2, heldHours: null, waitedHours: 0.67, medianWaitSec: null, maxWaitSec: 1800 });
    expect(stats([], { waiting: [ticket(60)], live: [] }).started).toBe(0);
  });

  it("lists every owner largest first by held plus waited hours, with (waiting now) last", () => {
    const s = stats([release(HOUR, HOUR, { label: "small: x" }), release(HOUR, 3 * HOUR, { label: "big: x" })], { waiting: [ticket(7200)], live: [] });
    expect(s.owners.map((o) => o.owner)).toEqual(["big", "small", "(waiting now)"]);
  });

  it("counts a timeout's job under its owner's waited hours only", () => {
    expect(owners([timeout(HOUR, 30 * MIN, { label: "t: x" })]).t).toMatchObject({ jobs: 0, waitedHours: 0.5, heldHours: 0 });
  });
});

describe("why jobs waited", () => {
  it("adds each reason's time over the heavy acquires and timeouts, interval-weighted, with overlap", () => {
    const s = stats([
      acquire(HOUR, 60, { blockedMs: { slots: 40_000, cpu: 20_000 } }),
      timeout(2 * HOUR, 120_000, { blockedMs: { slots: 120_000 } }),
      ev(HOUR, { type: "blocked", id: "b", waitedMs: 5000, level: "normal", step: 4, reasons: ["memory"], aheadCount: 0, wouldFitLiveOnly: false }),
    ]);
    expect(s.reasons.jobs).toBe(2);
    expect(s.reasons.waitedHours).toBeCloseTo(0.05, 2);
    expect(s.reasons.byReason.find((r) => r.reason === "slots")).toEqual({ reason: "slots", hours: 0.04, share: 0.89, jobs: 2 });
    expect(s.reasons.byReason.find((r) => r.reason === "cpu")).toEqual({ reason: "cpu", hours: 0.01, share: 0.11, jobs: 1 });
    expect(s.reasons.byReason.find((r) => r.reason === "memory")).toEqual({ reason: "memory", hours: 0, share: 0, jobs: 0 });
  });

  it("lists every reason, largest first, ties in the order the lease names them", () => {
    const s = stats([acquire(HOUR, 3600, { blockedMs: { cpu: HOUR, ahead: HOUR / 2 } })]);
    expect(s.reasons.byReason.map((r) => r.reason)).toEqual(["cpu", "ahead", ...BLOCKED_REASONS.filter((r) => r !== "cpu" && r !== "ahead")]);
  });

  it("counts jobs that waited with no summary apart, and not jobs that never waited", () => {
    const s = stats([acquire(HOUR, 1800), acquire(HOUR, 0), acquire(HOUR, 600, { blockedMs: { slots: 600_000 } }), timeout(HOUR, HOUR)]);
    expect(s.reasons.noSummary).toEqual({ jobs: 2, hours: 1.5 });
    expect(s.reasons.jobs).toBe(1);
  });

  it("names every reason the lease can give", () => {
    expect(Object.keys(REASON_NAMES).sort()).toEqual([...BLOCKED_REASONS].sort());
    expect(Object.values(REASON_NAMES).every((n) => n.length > 0)).toBe(true);
  });
});

describe("suspensions, timeouts, fail-open and reaps", () => {
  it("counts suspend events and their distinct ids", () => {
    const sus = (id: string) => ev(HOUR, { type: "suspend", id, pgid: 1, reason: "pressure" });
    expect(stats([sus("a"), sus("a"), sus("b"), ev(HOUR, { type: "resume", id: "a", pgid: 1, reason: "r" })]).suspensions).toEqual({ events: 3, jobs: 2 });
  });

  it("counts timeouts by refusal, with the simulator ones beside them, and heavy fail-open apart", () => {
    const s = stats([
      timeout(HOUR, 1, { refused: "max-wait" }),
      timeout(HOUR, 1, { refused: "max-wait", class: "simulator" }),
      timeout(HOUR, 1, { refused: "stopped" }),
      timeout(HOUR, 1, { refused: "disk-full" }),
      failOpen(HOUR, 1),
      timeout(25 * HOUR, 1),
    ]);
    expect(s.timeouts).toEqual({ total: 4, maxWait: 2, stopped: 1, diskFull: 1, simulator: 1 });
    expect(s.failOpen).toBe(1);
  });
});

describe("summaryOf", () => {
  it("takes the 24 h figures a view shows from the full figures (issue #359)", () => {
    const s = stats([
      acquire(HOUR, 5),
      acquire(HOUR, 120, { priority: undefined }),
      release(HOUR, 3 * HOUR),
      ev(HOUR, { type: "suspend", id: "s", pgid: 1, reason: "r" }),
      timeout(HOUR, MIN),
      timeout(HOUR, MIN, { class: "simulator" }),
    ]);
    expect(summaryOf(s)).toEqual({
      since: new Date(SINCE).toISOString(),
      started: 2,
      over60s: 1,
      medianWaitSec: 5,
      p90WaitSec: 120,
      maxWaitSec: 120,
      waitedHours: s.hours.waited,
      heldHours: 3,
      waitedToHeld: s.hours.waitedToHeld,
      suspensions: 1,
      timeouts: 2,
      unattributed: 1,
    });
  });

  it("keeps a null for the figures of a window with no jobs", () => {
    expect(summaryOf(stats([]))).toMatchObject({ started: 0, medianWaitSec: null, p90WaitSec: null, maxWaitSec: null, waitedToHeld: null });
  });
});

describe("StatsCache", () => {
  const opts = {} as LeaseOptions;
  const status = {} as LeaseStatus;
  let clock: number;
  let computes: number;
  let events: StatEvent[];
  const cache = (): StatsCache =>
    new StatsCache((nowMs): QueueSummary => (computes++, summaryOf(computeQueueStats(events, NOBODY, nowMs - 24 * HOUR, nowMs))), () => clock);
  const beforeEachTest = (): void => {
    clock = NOW;
    computes = 0;
    events = [acquire(23 * HOUR + 50 * MIN, 5)];
  };

  it("returns the cached summary under 30 s without computing, and computes again at 30 s with the files unchanged and the window moved on", () => {
    beforeEachTest();
    const c = cache();
    expect(c.get(opts, status).started).toBe(1);
    clock = NOW + 29_999;
    expect(c.get(opts, status).started).toBe(1);
    expect(computes).toBe(1);
    clock = NOW + 30_000;
    expect(c.get(opts, status).started).toBe(1);
    expect(computes).toBe(2);
    clock = NOW + 11 * MIN;
    expect(c.get(opts, status).started).toBe(0);
    expect(computes).toBe(3);
  });

  it("computes at 30 s with the files changed, and not before", () => {
    beforeEachTest();
    const c = cache();
    c.get(opts, status);
    events.push(acquire(HOUR, 7));
    clock = NOW + 10_000;
    expect(c.get(opts, status).started).toBe(1);
    clock = NOW + 30_000;
    expect(c.get(opts, status).started).toBe(2);
    expect([computes]).toEqual([2]);
  });

  it("holds a failed compute for the same 30 s, so a broken log is not read every frame", () => {
    beforeEachTest();
    const failing = new StatsCache(() => {
      computes++;
      throw new Error("EIO");
    }, () => clock);
    expect(() => failing.get(opts, status)).toThrow("EIO");
    clock = NOW + 2_000;
    expect(() => failing.get(opts, status)).toThrow("EIO");
    expect(computes).toBe(1);
    clock = NOW + 30_000;
    expect(() => failing.get(opts, status)).toThrow("EIO");
    expect(computes).toBe(2);
  });
});
