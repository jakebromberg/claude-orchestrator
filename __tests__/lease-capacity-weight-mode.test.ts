import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, leaseStatus, tryAcquireLease, type HolderMeta, type LeaseHandle, type LeaseOptions, type LeaseRefusal } from "../src/lease.js";
import type { HeadroomReading } from "../src/headroom-sampler.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantCpu, plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const GB = 2 ** 30;
/** 64 GB with the default 25% reserve: 48 GB usable and a 16 GB reserve. */
const MEMSIZE = 64 * GB;
const isHandle = (r: LeaseHandle | LeaseRefusal): r is LeaseHandle => "leased" in r;
/** A ticket older than the 15 s freshness window, so it is passed over. */
const STALE_MS = 16_000;

/** The memory reading: step 4 with `freePct` free, so the budget is `min(usable, free - reserve)`; 100% leaves the whole 48 GB. */
const reading = (freePct = 100): HeadroomReading => ({ level: "normal", step: 4, signals: { level: "normal", memsizeBytes: MEMSIZE, freePct } });

/** The count capacity is enforced in weight mode (the machine's memory is known), for every kind of acquire. */
describe("count capacity in weight mode", () => {
  let tmp: string;
  let lease: ScriptedLease;
  const ticks = { idle: 10_000, total: 20_000 };
  /** Ceiling 2 unless `ceiling` says otherwise: at step 4 the capacity is the ceiling. */
  const at = (over: Partial<LeaseOptions> & { ceiling?: number; freePct?: number } = {}): LeaseOptions => {
    const { ceiling = 2, freePct, ...rest } = over;
    return lease.opts({ headroom: scriptedHeadroomSampler(reading(freePct)), policy: { heavyCeiling: ceiling, heavyWarning: 1 }, ...rest });
  };
  const ungated = (weight = 2 * GB): HolderMeta => ({ command: "hook call", cwd: "/w", weight });
  const gated = (weight = 2 * GB): HolderMeta => ({ command: "queued", cwd: "/w", weight, gated: true });
  const live = (id: string, weight = 2 * GB): void => plantHolder(lease, id, { weight });
  /** A waiting ticket another process wrote; the owner's capacity and ceiling are 2 unless `extra` says otherwise. */
  const ticket = (seq: number, extra: Record<string, unknown> = {}, opts: { ageMs?: number } = {}): void =>
    plantTicket(lease, `t${seq}`, seq, { capacity: 2, ceiling: 2, ready: true, weight: 2 * GB, ...extra }, opts);
  const holders = (): string[] => {
    try {
      return readdirSync(join(lease.dir, "holders")).filter((n) => n.endsWith(".json"));
    } catch {
      return [];
    }
  };
  const wire = (type: string): Record<string, unknown>[] => (lease.events as unknown as Record<string, unknown>[]).filter((e) => e.type === type);
  /** Refreshes every holder's heartbeat at the fake clock, as a live holder's own timer would. */
  const beat = (): void => holders().forEach((f) => utimesSync(join(lease.dir, "holders", f), lease.clock.ms / 1000, lease.clock.ms / 1000));
  /** One poll that gives up at once. */
  const once = (o: LeaseOptions, meta: HolderMeta): Promise<LeaseHandle | LeaseRefusal> => acquireLease(o, meta, { maxWaitMs: 0 });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-capacity-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 2, heavyWarning: 1 }, alive: [process.pid, 4242] });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it("never admits past capacity to a mix of hook (ungated) and gated acquires", async () => {
    const o = at();
    const taken: LeaseHandle[] = [];
    let refused = 0;
    for (let i = 0; i < 8; i++) {
      // With no CPU reading the CPU gate passes, and 21 s clears the gated start spacing, so only the count can refuse one.
      lease.clock.ms += 21_000;
      beat();
      const r = await once(o, i % 2 === 0 ? ungated() : gated());
      if (isHandle(r)) taken.push(r);
      else refused++;
    }
    expect(taken.length).toBe(2);
    expect(refused).toBe(6);
    expect(leaseStatus(o).live.length).toBe(2);
    expect(wire("acquire").every((e) => (e.live as number) <= (e.capacity as number))).toBe(true);
    for (const h of taken) h.release();
  });

  it("holds a ticketed gated waiter while the slots are full, and admits it when one frees", async () => {
    const o = at();
    const a = tryAcquireLease(o, ungated())!;
    const b = tryAcquireLease(o, ungated())!;
    lease.clock.onSleep = () => {
      lease.clock.onSleep = () => {};
      a.release();
    };
    const r = await acquireLease(o, gated(), { maxWaitMs: 60_000 });
    expect(isHandle(r)).toBe(true);
    expect(lease.clock.sleeps.length).toBeGreaterThan(0);
    expect(leaseStatus(o).live.length).toBe(2);
    if (isHandle(r)) r.release();
    b.release();
  });

  describe("an ungated acquire and the tickets ahead of it", () => {
    it.each<[name: string, setUp: () => void, over: { ceiling?: number }, admitted: boolean]>([
      ["no ticket, one slot free", () => {}, {}, true],
      ["a gated ticket ahead that failed its gates, which holds the one free slot", () => ticket(1, { gated: true, ready: false }), {}, false],
      ["a gated ticket ahead that passed its gates", () => ticket(1, { gated: true, ready: true }), {}, false],
      ["an ungated ticket ahead", () => ticket(1), {}, false],
      ["a gated ticket ahead that failed its gates, with a second slot free", () => ticket(1, { gated: true, ready: false }), { ceiling: 3 }, true],
      ["a stale gated ticket ahead", () => ticket(1, { gated: true, ready: false }, { ageMs: STALE_MS }), {}, true],
      ["a gated ticket whose owner's ceiling leaves it no slot", () => ticket(1, { gated: true, ready: false, capacity: 1, ceiling: 1 }), {}, true],
    ])("with %s", async (_name, setUp, over, admitted) => {
      live("4242-a");
      setUp();
      const r = await once(at(over), ungated());
      expect(isHandle(r)).toBe(admitted);
      if (isHandle(r)) r.release();
    });

    it("also holds a one-shot try acquire, which writes no ticket, behind a gated ticket that failed its gates", () => {
      live("4242-a");
      ticket(1, { gated: true, ready: false });
      expect(tryAcquireLease(at(), ungated())).toBeNull();
      expect(tryAcquireLease(at({ ceiling: 3 }), ungated())).not.toBeNull();
    });

    it("lets the gated ticket take the slot first once its gates pass", async () => {
      const o = at();
      live("4242-a");
      // The hook call is refused while the gated ticket waits; the gated waiter takes the slot; the hook call is refused again at capacity.
      ticket(1, { gated: true, ready: false });
      expect(isHandle(await once(o, ungated()))).toBe(false);
      rmSync(join(lease.dir, "waiting", "t1.json"));
      const g = (await once(o, gated())) as LeaseHandle;
      expect(isHandle(g)).toBe(true);
      expect(isHandle(await once(o, ungated()))).toBe(false);
      g.release();
    });
  });

  it("counts the tickets ahead of a gated acquire, ungated ones included", async () => {
    live("4242-a");
    ticket(1);
    expect(isHandle(await once(at(), gated()))).toBe(false);
    rmSync(join(lease.dir, "waiting", "t1.json"));
    const r = await once(at(), gated());
    expect(isHandle(r)).toBe(true);
    if (isHandle(r)) r.release();
  });

  describe("the byte budget", () => {
    // 64 GB at 37.5% free: 24 GB free less the 16 GB reserve is an 8 GB budget, and a holder planted now is charged in full.
    const tight = { ceiling: 4, freePct: 37.5 };

    it.each<[name: string, ticketExtra: Record<string, unknown>, admitted: boolean]>([
      ["a gated ticket ahead that failed its gates reserves a slot but not its bytes", { gated: true, ready: false }, true],
      ["a ticket ahead that is ready reserves its bytes", { ready: true }, false],
    ])("%s", async (_name, extra, admitted) => {
      live("4242-a");
      ticket(1, { capacity: 4, ceiling: 4, weight: 8 * GB, ...extra });
      const r = await once(at(tight), ungated());
      expect(isHandle(r)).toBe(admitted);
      if (isHandle(r)) r.release();
    });

    it("still refuses by bytes with slots free", async () => {
      live("4242-a", 7 * GB);
      expect(isHandle(await once(at(tight), ungated()))).toBe(false);
    });
  });

  describe("a command heavier than the budget", () => {
    it("runs alone when nothing is live", async () => {
      const r = await once(at(), ungated(100 * GB));
      expect(isHandle(r)).toBe(true);
      expect(leaseStatus(at()).live.length).toBe(1);
      if (isHandle(r)) r.release();
    });

    it("runs alone past a gated ticket that failed its gates, while a slot is free", async () => {
      ticket(1, { gated: true, ready: false });
      const r = await once(at(), ungated(100 * GB));
      expect(isHandle(r)).toBe(true);
      if (isHandle(r)) r.release();
    });

    it("waits for a live holder to go, whatever the slots", async () => {
      live("4242-a");
      expect(isHandle(await once(at({ ceiling: 4 }), ungated(100 * GB)))).toBe(false);
    });
  });

  describe("a borrowed or inherited slot", () => {
    it("is admitted at capacity through the inherited holder id, without writing a holder", async () => {
      live("4242-a");
      live("4242-b");
      const r = await once(at({ inheritedHolderId: "4242-a" }), ungated());
      expect(isHandle(r) && r.id).toBe("4242-a");
      expect(isHandle(r) && (r as LeaseHandle & { borrowed?: boolean }).borrowed).toBe(true);
      expect(holders().sort()).toEqual(["4242-a.json", "4242-b.json"]);
      expect(wire("acquire")).toEqual([]);
    });

    it("is admitted at capacity by a detached re-acquire of a live holder's id", async () => {
      live("4242-a");
      live("4242-b");
      const meta: HolderMeta = { ...ungated(), detached: { id: "4242-a", sessionPid: 4242, expiresAt: lease.clock.ms + 60_000 } };
      const r = await once(at(), meta);
      expect(isHandle(r) && r.id).toBe("4242-a");
      expect(holders().sort()).toEqual(["4242-a.json", "4242-b.json"]);
    });

    it("does not bypass capacity for an id that is not live", async () => {
      live("4242-a");
      live("4242-b");
      expect(isHandle(await once(at({ inheritedHolderId: "4242-gone" }), ungated()))).toBe(false);
    });
  });

  describe("blocked reasons", () => {
    const reasons = async (meta: HolderMeta, over: Parameters<typeof at>[0] = {}): Promise<Record<string, unknown>> => {
      await once(at(over), meta);
      const [event, ...rest] = wire("blocked");
      expect(rest).toEqual([]);
      return event;
    };

    it("names the slots, not the memory, when only the count refuses", async () => {
      live("4242-a");
      live("4242-b");
      expect(await reasons(ungated())).toMatchObject({ reasons: ["slots"], wouldFitLiveOnly: false, aheadCount: 0 });
    });

    it("names the slots when a gated ticket ahead that failed its gates holds the last one; it would fit without the line", async () => {
      live("4242-a");
      ticket(1, { gated: true, ready: false });
      expect(await reasons(ungated())).toMatchObject({ reasons: ["slots"], wouldFitLiveOnly: true, aheadCount: 0, head: { seq: 1, ready: false } });
    });

    it("names the memory and the slots when both refuse", async () => {
      live("4242-a", 7 * GB);
      live("4242-b", 7 * GB);
      expect(await reasons(ungated(), { ceiling: 2, freePct: 37.5 })).toMatchObject({ reasons: ["memory", "slots"] });
    });

    describe("in count mode, with the machine's memory unknown", () => {
      const unknown = (over: Partial<LeaseOptions> = {}): LeaseOptions =>
        lease.opts({ headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal" } }), policy: { heavyCeiling: 2, heavyWarning: 1 }, ...over });

      it("names the slots when a gated ticket ahead that failed its gates holds the last one", async () => {
        live("4242-a");
        ticket(1, { gated: true, ready: false });
        await once(unknown(), ungated());
        expect(wire("blocked")).toMatchObject([{ reasons: ["slots"], wouldFitLiveOnly: true }]);
      });

      it("names the memory once, not the slots too, when the live holders alone fill the capacity", async () => {
        live("4242-a");
        live("4242-b");
        await once(unknown(), ungated());
        expect(wire("blocked")).toMatchObject([{ reasons: ["memory"], wouldFitLiveOnly: false }]);
      });
    });

    it("names neither when only a gate refuses", async () => {
      live("4242-a");
      plantCpu(lease, 0.99, { idle: ticks.idle - 10, total: ticks.total - 1_000 }, { ageMs: 5_000 });
      expect((await reasons(gated(), { cpuTimes: () => ticks })).reasons).toEqual(["cpu"]);
    });
  });
});
