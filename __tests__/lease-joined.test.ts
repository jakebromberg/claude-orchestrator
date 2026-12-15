import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLease, acquireSessionLease, tryAcquireLease, type HolderMeta, type LeaseEvent, type LeaseOptions } from "../src/lease.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { failFsCall, plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const GB = 2 ** 30;
const base: HolderMeta = { command: "npm test", cwd: "/work" };
const high: HolderMeta = { ...base, priority: "high" };
type Wire = Record<string, unknown>;

/** Count mode (no `memsize`): every weight is 1 and the budget is the capacity. */
const counted = scriptedHeadroomSampler({ level: "normal", step: 4, signals: null });
/** 16 GB with the default 25% reserve and 62.5% free: a 6 GB budget (see lease-blocked-reasons.test.ts). */
const weighed = scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", memsizeBytes: 16 * GB, freePct: 62.5 } });

describe("the queue depth a waiter saw when it joined the line", () => {
  let tmp: string;
  let lease: ScriptedLease;
  let restore: () => void;
  const at = (over: Partial<LeaseOptions> = {}): LeaseOptions => lease.opts({ headroom: counted, ...over });
  const wide = { policy: { heavyCeiling: 4, heavyWarning: 1 } };
  const eventsOf = (type: LeaseEvent["type"], cls = "heavy"): Wire[] => (lease.events as unknown as Wire[]).filter((e) => e.type === type && e.class === cls);

  /** A holder written by another process, in the holder directory `sub`. */
  const holder = (sub: string, extra: Record<string, unknown> = {}): void => plantHolder(lease, "4242-live", extra, { sub });
  /** A ticket in the waiting directory `sub`, ready and able to take a slot unless `extra` says otherwise. */
  const ticket = (sub: string, id: string, seq: number, extra: Record<string, unknown> = {}, age: { ageMs?: number } = {}): void => plantTicket(lease, id, seq, { capacity: 4, ready: true, ...extra }, { sub, ...age });
  /** Removes the live holder and every planted ticket (their ids start with `t`) at the first sleep, as if the line had cleared. */
  const clearLineOnSleep = (holders: string, waiting: string): void => {
    lease.clock.onSleep = () => {
      rmSync(join(lease.dir, holders, "4242-live.json"), { force: true });
      for (const f of readdirSync(join(lease.dir, waiting))) if (f.startsWith("t")) rmSync(join(lease.dir, waiting, f), { force: true });
    };
  };

  /**
   * Around a high-priority heavy waiter: a live holder; one ticket ahead (high, older); one behind (normal, so it counts as waiting and not as ahead); one ahead in
   * seq whose owner is not ready (waiting, not ahead); and a stale one (neither). A ceiling of 1 makes the waiter wait.
   */
  const crowd = (): void => {
    holder("holders");
    ticket("waiting", "t1", 1, { priority: "high" });
    ticket("waiting", "t2", 2);
    ticket("waiting", "t3", 3, { priority: "high", ready: false });
    ticket("waiting", "t4", 4, {}, { ageMs: 60_000 });
  };
  const crowdJoined = { waiting: 3, ahead: 1, live: 1 };
  /** The same shape in weight mode, with the bytes of the live holder and of the one ticket ahead. */
  const weighedCrowd = (): void => {
    holder("holders", { weight: 5 * GB });
    ticket("waiting", "t1", 1, { priority: "high", weight: 4 * GB });
    ticket("waiting", "t2", 2, { weight: 1 * GB });
    ticket("waiting", "t3", 3, { priority: "high", ready: false, weight: 2 * GB });
    ticket("waiting", "t4", 4, { weight: 1 * GB }, { ageMs: 60_000 });
  };
  /** A simulator command that waits for the simulator slot behind a live holder and one ticket ahead, then takes both slots when the line clears. */
  const simulatorWait = async (): Promise<void> => {
    holder("simulator");
    ticket("simulator-waiting", "t1", 1);
    ticket("simulator-waiting", "t2", 2, { ready: false });
    ticket("simulator-waiting", "t3", 3, {}, { ageMs: 60_000 });
    clearLineOnSleep("simulator", "simulator-waiting");
    await acquireLease(at(wide), { ...base, simulator: true });
  };
  const busyMutex = (): void => {
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(lease.dir, ".mutex"), "");
    utimesSync(join(lease.dir, ".mutex"), lease.clock.ms / 1000, lease.clock.ms / 1000);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-joined-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 1, heavyWarning: 1 }, alive: [process.pid, 4242] });
    restore = () => {};
  });
  afterEach(() => {
    restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  type Row = {
    name: string;
    drive: () => Promise<unknown> | unknown;
    type: "acquire" | "timeout";
    cls?: string;
    /** What the one event's `joined` must equal exactly, or `undefined` for no `joined` key at all: an unknown depth, never 0. */
    joined: Wire | undefined;
    /** What else the event must contain. */
    fields?: Wire;
  };

  const rows = (): Row[] => [
    {
      name: "acquire after a wait: the counts of its first poll, not of the poll that admitted it",
      drive: async () => {
        crowd();
        clearLineOnSleep("holders", "waiting");
        await acquireLease(at(), high);
      },
      type: "acquire",
      joined: crowdJoined,
    },
    {
      name: "acquire at its first poll: the counts that poll saw",
      drive: async () => {
        crowd();
        await acquireLease(at(wide), high, { maxWaitMs: 0 });
      },
      type: "acquire",
      joined: crowdJoined,
    },
    {
      name: "acquire at its first poll with nothing in line: zeros, which a reader tells from unknown",
      drive: async () => void (await acquireLease(at(), base)),
      type: "acquire",
      joined: { waiting: 0, ahead: 0, live: 0 },
    },
    {
      name: "acquire at the first poll past a busy mutex",
      drive: async () => {
        ticket("waiting", "t1", 1);
        busyMutex();
        lease.clock.onSleep = () => {
          rmSync(join(lease.dir, ".mutex"), { force: true });
          ticket("waiting", "t2", 2);
        };
        await acquireLease(at(wide), high);
      },
      type: "acquire",
      joined: { waiting: 2, ahead: 0, live: 0 },
    },
    {
      name: "acquire in weight mode adds the bytes of the live holders and of the tickets ahead",
      drive: async () => {
        holder("holders", { weight: GB });
        ticket("waiting", "t1", 1, { priority: "high", weight: 2 * GB });
        ticket("waiting", "t2", 2, { weight: 1 * GB });
        await acquireLease(at({ headroom: weighed, ...wide }), { ...high, weight: GB }, { maxWaitMs: 0 });
      },
      type: "acquire",
      joined: { waiting: 2, ahead: 1, live: 1, aheadWeight: 2 * GB, liveWeight: GB },
    },
    {
      name: "acquire of a session",
      drive: async () => {
        holder("sessions");
        ticket("sessions-waiting", "t1", 1);
        ticket("sessions-waiting", "t2", 2, { ready: false });
        ticket("sessions-waiting", "t3", 3, {}, { ageMs: 60_000 });
        clearLineOnSleep("sessions", "sessions-waiting");
        await acquireSessionLease(at({ sessionSlots: 1 }), { command: "claude -p", cwd: "/work" });
      },
      type: "acquire",
      cls: "sessions",
      joined: { waiting: 2, ahead: 1, live: 1 },
    },
    {
      name: "acquire of a simulator command's simulator slot",
      drive: simulatorWait,
      type: "acquire",
      cls: "simulator",
      joined: { waiting: 2, ahead: 1, live: 1 },
    },
    {
      name: "acquire of a simulator command's heavy slot is its own first poll in that line",
      drive: simulatorWait,
      type: "acquire",
      joined: { waiting: 0, ahead: 0, live: 0 },
    },
    {
      name: "acquire by tryAcquireLease has none: it joins no line",
      drive: () => {
        holder("holders");
        expect(tryAcquireLease(at(wide), base)).not.toBeNull();
      },
      type: "acquire",
      joined: undefined,
    },
    {
      name: "timeout max-wait",
      drive: async () => {
        crowd();
        await acquireLease(at(), high, { maxWaitMs: 0 });
      },
      type: "timeout",
      joined: crowdJoined,
      fields: { refused: "max-wait" },
    },
    {
      name: "timeout max-wait after several polls still reports the first",
      drive: async () => {
        crowd();
        lease.clock.onSleep = () => ticket("waiting", `t${lease.clock.sleeps.length + 10}`, 10 + lease.clock.sleeps.length);
        await acquireLease(at(), high, { maxWaitMs: 8_000 });
      },
      type: "timeout",
      joined: crowdJoined,
      fields: { refused: "max-wait" },
    },
    {
      name: "timeout max-wait in weight mode",
      drive: async () => {
        weighedCrowd();
        await acquireLease(at({ headroom: weighed }), { ...high, weight: 3 * GB }, { maxWaitMs: 0 });
      },
      type: "timeout",
      joined: { waiting: 3, ahead: 1, live: 1, aheadWeight: 4 * GB, liveWeight: 5 * GB },
      fields: { refused: "max-wait" },
    },
    {
      name: "timeout stopped by stopWhen",
      drive: async () => {
        crowd();
        await acquireLease(at(), high, { stopWhen: () => true });
      },
      type: "timeout",
      joined: crowdJoined,
      fields: { refused: "stopped" },
    },
    {
      name: "timeout stopped by a signal that fired after a poll",
      drive: async () => {
        crowd();
        const ac = new AbortController();
        await acquireLease(at(), high, { signal: ac.signal, onWait: () => ac.abort() });
      },
      type: "timeout",
      joined: crowdJoined,
      fields: { refused: "stopped" },
    },
    {
      name: "timeout stopped before any poll has none: the depth is unknown, not 0",
      drive: async () => {
        crowd();
        const ac = new AbortController();
        ac.abort();
        await acquireLease(at(), high, { signal: ac.signal });
      },
      type: "timeout",
      joined: undefined,
      fields: { refused: "stopped" },
    },
    {
      name: "timeout disk-full after the mutex, on writing the ticket",
      drive: async () => {
        crowd();
        restore = failFsCall("renameSync", (p) => p.includes("/waiting/"), "ENOSPC");
        await acquireLease(at(), high);
      },
      type: "timeout",
      joined: crowdJoined,
      fields: { refused: "disk-full" },
    },
    {
      name: "timeout disk-full before the mutex has none",
      drive: async () => {
        crowd();
        restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
        await acquireLease(at(), high);
      },
      type: "timeout",
      joined: undefined,
      fields: { refused: "disk-full" },
    },
    {
      name: "timeout disk-full of tryAcquireLease has none",
      drive: () => {
        restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
        tryAcquireLease(at(), base);
      },
      type: "timeout",
      joined: undefined,
      fields: { refused: "disk-full" },
    },
    {
      name: "timeout max-wait of a session",
      drive: async () => {
        holder("sessions");
        ticket("sessions-waiting", "t1", 1);
        ticket("sessions-waiting", "t2", 2, { ready: false });
        await acquireSessionLease(at({ sessionSlots: 1 }), { command: "claude -p", cwd: "/work" }, { maxWaitMs: 0 });
      },
      type: "timeout",
      cls: "sessions",
      joined: { waiting: 2, ahead: 1, live: 1 },
      fields: { refused: "max-wait" },
    },
    {
      name: "timeout max-wait of the simulator slot",
      drive: async () => {
        holder("simulator");
        ticket("simulator-waiting", "t1", 1);
        ticket("simulator-waiting", "t2", 2, { ready: false });
        await acquireLease(at(wide), { ...base, simulator: true }, { maxWaitMs: 0 });
      },
      type: "timeout",
      cls: "simulator",
      joined: { waiting: 2, ahead: 1, live: 1 },
      fields: { refused: "max-wait" },
    },
  ];

  it.each(rows().map((r) => [r.name] as const))("%s", async (name) => {
    const row = rows().find((r) => r.name === name)!;
    await row.drive();
    const [event, ...more] = eventsOf(row.type, row.cls);
    expect(more).toEqual([]);
    expect(event).toMatchObject(row.fields ?? {});
    if (row.joined === undefined) expect(event).not.toHaveProperty("joined");
    else expect(event.joined).toEqual(row.joined);
  });
});
