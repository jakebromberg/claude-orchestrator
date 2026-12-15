import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { simulatorCapacity } from "../src/headroom.js";
import { acquireLease, leaseStatus, releaseHolder, tryAcquireLease, type HolderMeta, type LeaseHandle, type LeaseOptions, type LeaseRefusal } from "../src/lease.js";
import { formatAdmitted, formatNoSlot } from "../src/lease-messages.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const sim: HolderMeta = { command: "xcodebuild test", label: "s1: ios tests", cwd: "/work", simulator: true };
const heavyOnly: HolderMeta = { command: "npm test", cwd: "/work" };
const isHandle = (r: LeaseHandle | LeaseRefusal): r is LeaseHandle => "leased" in r;

describe("simulatorCapacity", () => {
  it.each([[0, 0], [1, 1], [2, 1], [3, 1], [4, 1]])("at step %i gives %i slot(s)", (step, capacity) => {
    expect(simulatorCapacity(step)).toBe(capacity);
  });
});

describe("simulator holder class", () => {
  let tmp: string;
  let lease: ScriptedLease;
  const dirOf = (): string => lease.dir;
  const names = (sub: string): string[] => (existsSync(join(dirOf(), sub)) ? readdirSync(join(dirOf(), sub)).sort() : []);
  const record = (sub: string, id: string): Record<string, unknown> => JSON.parse(readFileSync(join(dirOf(), sub, `${id}.json`), "utf8")) as Record<string, unknown>;
  const opts = (over: Partial<LeaseOptions> = {}): LeaseOptions => lease.opts(over);
  const at = (step: number, over: Partial<LeaseOptions> = {}): LeaseOptions => opts({ headroom: scriptedHeadroomSampler({ level: step === 0 ? "critical" : "normal", step, signals: null }), ...over });
  /** One non-blocking acquire. */
  const take = async (o: LeaseOptions, meta: HolderMeta = sim): Promise<LeaseHandle | LeaseRefusal> => acquireLease(o, meta, { maxWaitMs: 0 });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-simulator-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 4, heavyWarning: 2 } });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("capacity", () => {
    it.each([[0, 0], [1, 1], [2, 1], [3, 1], [4, 1]])("at step %i the status reports %i slot", (step, capacity) => {
      expect(leaseStatus(at(step)).simulator).toEqual({ capacity, live: [] });
    });

    it("refuses at critical, naming the simulator slot, and writes no holder", async () => {
      const r = await take(at(0));
      expect(r).toMatchObject({ refused: "max-wait", slot: "simulator", level: "critical" });
      expect(names("holders")).toEqual([]);
      expect(names("simulator")).toEqual([]);
    });
  });

  describe("one holder at a time", () => {
    it("admits one simulator command, with one holder in each class under one id", async () => {
      const h = (await take(opts())) as LeaseHandle;
      expect(isHandle(h)).toBe(true);
      expect(h.id).toMatch(/^\d+-[0-9a-f]{8}$/);
      expect(names("holders")).toEqual([`${h.id}.json`]);
      expect(names("simulator")).toEqual([`${h.id}.json`]);
      expect(record("simulator", h.id!)).toMatchObject({ id: h.id, pid: process.pid, command: "s1: ios tests" });
      expect(h.childEnv()).toEqual({ CO_LEASE_HOLDER: h.id });
      h.release();
    });

    it("refuses a second while the first runs, with the slot named, and admits it after the release", async () => {
      const first = (await take(opts())) as LeaseHandle;
      const second = await take(opts());
      expect(second).toMatchObject({ refused: "max-wait", slot: "simulator", live: 1 });
      expect(names("holders")).toEqual([`${first.id}.json`]);
      first.release();
      expect(names("holders")).toEqual([]);
      expect(names("simulator")).toEqual([]);
      const third = await take(opts());
      expect(isHandle(third)).toBe(true);
      (third as LeaseHandle).release();
    });

    it("leaves a heavy-only command alone while a simulator command runs", async () => {
      const first = (await take(opts())) as LeaseHandle;
      const other = tryAcquireLease(opts(), heavyOnly);
      expect(other).not.toBeNull();
      expect(names("simulator")).toEqual([`${first.id}.json`]);
      other!.release();
      first.release();
    });

    it("does not touch the simulator class for a command without the flag", async () => {
      const h = (await take(opts(), heavyOnly)) as LeaseHandle;
      expect(names("simulator")).toEqual([]);
      expect(names("holders")).toEqual([`${h.id}.json`]);
      h.release();
    });

    it("releases both holders, once, in the reverse of the order they were taken, with a class on each event", async () => {
      const h = (await take(opts())) as LeaseHandle;
      h.release({ exitCode: 0 });
      h.release({ exitCode: 0 });
      const kinds = lease.events.map((e) => `${e.type}:${e.class}`);
      expect(kinds).toEqual(["acquire:simulator", "acquire:heavy", "release:heavy", "release:simulator"]);
      expect(lease.events.filter((e) => e.type === "release")).toHaveLength(2);
    });

    it("records the child PID in both holders, so each stays live while the child runs", async () => {
      const h = (await take(opts())) as LeaseHandle;
      h.setChildPid(4321, 4321);
      expect(record("holders", h.id!)).toMatchObject({ childPid: 4321, pgid: 4321 });
      expect(record("simulator", h.id!)).toMatchObject({ childPid: 4321 });
      h.release();
    });

    it("reports the admission with the heavy figures and the simulator slot", async () => {
      const h = (await take(opts())) as LeaseHandle;
      expect(h.admission).toMatchObject({ waitedMs: 0, live: 1, capacity: 4, simulator: { live: 1, capacity: 1 } });
      expect(formatAdmitted(h.admission)).toBe("lease: admitted after 0s (pressure=normal, 1/4 live, simulator slot 1/1)");
      h.release();
    });
  });

  describe("order of the line", () => {
    it("admits in ticket order, and a high ticket first, without a slot being free for the ones behind", async () => {
      plantTicket(lease, "w1", 1, { label: "earlier" }, { sub: "simulator-waiting" });
      expect(await take(opts())).toMatchObject({ refused: "max-wait", slot: "simulator" });
      const high = await take(opts(), { ...sim, priority: "high" });
      expect(isHandle(high)).toBe(true);
      (high as LeaseHandle).release();
    });

    it("lets a stale or dead ticket pass", async () => {
      plantTicket(lease, "stale", 1, {}, { sub: "simulator-waiting", ageMs: 60_000 });
      plantTicket(lease, "dead", 2, {}, { sub: "simulator-waiting", dead: true });
      const h = await take(opts());
      expect(isHandle(h)).toBe(true);
      (h as LeaseHandle).release();
    });

    it("writes the waiter's ticket under simulator-waiting, and removes it on admission", async () => {
      const first = (await take(opts())) as LeaseHandle;
      let seen: string[] = [];
      lease.clock.onSleep = () => {
        seen = names("simulator-waiting");
        first.release();
      };
      const second = (await acquireLease(opts(), sim, { maxWaitMs: 60_000 })) as LeaseHandle;
      expect(isHandle(second)).toBe(true);
      expect(seen).toHaveLength(1);
      expect(names("simulator-waiting")).toEqual([]);
      expect(names("waiting")).toEqual([]);
      second.release();
    });

    it("lists the waiter in the status while it waits, under the simulator, and not under the heavy line", async () => {
      plantHolder(lease, "other", { pid: 4242 }, { sub: "simulator" });
      lease.alive.add(4242);
      plantTicket(lease, "w1", 3, { label: "s2: ios tests", priority: "high" }, { sub: "simulator-waiting" });
      const status = leaseStatus(opts());
      expect(status.simulator).toMatchObject({ capacity: 1, live: [{ id: "other", pid: 4242 }], waiting: [{ seq: 3, label: "s2: ios tests", gated: false, priority: "high" }] });
      expect(status).not.toHaveProperty("waiting");
    });
  });

  describe("simulator first, then heavy", () => {
    it("holds the simulator slot while it waits for a heavy slot, and takes both when one frees", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      one.alive.add(4242);
      let held: string[] = [];
      let second: LeaseHandle | LeaseRefusal | undefined;
      let sleeps = 0;
      one.clock.onSleep = () => {
        sleeps++;
        if (sleeps === 1) {
          held = readdirSync(join(one.dir, "simulator"));
          // A second simulator command cannot pass it while it waits, and a heavy-only command waits for the same slot as before.
          void acquireLease(one.opts(), sim, { maxWaitMs: 0 }).then((r) => (second = r));
        }
        if (sleeps === 2) rmSync(join(one.dir, "holders", "busy.json"));
      };
      const h = (await acquireLease(one.opts(), sim, { maxWaitMs: 60_000 })) as LeaseHandle;
      expect(isHandle(h)).toBe(true);
      expect(held).toEqual([`${h.id}.json`]);
      expect(second).toMatchObject({ refused: "max-wait", slot: "simulator" });
      expect(readdirSync(join(one.dir, "holders"))).toEqual([`${h.id}.json`]);
      expect(h.admission).toMatchObject({ live: 1, capacity: 1 });
      h.release();
    });

    it("gives the simulator slot back when the heavy wait ends in a refusal, which names the heavy line", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      one.alive.add(4242);
      const r = await acquireLease(one.opts(), sim, { maxWaitMs: 6_000 });
      expect(r).toMatchObject({ refused: "max-wait" });
      expect(r).not.toHaveProperty("slot");
      expect((r as LeaseRefusal).waitedMs).toBeGreaterThanOrEqual(6_000);
      expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator-waiting"))).toEqual([]);
      expect(readdirSync(join(one.dir, "waiting"))).toEqual([]);
    });

    it("counts one wait budget across both slots", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      plantHolder(one, "sim-busy", { pid: 4242 }, { sub: "simulator" });
      plantHolder(one, "busy", { pid: 4243, expiresAt: one.clock.ms + 600_000 });
      one.alive.add(4242);
      one.alive.add(4243);
      one.clock.onSleep = () => {
        if (one.clock.sleeps.length === 1) rmSync(join(one.dir, "simulator", "sim-busy.json"));
      };
      const start = one.clock.ms;
      const r = await acquireLease(one.opts(), sim, { maxWaitMs: 20_000 });
      expect(r).toMatchObject({ refused: "max-wait" });
      expect(one.clock.ms - start).toBeLessThan(20_000 + 4_000);
      expect((r as LeaseRefusal).waitedMs).toBeGreaterThanOrEqual(20_000);
    });

    it("reports a wait on the simulator slot with the slot named, and one on heavy without", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      plantHolder(one, "sim-busy", { pid: 4242 }, { sub: "simulator" });
      one.alive.add(4242);
      const slots: (string | undefined)[] = [];
      one.clock.onSleep = () => {
        if (one.clock.sleeps.length === 1) {
          rmSync(join(one.dir, "simulator", "sim-busy.json"));
          plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
        }
        if (one.clock.sleeps.length === 3) rmSync(join(one.dir, "holders", "busy.json"));
      };
      const h = (await acquireLease(one.opts(), sim, { maxWaitMs: 60_000, onWait: (s) => slots.push((s as { slot?: string }).slot) })) as LeaseHandle;
      expect(slots).toEqual(["simulator", undefined, undefined]);
      h.release();
    });

    it("lets a waiting heavy-only command and a waiting simulator command both finish once the holder releases (no cycle)", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      const first = (await acquireLease(one.opts(), sim, { maxWaitMs: 0 })) as LeaseHandle;
      const order: string[] = [];
      const heavy = acquireLease(one.opts(), { ...heavyOnly, label: "heavy" }, { maxWaitMs: 600_000 }).then((h) => {
        order.push("heavy");
        (h as LeaseHandle).release();
      });
      const second = acquireLease(one.opts(), { ...sim, label: "sim-2" }, { maxWaitMs: 600_000 }).then((h) => {
        order.push("sim-2");
        (h as LeaseHandle).release();
      });
      one.clock.onSleep = () => {
        if (one.clock.sleeps.length === 4) first.release();
      };
      await Promise.all([heavy, second]);
      expect(order.sort()).toEqual(["heavy", "sim-2"]);
      expect(readdirSync(join(one.dir, "holders"))).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
    });
  });

  describe("one id for both holders", () => {
    it("takes the detached id in both classes, and borrows both for a second hook install of the same call", async () => {
      lease.alive.add(7001);
      const detached = { id: "hook-t1", sessionPid: 7001, expiresAt: lease.clock.ms + 180_000 };
      const first = (await acquireLease(opts(), { ...sim, detached }, { maxWaitMs: 0 })) as LeaseHandle;
      expect(first.id).toBe("hook-t1");
      expect(names("holders")).toEqual(["hook-t1.json"]);
      expect(names("simulator")).toEqual(["hook-t1.json"]);
      expect(record("simulator", "hook-t1")).toMatchObject({ pid: 7001, expiresAt: detached.expiresAt });
      const again = (await acquireLease(opts(), { ...sim, detached }, { maxWaitMs: 0 })) as LeaseHandle;
      expect(isHandle(again)).toBe(true);
      expect(lease.events.filter((e) => e.type === "acquire")).toHaveLength(2);
    });

    it("lets a nested call under a holder borrow both slots at once instead of waiting on its own parent", async () => {
      const parent = (await take(opts())) as LeaseHandle;
      const child = (await take(opts({ inheritedHolderId: parent.id! }))) as LeaseHandle;
      expect(isHandle(child)).toBe(true);
      expect(child.id).toBe(parent.id);
      expect(names("simulator")).toEqual([`${parent.id}.json`]);
      child.release();
      expect(names("simulator")).toEqual([`${parent.id}.json`]);
      parent.release();
    });

    it("writes the simulator holder under a fresh id that records the heavy parent, and gives that id to the child", async () => {
      const parent = (await take(opts(), heavyOnly)) as LeaseHandle;
      const child = (await take(opts({ inheritedHolderId: parent.id! }))) as LeaseHandle;
      expect(isHandle(child)).toBe(true);
      expect(child.id).not.toBe(parent.id);
      expect(names("simulator")).toEqual([`${child.id}.json`]);
      expect(record("simulator", child.id!)).toMatchObject({ id: child.id, parent: parent.id });
      expect(names("holders")).toEqual([`${parent.id}.json`]);
      expect(child.childEnv()).toEqual({ CO_LEASE_HOLDER: child.id });
      child.release();
      expect(names("simulator")).toEqual([]);
      expect(names("holders")).toEqual([`${parent.id}.json`]);
      parent.release();
    });

    it("lets a grandchild under the simulator holder's own id borrow both slots, through the parent's heavy holder", async () => {
      const parent = (await take(opts(), heavyOnly)) as LeaseHandle;
      const child = (await take(opts({ inheritedHolderId: parent.id! }))) as LeaseHandle;
      const grandchild = (await take(opts({ inheritedHolderId: child.id! }))) as LeaseHandle;
      expect(isHandle(grandchild)).toBe(true);
      expect(grandchild.id).toBe(child.id);
      expect(names("simulator")).toEqual([`${child.id}.json`]);
      expect(names("holders")).toEqual([`${parent.id}.json`]);
      grandchild.release();
      expect(names("simulator")).toEqual([`${child.id}.json`]);
      child.release();
      parent.release();
    });

    it("makes a sibling that inherits only the parent's id wait for the slot", async () => {
      const parent = (await take(opts(), heavyOnly)) as LeaseHandle;
      const child = (await take(opts({ inheritedHolderId: parent.id! }))) as LeaseHandle;
      const sibling = await take(opts({ inheritedHolderId: parent.id! }));
      expect(sibling).toMatchObject({ refused: "max-wait", slot: "simulator", live: 1 });
      child.release();
      const after = await take(opts({ inheritedHolderId: parent.id! }));
      expect(isHandle(after)).toBe(true);
      (after as LeaseHandle).release();
      parent.release();
    });

    it("keeps the slot from an unrelated command until the holder's owner releases it, whatever a grandchild did", async () => {
      const parent = (await take(opts(), heavyOnly)) as LeaseHandle;
      const child = (await take(opts({ inheritedHolderId: parent.id! }))) as LeaseHandle;
      const grandchild = (await take(opts({ inheritedHolderId: child.id! }))) as LeaseHandle;
      grandchild.release();
      expect(await take(opts())).toMatchObject({ refused: "max-wait", slot: "simulator" });
      child.release();
      const unrelated = await take(opts());
      expect(isHandle(unrelated)).toBe(true);
      (unrelated as LeaseHandle).release();
      parent.release();
    });

    it("takes a fresh id and no parent when the inherited id is live in neither class", async () => {
      const h = (await take(opts({ inheritedHolderId: "gone-1" }))) as LeaseHandle;
      expect(h.id).not.toBe("gone-1");
      expect(record("simulator", h.id!)).not.toHaveProperty("parent");
      h.release();
    });
  });

  describe("a nested call under a heavy holder", () => {
    it("is not deadlocked by an unrelated simulator command that holds the slot while it waits for the parent's heavy slot", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      one.alive.add(4242);
      plantHolder(one, "parent", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
      const order: string[] = [];
      let childSleeps = -1;
      const q = acquireLease(one.opts(), { ...sim, label: "q" }, { maxWaitMs: 600_000 }).then((h) => (order.push("q"), h as LeaseHandle));
      while (!existsSync(join(one.dir, "simulator")) || readdirSync(join(one.dir, "simulator")).length === 0) await tick();
      const c = acquireLease(one.opts({ inheritedHolderId: "parent" }), { ...sim, label: "c" }, { maxWaitMs: 600_000 }).then((h) => {
        childSleeps = one.clock.sleeps.length;
        order.push("c");
        return h as LeaseHandle;
      });
      const child = await c;
      expect(isHandle(child)).toBe(true);
      // The child is let in within a few polls, not when the other command's wait runs out (200 polls).
      expect(childSleeps).toBeLessThan(20);
      expect(readdirSync(join(one.dir, "holders"))).toEqual(["parent.json"]);
      child.release();
      rmSync(join(one.dir, "holders", "parent.json"));
      const queued = await q;
      expect(isHandle(queued)).toBe(true);
      expect(order).toEqual(["c", "q"]);
      queued.release();
    });

    it("does not yield to a waiter that holds no heavy slot, so two unrelated simulator commands stay in line order", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      one.alive.add(4242);
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
      const order: string[] = [];
      const first = acquireLease(one.opts(), { ...sim, label: "first" }, { maxWaitMs: 600_000 }).then((h) => (order.push("first"), h as LeaseHandle));
      while (!existsSync(join(one.dir, "simulator")) || readdirSync(join(one.dir, "simulator")).length === 0) await tick();
      const second = acquireLease(one.opts(), { ...sim, label: "second" }, { maxWaitMs: 600_000 }).then((h) => (order.push("second"), h as LeaseHandle));
      for (let i = 0; i < 10; i++) await tick();
      expect(order).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator"))).toHaveLength(1);
      rmSync(join(one.dir, "holders", "busy.json"));
      (await first).release();
      (await second).release();
      expect(order).toEqual(["first", "second"]);
    });
  });

  describe("a yield", () => {
    const tick = (): Promise<void> => new Promise((r) => setImmediate(r));
    /** Options whose clock throws after `limit` reads, so a retry loop that never sleeps ends the test with an error instead of hanging it. */
    const guarded = (l: ScriptedLease, over: Partial<LeaseOptions> = {}, limit = 20_000): LeaseOptions => {
      let reads = 0;
      return l.opts({ now: () => (++reads > limit ? (() => { throw new Error("spinning: the clock was read too often"); })() : l.clock.now()), ...over });
    };
    const heavyFull = (l: ScriptedLease, ids: string[]): void => {
      for (const id of ids) {
        l.alive.add(4242);
        plantHolder(l, id, { pid: 4242, expiresAt: l.clock.ms + 600_000 });
      }
    };
    /** A planted ticket goes stale after 15 s of the fake clock; this plants it again on every sleep, as its waiter's own polls would. */
    const keepFresh = (l: ScriptedLease, id: string, seq: number, extra: Record<string, unknown>): void => {
      const before = l.clock.onSleep;
      l.clock.onSleep = () => {
        before();
        plantTicket(l, id, seq, extra, { sub: "simulator-waiting" });
      };
    };
    const simAcquires = (l: ScriptedLease): number => l.events.filter((e) => e.type === "acquire" && e.class === "simulator").length;

    it("is never taken by a command that only borrowed the simulator slot, which has nothing to give back", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 2, heavyWarning: 2 } });
      heavyFull(one, ["x", "y"]);
      plantHolder(one, "fresh", { pid: 4242, parent: "gone" }, { sub: "simulator" });
      plantTicket(one, "nested", 5, { holdsHeavy: true }, { sub: "simulator-waiting" });
      keepFresh(one, "nested", 5, { holdsHeavy: true });
      const r = await acquireLease(guarded(one, { inheritedHolderId: "fresh" }), sim, { maxWaitMs: 30_000 });
      expect(r).toMatchObject({ refused: "max-wait" });
      expect(r).not.toHaveProperty("slot");
      expect(one.events.filter((e) => e.type === "release")).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator"))).toEqual(["fresh.json"]);
    });

    it("ranks a ticket that holds heavy ahead of every ticket that does not, whatever their priorities", () => {
      plantTicket(lease, "high", 1, { label: "high", priority: "high" }, { sub: "simulator-waiting" });
      plantTicket(lease, "nested", 2, { label: "nested", holdsHeavy: true }, { sub: "simulator-waiting" });
      plantTicket(lease, "plain", 3, { label: "plain" }, { sub: "simulator-waiting" });
      expect(leaseStatus(opts()).simulator?.waiting?.map((t) => t.label)).toEqual(["nested", "high", "plain"]);
    });

    it("lets the nested waiter in after a high-priority holder yields to it, with at most two simulator acquires", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      heavyFull(one, ["parent"]);
      const q = acquireLease(guarded(one), { ...sim, label: "q", priority: "high" }, { maxWaitMs: 600_000 }).catch((e: Error) => e);
      while (!existsSync(join(one.dir, "simulator")) || readdirSync(join(one.dir, "simulator")).length === 0) await tick();
      let acquiresWhenAdmitted = -1;
      const c = acquireLease(guarded(one, { inheritedHolderId: "parent" }), { ...sim, label: "c" }, { maxWaitMs: 600_000 }).then((h) => {
        acquiresWhenAdmitted = simAcquires(one);
        return h as LeaseHandle;
      });
      const child = await c;
      expect(isHandle(child)).toBe(true);
      expect(acquiresWhenAdmitted).toBeLessThanOrEqual(2);
      child.release();
      rmSync(join(one.dir, "holders", "parent.json"));
      const queued = await q;
      expect(isHandle(queued as LeaseHandle)).toBe(true);
      (queued as LeaseHandle).release();
    });

    it("sleeps before the command queues again", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      heavyFull(one, ["parent"]);
      // A waiter that holds heavy but is not ready, so it is no one's `ahead` and the yielder is admitted again at once.
      plantTicket(one, "nested", 5, { holdsHeavy: true, ready: false }, { sub: "simulator-waiting" });
      keepFresh(one, "nested", 5, { holdsHeavy: true, ready: false });
      const stamps: number[] = [];
      const r = await acquireLease(guarded(one, { onEvent: (e) => { if (e.type === "acquire" && e.class === "simulator") stamps.push(one.clock.sleeps.length); } }), sim, { maxWaitMs: 30_000 });
      expect(r).toMatchObject({ refused: "max-wait" });
      expect(stamps.length).toBeGreaterThan(1);
      for (let i = 1; i < stamps.length; i++) expect(stamps[i]!).toBeGreaterThan(stamps[i - 1]!);
    });

    it("ends with the wait's own refusal once maxWaitMs has passed, naming the simulator slot", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      heavyFull(one, ["parent"]);
      plantTicket(one, "nested", 5, { holdsHeavy: true, ready: false }, { sub: "simulator-waiting" });
      keepFresh(one, "nested", 5, { holdsHeavy: true, ready: false });
      const start = one.clock.ms;
      const r = await acquireLease(guarded(one), sim, { maxWaitMs: 20_000 });
      expect(r).toMatchObject({ refused: "max-wait", slot: "simulator" });
      expect((r as LeaseRefusal).waitedMs).toBeGreaterThanOrEqual(20_000);
      expect(one.clock.ms - start).toBeLessThan(20_000 + 4_000);
      expect(simAcquires(one)).toBeLessThanOrEqual(10);
      expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator-waiting"))).toEqual(["nested.json"]);
    });

    it("gives the refusal after a yield the depth its last simulator poll saw when it joined that line (issue #377)", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      heavyFull(one, ["parent"]);
      plantTicket(one, "nested", 5, { holdsHeavy: true, ready: false }, { sub: "simulator-waiting" });
      keepFresh(one, "nested", 5, { holdsHeavy: true, ready: false });
      const r = await acquireLease(guarded(one), sim, { maxWaitMs: 20_000 });
      expect(r).toMatchObject({ refused: "max-wait", slot: "simulator" });
      const timeouts = one.events.filter((e) => e.type === "timeout");
      expect(timeouts).toHaveLength(1);
      expect(timeouts[0]).toMatchObject({ class: "simulator", joined: { waiting: 1, ahead: 0, live: 0 } });
    });

    it("is still taken when the parent's heavy holder vanished while the nested command waited for the simulator slot", { timeout: 10_000 }, async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      heavyFull(one, ["parent", "other"]);
      plantHolder(one, "w", { pid: 4242, expiresAt: one.clock.ms + 600_000 }, { sub: "simulator" });
      // Not ready, so it is no one's `ahead`: the command that yields is admitted again, and is seen to have yielded.
      plantTicket(one, "later", 99, { holdsHeavy: true, ready: false }, { sub: "simulator-waiting" });
      let during: string[] | undefined;
      one.clock.onSleep = () => {
        const n = one.clock.sleeps.length;
        if (n === 1) rmSync(join(one.dir, "holders", "parent.json"));
        if (n === 2) rmSync(join(one.dir, "simulator", "w.json"));
        if (n === 8) during = readdirSync(join(one.dir, "simulator"));
      };
      keepFresh(one, "later", 99, { holdsHeavy: true, ready: false });
      const r = await acquireLease(guarded(one, { inheritedHolderId: "parent" }), sim, { maxWaitMs: 60_000 });
      // Holding the simulator slot, waiting for a real heavy slot with a nested waiter behind it, it gave the slot up.
      expect(during).toEqual([]);
      expect(r).toMatchObject({ refused: "max-wait" });
    });
  });

  describe("an unusable simulator directory", () => {
    it("still takes the heavy slot, running with the simulator slot unleased", async () => {
      mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(lease.dir, "simulator"), "");
      const h = (await take(opts())) as LeaseHandle;
      expect(h.leased).toBe(true);
      expect(h.id).not.toBeNull();
      expect(names("holders")).toEqual([`${h.id}.json`]);
      expect(lease.warnings.some((w) => w.includes("running unleased"))).toBe(true);
      h.release();
      expect(names("holders")).toEqual([]);
    });
  });

  describe("an aborted wait", () => {
    it("gives the simulator slot back at once when the signal fires while it waits for a heavy slot", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      one.alive.add(4242);
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      const ac = new AbortController();
      let during: string[] = [];
      one.clock.onSleep = () => {
        if (one.clock.sleeps.length === 1) {
          during = readdirSync(join(one.dir, "simulator"));
          ac.abort();
          expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
        }
      };
      const r = await acquireLease(one.opts(), sim, { maxWaitMs: 600_000, signal: ac.signal });
      expect(during).toHaveLength(1);
      expect(isHandle(r)).toBe(false);
      expect(one.clock.sleeps.length).toBeLessThan(5);
      expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
      expect(readdirSync(join(one.dir, "simulator-waiting"))).toEqual([]);
      expect(readdirSync(join(one.dir, "waiting"))).toEqual([]);
    });
  });

  describe("a detached holder's expiry", () => {
    it("covers the wait for the heavy slot, then counts from the admission", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      one.alive.add(7001);
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      one.alive.add(4242);
      const start = one.clock.ms;
      const detached = { id: "hook-t2", sessionPid: 7001, get expiresAt() { return one.clock.ms + 120_000 + 60_000; } };
      let during: number | undefined;
      one.clock.onSleep = () => {
        if (one.clock.sleeps.length === 1) during = (JSON.parse(readFileSync(join(one.dir, "simulator", "hook-t2.json"), "utf8")) as { expiresAt: number }).expiresAt;
        if (one.clock.sleeps.length === 3) rmSync(join(one.dir, "holders", "busy.json"));
      };
      const h = (await acquireLease(one.opts(), { ...sim, detached }, { maxWaitMs: 450_000 })) as LeaseHandle;
      expect(isHandle(h)).toBe(true);
      expect(during).toBe(start + 450_000 + 60_000);
      const admitted = one.clock.ms;
      expect(JSON.parse(readFileSync(join(one.dir, "simulator", "hook-t2.json"), "utf8"))).toMatchObject({ expiresAt: admitted + 180_000 });
      expect(JSON.parse(readFileSync(join(one.dir, "holders", "hook-t2.json"), "utf8"))).toMatchObject({ expiresAt: admitted + 180_000 });
    });
  });

  describe("releasing by id", () => {
    it("removes the detached holder from both classes, one release event each", async () => {
      lease.alive.add(7001);
      const detached = { id: "hook-t3", sessionPid: 7001, expiresAt: lease.clock.ms + 180_000 };
      await acquireLease(opts(), { ...sim, detached }, { maxWaitMs: 0 });
      lease.events.length = 0;
      expect(releaseHolder(opts(), "hook-t3")).toBe(true);
      expect(names("holders")).toEqual([]);
      expect(names("simulator")).toEqual([]);
      expect(lease.events.map((e) => `${e.type}:${e.class}`).sort()).toEqual(["release:heavy", "release:simulator"]);
      expect(releaseHolder(opts(), "hook-t3")).toBe(false);
    });

    it("still releases a heavy-only detached holder with one event, and finds no simulator directory", async () => {
      lease.alive.add(7001);
      await acquireLease(opts(), { ...heavyOnly, detached: { id: "hook-t4", sessionPid: 7001, expiresAt: lease.clock.ms + 180_000 } }, { maxWaitMs: 0 });
      lease.events.length = 0;
      expect(releaseHolder(opts(), "hook-t4")).toBe(true);
      expect(lease.events.map((e) => e.class)).toEqual(["heavy"]);
    });

    it("reaps a simulator holder whose session died, as it does a heavy one", async () => {
      lease.alive.add(7001);
      const detached = { id: "hook-t5", sessionPid: 7001, expiresAt: lease.clock.ms + 180_000 };
      await acquireLease(opts(), { ...sim, detached }, { maxWaitMs: 0 });
      lease.alive.delete(7001);
      const r = await take(opts());
      expect(isHandle(r)).toBe(true);
      expect(lease.events).toContainEqual({ type: "reap", id: "hook-t5", reason: "dead-session", class: "simulator" });
      (r as LeaseHandle).release();
    });
  });

  describe("events", () => {
    it("tags a refusal with the simulator class", async () => {
      const first = (await take(opts())) as LeaseHandle;
      await take(opts());
      expect(lease.events).toContainEqual(expect.objectContaining({ type: "timeout", refused: "max-wait", waitedMs: 0, class: "simulator" }));
      first.release();
    });
  });

  describe("messages", () => {
    it("names the simulator slot and its holder's label in the no-slot line, keeping the prefix ship-dag matches", () => {
      const refusal: LeaseRefusal = { refused: "max-wait", waitedMs: 450_400, level: "normal", live: 1, slot: "simulator" };
      const holder = { id: "11-aa", pid: 11, command: "s1: ios unit tests", cwd: "/", startedAt: 0, level: "normal" as const, ageSec: 5 };
      const status = { level: "normal" as const, capacity: 4, step: 4, signals: null, live: [], simulator: { capacity: 1, live: [holder] } };
      const line = formatNoSlot(refusal, status);
      expect(line).toBe("lease: no slot after 450s (the simulator slot, pressure=normal, capacity 1, 1 live: 11 s1: ios unit tests); rerun the command — this is not a test failure");
      expect(line.startsWith("lease: no slot after")).toBe(true);
    });

    it("keeps the heavy no-slot line as it was when the refusal names no slot", () => {
      const refusal: LeaseRefusal = { refused: "max-wait", waitedMs: 450_400, level: "normal", live: 0 };
      const status = { level: "normal" as const, capacity: 4, step: 4, signals: null, live: [], simulator: { capacity: 1, live: [] } };
      expect(formatNoSlot(refusal, status)).toBe("lease: no slot after 450s (pressure=normal, capacity 4, 0 live: none); rerun the command — this is not a test failure");
    });

    it("leaves the admitted line alone without a simulator slot", () => {
      expect(formatAdmitted({ waitedMs: 2_400, level: "warning", live: 1, capacity: 1 })).toBe("lease: admitted after 2s (pressure=warning, 1/1 live)");
    });
  });
});
