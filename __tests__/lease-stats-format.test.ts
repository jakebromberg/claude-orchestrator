import { describe, expect, it } from "vitest";
import { BLOCKED_REASONS } from "../src/lease-blocked.js";
import { formatQueueStats, REASON_NAMES, type OwnerStats, type QueueStats, type WaitStats } from "../src/lease-stats.js";

const wait = (started: number, over60s: number, med: number | null, p90: number | null, max: number | null): WaitStats => ({ started, over60s, medianSec: med, p90Sec: p90, maxSec: max });
const none = wait(0, 0, null, null, null);
const owner = (o: Partial<OwnerStats> & { owner: string }): OwnerStats => ({ jobs: 0, heldHours: 0, waitedHours: 0, medianWaitSec: null, maxWaitSec: null, ...o });

const ZERO_REASONS = BLOCKED_REASONS.map((reason) => ({ reason, hours: 0, share: 0, jobs: 0 }));
const FULL: QueueStats = {
  window: { since: "2026-12-08T20:00:00.000Z", until: "2026-12-09T20:00:00.000Z", logFrom: "2026-11-22T18:35:54.450Z", skippedLines: 0 },
  started: 412,
  unattributed: 32,
  waits: { all: wait(412, 61, 0, 400, 9213), high: wait(22, 3, 4, 72, 185), normal: wait(358, 55, 0, 435, 9213), unknown: wait(32, 3, 0, 130, 842) },
  highPassedNormal: 17,
  waitingNow: { count: 3, longestSec: 2472 },
  hours: { waited: 31.9, held: 48.7, waitedToHeld: 0.66, waitedEndedUnadmitted: 1.4, waitedStillWaiting: 0.7, heldStillRunning: 2 },
  owners: [
    owner({ owner: "1234", jobs: 96, heldHours: 14.2, waitedHours: 9.8, medianWaitSec: 41, maxWaitSec: 3730 }),
    owner({ owner: "(waiting now)", jobs: 3, heldHours: null, waitedHours: 0.7, maxWaitSec: 2472 }),
  ],
  reasons: {
    jobs: 74,
    waitedHours: 30.8,
    byReason: ZERO_REASONS.map((r) => (r.reason === "slots" ? { ...r, hours: 21, share: 0.68, jobs: 48 } : r)),
    noSummary: { jobs: 9, hours: 1.1 },
  },
  suspensions: { events: 14, jobs: 6 },
  timeouts: { total: 5, maxWait: 4, stopped: 1, diskFull: 0, simulator: 1 },
  failOpen: 0,
  reaps: 1,
  notCovered: ["killed-waiters", "reaped-holders"],
};
const PT = { timeZone: "America/Los_Angeles" };
/** The cells of the table row whose first cell is `first` (cells are separated by two or more spaces). */
const row = (text: string, first: string): string[] | undefined => text.split("\n").map((l) => l.trim().split(/ {2,}/)).find((c) => c[0] === first);

describe("formatQueueStats", () => {
  it("prints the heading with the window in the given zone, and the coverage lines", () => {
    const text = formatQueueStats(FULL, PT).split("\n");
    expect(text[0]).toBe("heavy queue stats  last 24 h  2026-12-08 12:00 PST to 2026-12-09 12:00 PST");
    expect(text[1]).toBe("log from 2026-11-22 10:35 PST");
    expect(text[2]).toBe("owner and priority known for 380 of 412 jobs started (32 from an older build)");
    expect(text[3]).toBe("not covered: waiters killed while waiting; 1 reaped holder's held time");
  });

  it("prints the waits table in minutes and seconds, with the high-passed-normal and waiting-now lines", () => {
    const text = formatQueueStats(FULL, PT);
    expect(text).toMatch(/^WAITS \(jobs started in the window\)$/m);
    expect(row(text, "PRI")).toEqual(["PRI", "STARTED", ">60 s", "MEDIAN", "P90", "MAX"]);
    expect(row(text, "all")).toEqual(["all", "412", "61", "0:00", "6:40", "2:33:33"]);
    expect(row(text, "high")).toEqual(["high", "22", "3", "0:04", "1:12", "3:05"]);
    expect(row(text, "unknown")).toEqual(["unknown", "32", "3", "0:00", "2:10", "14:02"]);
    expect(text).toContain("  high starts that passed a waiting normal job: 17");
    expect(text).toContain("  waiting now: 3, longest so far 41:12");
  });

  it("prints a dash for each figure of a priority with no jobs, and no longest wait when none is waiting", () => {
    const text = formatQueueStats({ ...FULL, waits: { ...FULL.waits, high: none }, waitingNow: { count: 0, longestSec: null } }, PT);
    expect(row(text, "high")).toEqual(["high", "0", "0", "–", "–", "–"]);
    expect(text).toContain("  waiting now: 0\n");
  });

  it.each<[string, string, string]>([
    ["90 minutes", "2026-12-09T18:30:00.000Z", "last 90 min"],
    ["a day", "2026-12-08T20:00:00.000Z", "last 24 h"],
    ["two days", "2026-12-07T20:00:00.000Z", "last 2 d"],
    ["seven days", "2026-12-02T20:00:00.000Z", "last 7 d"],
  ])("names a window of %s in the heading", (_name, since, want) => {
    expect(formatQueueStats({ ...FULL, window: { ...FULL.window, since } }, PT).split("\n")[0]).toContain(`stats  ${want}  `);
  });

  it("prints the time, owner and reason tables from the figures", () => {
    const text = formatQueueStats(FULL, PT);
    expect(text).toContain("  waited 31.9 h  held 48.7 h  waited/held 0.66");
    expect(text).toContain("  waited includes 1.4 h of waits that ended in a timeout or fail-open and 0.7 h of jobs still waiting; held includes suspended time and 2 holders still running");
    expect(text).toMatch(/^BY OWNER \(label text before the first ":"\)$/m);
    expect(row(text, "OWNER")).toEqual(["OWNER", "JOBS", "HELD h", "WAITED h", "MEDIAN WAIT", "MAX WAIT"]);
    expect(row(text, "1234")).toEqual(["1234", "96", "14.2", "9.8", "0:41", "1:02:10"]);
    expect(row(text, "(waiting now)")).toEqual(["(waiting now)", "3", "–", "0.7", "–", "41:12"]);
    expect(text).toMatch(/^WHY JOBS WAITED \(waiting time each reason held, from 74 jobs; reasons overlap\)$/m);
    expect(row(text, "REASON")).toEqual(["REASON", "HOURS", "SHARE", "JOBS"]);
    expect(row(text, REASON_NAMES.slots)).toEqual([REASON_NAMES.slots, "21.0", "68%", "48"]);
    expect(text).toContain("  9 jobs waited 1.1 h with no reason recorded (older build, or no refused poll)");
    expect(text).toContain("SUSPENSIONS  14 (6 jobs)");
    expect(text).toContain("TIMEOUTS     5 (max-wait 4, stopped 1, disk-full 0; 1 in the simulator slot); fail-open 0");
  });

  it("shows the 15 largest owners, then (waiting now), then one row folding the rest", () => {
    const many = Array.from({ length: 19 }, (_, i) => owner({ owner: `o${String(i).padStart(2, "0")}`, jobs: 1, heldHours: 20 - i, waitedHours: 1, medianWaitSec: 0, maxWaitSec: 0 }));
    const text = formatQueueStats({ ...FULL, owners: [...many, FULL.owners[1]!] }, PT);
    const names = text.split("\n").map((l) => l.trim().split(/ {2,}/)[0]!).filter((n) => /^(o\d\d|\(waiting now\)|… .*)$/.test(n));
    expect(names).toEqual([...many.slice(0, 15).map((o) => o.owner), "(waiting now)", "… 4 more owners"]);
    expect(row(text, "… 4 more owners")).toEqual(["… 4 more owners", "4", "14.0", "4.0"]);
  });

  it("leaves out the older-build note when there is none, and reads a log that starts inside the window", () => {
    const text = formatQueueStats({ ...FULL, unattributed: 0, window: { ...FULL.window, logFrom: "2026-12-09T05:00:00.000Z" } }, PT);
    expect(text).toContain("owner and priority known for 412 of 412 jobs started");
    expect(text).not.toContain("older build)");
    expect(text).toContain("log from 2026-12-08 21:00 PST (the window reaches back before it)");
  });

  it("says plainly that there is no log", () => {
    expect(formatQueueStats({ ...FULL, window: { ...FULL.window, logFrom: null } }, PT)).toContain("log: none found");
  });
});
