import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlockedTracker } from "../src/lease-blocked.js";
import { acquireLease, tryAcquireLease, type HolderMeta, type LeaseHandle, type LeaseOptions } from "../src/lease.js";
import type { HeadroomReading } from "../src/headroom-sampler.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantCpu, plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const GB = 2 ** 30;
const MEMSIZE = 16 * GB;
/** The events are read as plain records: this suite pins the shape on the wire, not the union's type. */
type Wire = Record<string, unknown>;

/**
 * 16 GB with the default 25% reserve is 12 GB usable, 3 GB for an unmatched command at ceiling 4, and a 4 GB reserve. At 62.5% free (10 GB) the budget is 6 GB
 * (free less reserve) while nothing is settled; holders planted here are young, so each is charged in full.
 */
const reading = (step: number, freePct = 62.5): HeadroomReading => ({
  level: step === 0 ? "critical" : "normal",
  step,
  signals: { level: step === 0 ? "critical" : "normal", memsizeBytes: MEMSIZE, freePct },
});

describe("blocked reasons", () => {
  let tmp: string;
  let lease: ScriptedLease;
  const ticks = { idle: 10_000, total: 20_000 };
  const at = (step: number, over: Partial<LeaseOptions> = {}): LeaseOptions => lease.opts({ headroom: scriptedHeadroomSampler(reading(step)), cpuTimes: () => ticks, pollMs: 3_000, ...over });
  const wire = (type: string): Wire[] => (lease.events as unknown as Wire[]).filter((e) => String(e.type) === type);
  const cpu = (busy: number | null): void => {
    if (busy !== null) plantCpu(lease, busy, { idle: ticks.idle - Math.round((1 - busy) * 1_000), total: ticks.total - 1_000 }, { ageMs: 5_000 });
  };
  const spacingMark = (agoMs: number): void => {
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lease.dir, "lastAdmit"), "");
    utimesSync(join(lease.dir, "lastAdmit"), (lease.clock.ms - agoMs) / 1000, (lease.clock.ms - agoMs) / 1000);
  };
  const live = (weight: number, rec: Record<string, unknown> = {}, id = "4242-live"): void => plantHolder(lease, id, { weight, ...rec });
  const ahead = (seq: number, weight: number, extra: Record<string, unknown> = {}): void => plantTicket(lease, `t${seq}`, seq, { capacity: 4, ceiling: 4, ready: true, weight, ...extra });
  /** One refused poll: the waiter gives up at once, so the one event of its first poll is all there is. */
  const refusedOnce = async (meta: Partial<HolderMeta> = {}, over: Partial<LeaseOptions> = {}): Promise<void> => {
    const r = await acquireLease(at(4, over), { command: "npm test", cwd: "/w", weight: 3 * GB, ...meta }, { maxWaitMs: 0 });
    if ("leased" in r) (r as LeaseHandle).release();
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-blocked-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 4, heavyWarning: 1 }, alive: [process.pid, 4242] });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  type Row = {
    name: string;
    setup: () => void;
    meta?: Partial<HolderMeta>;
    step?: number;
    reasons: string[];
    would: boolean;
    expected?: Wire;
  };
  const gated = { gated: true, weight: GB };
  const rows: Row[] = [
    { name: "memory alone: a live holder leaves too little", setup: () => live(5 * GB), reasons: ["memory"], would: false, expected: { aheadCount: 0, taken: 5 * GB, budget: 6 * GB, step: 4, level: "normal" } },
    {
      name: "memory and ahead: only a ticket ahead overfills the budget",
      setup: () => ahead(1, 4 * GB),
      reasons: ["memory", "ahead"],
      would: true,
      expected: { aheadCount: 1, taken: 4 * GB, budget: 6 * GB, head: { seq: 1, weight: 4 * GB, ready: true } },
    },
    { name: "memory and exclusive: a live holder heavier than the budget", setup: () => live(1000 * GB), reasons: ["memory", "exclusive"], would: false },
    { name: "memory, ahead and exclusive: a ticket ahead heavier than the budget", setup: () => ahead(1, 1000 * GB), reasons: ["memory", "ahead", "exclusive"], would: true },
    { name: "memory and step0: critical pressure admits nothing", setup: () => {}, step: 0, reasons: ["memory", "step0"], would: false },
    { name: "step0 with a live holder is not exclusive: step 0 zeroes the budget", setup: () => live(GB), step: 0, reasons: ["memory", "step0"], would: false },
    { name: "cpu alone: the machine is busy", setup: () => (live(GB), cpu(0.9)), meta: gated, reasons: ["cpu"], would: true },
    { name: "cpu alone: no CPU reading yet", setup: () => (live(GB), cpu(null)), meta: gated, reasons: ["cpu"], would: true },
    { name: "spacing alone: a gated start 1 s ago", setup: () => (live(GB), cpu(0.1), spacingMark(1_000)), meta: gated, reasons: ["spacing"], would: true },
    { name: "suspended alone: a live holder is suspended", setup: () => (live(GB, { suspended: true }), cpu(0.1)), meta: gated, reasons: ["suspended"], would: true },
    {
      name: "behindGated alone: an older gated ticket that is not ready is not counted ahead",
      setup: () => (live(GB), cpu(0.1), ahead(1, GB, { gated: true, ready: false })),
      meta: gated,
      reasons: ["behindGated"],
      would: true,
      expected: { aheadCount: 0, head: { seq: 1, weight: GB, ready: false } },
    },
    {
      name: "behindGated and ahead: an older gated ticket that is ready",
      setup: () => (live(GB), cpu(0.1), ahead(1, GB, { gated: true })),
      meta: gated,
      reasons: ["behindGated", "ahead"],
      would: true,
      expected: { aheadCount: 1 },
    },
    { name: "the three gates together", setup: () => (live(GB, { suspended: true }), cpu(0.9), spacingMark(1_000)), meta: gated, reasons: ["cpu", "spacing", "suspended"], would: true },
    {
      name: "every reason that can hold a poll together except step0",
      setup: () => (live(4 * GB, { suspended: true }), cpu(0.9), spacingMark(1_000), ahead(1, 1000 * GB, { gated: true })),
      meta: gated,
      reasons: ["memory", "cpu", "spacing", "suspended", "behindGated", "ahead", "exclusive"],
      would: true,
    },
    {
      name: "wouldFitLiveOnly through the nothing-live clause: a waiter heavier than the budget would run alone",
      setup: () => ahead(1, GB),
      meta: { weight: 8 * GB },
      reasons: ["memory", "ahead"],
      would: true,
    },
    {
      name: "no gate reason when the no-wedge clause admits a gated waiter past its failed gates",
      setup: () => (cpu(0.9), ahead(1, 4 * GB)),
      meta: { gated: true },
      reasons: ["memory", "ahead"],
      would: true,
    },
  ];

  it.each(rows)("$name", async ({ setup, meta, step = 4, reasons, would, expected }) => {
    setup();
    await refusedOnce(meta, { headroom: scriptedHeadroomSampler(reading(step)), cpuTimes: () => ticks });
    const [event, ...rest] = wire("blocked");
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ type: "blocked", class: "heavy", reasons, wouldFitLiveOnly: would, waitedMs: 0, ...expected });
    // `ahead` describes the line and never holds a poll alone.
    expect((event.reasons as string[]).some((r) => r !== "ahead")).toBe(true);
  });

  /** The waiter's own ticket at each refused poll, read on `onWait` (the ticket is removed when the wait ends). */
  const ticketsWhileWaiting = async (meta: Partial<HolderMeta>): Promise<Wire[]> => {
    const seen: Wire[] = [];
    await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB, ...meta }, {
      maxWaitMs: 4_000,
      onWait: () => {
        const waiting = join(lease.dir, "waiting");
        for (const f of readdirSync(waiting)) seen.push(JSON.parse(readFileSync(join(waiting, f), "utf8")));
      },
    });
    return seen;
  };

  it.each<[string, () => void, Partial<HolderMeta>, boolean]>([
    ["memory refuses it", () => live(5 * GB), {}, false],
    ["only a gate refuses it", () => (live(GB), cpu(0.9)), { gated: true, weight: GB }, true],
  ])("writes fits to the ticket, and the time waited at each poll, when %s", async (_name, setup, meta, fits) => {
    setup();
    const seen = await ticketsWhileWaiting(meta);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.map((t) => t.fits)).toEqual(seen.map(() => fits));
    expect(seen[0].waitedMs).toBe(0);
    expect(seen[1].waitedMs).toBe(lease.clock.sleeps[0]);
  });

  it.each<[string, Record<string, unknown>, Wire]>([
    ["a head ticket's own fits is carried", { fits: false }, { seq: 1, weight: 4 * GB, ready: true, fits: false }],
    ["a head ticket's fits of the wrong type is read as absent", { fits: "no", ready: "yes" }, { seq: 1, weight: 4 * GB }],
  ])("%s", async (_name, extra, head) => {
    ahead(1, 4 * GB, extra);
    await refusedOnce();
    expect(wire("blocked")[0].head).toEqual(head);
  });

  it("reports the first ticket in admission order as the head, whichever is ready", async () => {
    live(GB);
    cpu(0.1);
    ahead(5, 4 * GB);
    ahead(2, 2 * GB, { gated: true, ready: false });
    await refusedOnce({ gated: true, weight: GB });
    expect(wire("blocked")[0].head).toMatchObject({ seq: 2, weight: 2 * GB, ready: false });
  });

  it("never takes a stale ticket for the head, though it is older", async () => {
    plantTicket(lease, "stale", 1, { capacity: 4, ceiling: 4, ready: true, weight: GB }, { ageMs: 60_000 });
    ahead(5, 4 * GB);
    await refusedOnce();
    expect(wire("blocked")[0].head).toMatchObject({ seq: 5, weight: 4 * GB });
  });

  describe("in count mode", () => {
    it("leaves out every byte figure and keeps the reasons", async () => {
      const count = scriptedHeadroomSampler({ level: "normal", step: 3, signals: { level: "normal" } });
      // Capacity 3 at step 3: two live and one ticket ahead leave no slot for a fourth, though two live and the waiter would fit.
      for (const id of ["4242-a", "4242-b"]) live(0, {}, id);
      ahead(1, 0);
      await refusedOnce({ weight: undefined }, { headroom: count });
      const event = wire("blocked")[0];
      expect(event).toMatchObject({ reasons: ["memory", "ahead"], wouldFitLiveOnly: true, aheadCount: 1 });
      for (const key of ["taken", "budget"]) expect(event).not.toHaveProperty(key);
      expect(event.head).not.toHaveProperty("weight");
    });

    it("never calls a holder exclusive in count mode, where every weight is 1 and a capacity of 0 is not a budget it exceeds", async () => {
      live(0);
      await refusedOnce({ weight: undefined }, { headroom: scriptedHeadroomSampler({ level: "critical", step: 0, signals: { level: "critical" } }) });
      expect(wire("blocked")[0]).toMatchObject({ reasons: ["memory", "step0"] });
    });

    it("never applies the nothing-live clause to wouldFitLiveOnly, which only weight mode has", async () => {
      // A ceiling of 0 leaves no slot at any step, so nothing is live and the waiter still does not fit.
      await refusedOnce({ weight: undefined }, { headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal" } }), policy: { heavyCeiling: 0, heavyWarning: 0 } });
      expect(wire("blocked")[0]).toMatchObject({ reasons: ["memory"], wouldFitLiveOnly: false });
    });
  });

  describe("how often an event is written", () => {
    it("writes nothing beyond today's acquire and release for a ticket admitted at its first poll", async () => {
      const r = (await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: GB }, { maxWaitMs: 0 })) as LeaseHandle;
      r.release();
      expect(lease.events.map((e) => e.type)).toEqual(["acquire", "release"]);
      expect(wire("acquire")[0]).not.toHaveProperty("blockedMs");
      expect(wire("acquire")[0]).not.toHaveProperty("backfillMs");
    });

    it("writes nothing for a refused tryAcquireLease, which has no ticket", () => {
      live(5 * GB);
      expect(tryAcquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB })).toBeNull();
      expect(wire("blocked")).toEqual([]);
    });

    it("writes one event for the same reason set across polls, and one more when the set changes", async () => {
      live(5 * GB);
      lease.clock.onSleep = () => {
        const n = lease.clock.sleeps.length;
        if (n === 2) {
          rmSync(join(lease.dir, "holders", "4242-live.json"), { force: true });
          ahead(0, 4 * GB); // seq 0: the waiter took seq 1 at its first poll, so this one is older.
        }
        if (n === 3) rmSync(join(lease.dir, "waiting", "t0.json"), { force: true });
      };
      const h = (await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB })) as LeaseHandle;
      h.release();
      const [first, second, ...rest] = wire("blocked");
      expect(rest).toEqual([]);
      expect(first).toMatchObject({ reasons: ["memory"], waitedMs: 0, wouldFitLiveOnly: false });
      expect(second).toMatchObject({ reasons: ["memory", "ahead"], waitedMs: lease.clock.sleeps[0] + lease.clock.sleeps[1], wouldFitLiveOnly: true });
      // The first two polls (0 and sleep 1) are memory alone; the third poll's interval to the admission is memory and ahead.
      const acquire = wire("acquire")[0];
      expect(acquire.blockedMs).toEqual({ memory: acquire.waitedMs, ahead: lease.clock.sleeps[2] });
      expect(acquire.backfillMs).toBe(lease.clock.sleeps[2]);
    });

    it("writes another event when wouldFitLiveOnly flips under the same reasons", async () => {
      live(4 * GB);
      ahead(0, 4 * GB);
      lease.clock.onSleep = () => {
        const n = lease.clock.sleeps.length;
        if (n === 2) rmSync(join(lease.dir, "holders", "4242-live.json"), { force: true });
        if (n === 3) rmSync(join(lease.dir, "waiting", "t0.json"), { force: true });
      };
      const h = (await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB })) as LeaseHandle;
      h.release();
      const events = wire("blocked");
      expect(events.map((e) => [e.reasons, e.wouldFitLiveOnly])).toEqual([[["memory", "ahead"], false], [["memory", "ahead"], true]]);
      expect(wire("acquire")[0].backfillMs).toBe(lease.clock.sleeps[2]);
    });

    it("puts the same summary on a timeout, the end of the longest waits", async () => {
      live(5 * GB);
      const r = await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB }, { maxWaitMs: 4_000 });
      expect("refused" in r).toBe(true);
      const timeout = wire("timeout")[0];
      expect(timeout).toMatchObject({ refused: "max-wait", waitedMs: 4_000, blockedMs: { memory: 4_000 }, backfillMs: 0 });
    });

    it("stops writing at 20 events per ticket while the summary still counts every interval", async () => {
      live(5 * GB);
      lease.clock.onSleep = () => {
        const n = lease.clock.sleeps.length;
        // The holder keeps beating, as a live one does, so it is not reaped as stale over the 2 minutes of this wait.
        const holder = join(lease.dir, "holders", "4242-live.json");
        if (existsSync(holder)) utimesSync(holder, lease.clock.ms / 1000, lease.clock.ms / 1000);
        rmSync(join(lease.dir, "waiting", "t0.json"), { force: true });
        if (n < 40 && n % 2 === 1) ahead(0, GB);
        if (n === 40) rmSync(join(lease.dir, "holders", "4242-live.json"), { force: true });
      };
      const h = (await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB })) as LeaseHandle;
      h.release();
      expect(wire("blocked")).toHaveLength(20);
      const acquire = wire("acquire")[0];
      expect((acquire.blockedMs as Record<string, number>).memory).toBe(acquire.waitedMs);
      expect((acquire.blockedMs as Record<string, number>).ahead).toBeGreaterThan(0);
    });

    it("writes no ticket and no blocked line for a poll that found the lease busy (a guard: it holds before the change too)", async () => {
      live(5 * GB);
      mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(lease.dir, ".mutex"), "");
      utimesSync(join(lease.dir, ".mutex"), lease.clock.ms / 1000, lease.clock.ms / 1000);
      await refusedOnce();
      expect(existsSync(join(lease.dir, "waiting")) ? readdirSync(join(lease.dir, "waiting")) : []).toEqual([]);
      expect(wire("blocked")).toEqual([]);
    });
  });

  describe("BlockedTracker", () => {
    const held = (reasons: string[], would: boolean) => ({ reasons: reasons as never, wouldFitLiveOnly: would });
    it.each<[string, string[], boolean, number]>([
      ["fits live-only and nothing a backfill keeps", ["memory", "ahead"], true, 1_000],
      ["fits live-only but the CPU gate holds it", ["memory", "cpu", "ahead"], true, 0],
      ["fits live-only but the spacing gate holds it", ["memory", "spacing", "ahead"], true, 0],
      ["fits live-only but a live holder is suspended", ["memory", "suspended", "ahead"], true, 0],
      ["fits live-only but it is behind an older gated ticket", ["memory", "behindGated", "ahead"], true, 0],
      ["fits live-only at step 0", ["memory", "step0"], true, 0],
      ["does not fit live-only", ["memory"], false, 0],
    ])("credits backfill time for a poll that %s: %i ms", (_name, reasons, would, expected) => {
      const t = new BlockedTracker();
      t.record(0, held(reasons, would));
      const summary = t.summary(1_000)!;
      expect(summary.backfillMs).toBe(expected);
      for (const r of reasons) expect(summary.blockedMs[r as "memory"]).toBe(1_000);
    });

    it("writes an event for a flip of wouldFitLiveOnly under the same reasons, and not for a repeat", () => {
      const t = new BlockedTracker();
      expect([t.record(0, held(["memory", "ahead"], false)), t.record(1, held(["memory", "ahead"], false)), t.record(2, held(["memory", "ahead"], true)), t.record(3, held(["memory", "ahead"], true))]).toEqual([true, false, true, false]);
    });

    it("keeps the cap of 20 for flips too", () => {
      const t = new BlockedTracker();
      const written = Array.from({ length: 50 }, (_, n) => t.record(n, held(["memory"], n % 2 === 0))).filter(Boolean);
      expect(written).toHaveLength(20);
    });
  });
});
