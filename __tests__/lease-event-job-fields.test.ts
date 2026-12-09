import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acquireLease, acquireSessionLease, leaseStatus, releaseHolder, tryAcquireLease, type HolderMeta, type LeaseEvent, type LeaseHandle, type LeaseOptions } from "../src/lease.js";
import { failFsCall, plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const base: HolderMeta = { command: "npm test", cwd: "/work" };
const one = { policy: { heavyCeiling: 1, heavyWarning: 1 } };
const long = "x".repeat(300);

describe("job fields on lease events and holder records", () => {
  let tmp: string;
  let lease: ScriptedLease;
  let restore: () => void;
  const opts = (over: Partial<LeaseOptions> = {}): LeaseOptions => lease.opts(over);
  const eventsOf = (type: LeaseEvent["type"], cls: string = "heavy"): LeaseEvent[] => lease.events.filter((e) => e.type === type && e.class === cls);
  const record = (sub: string, id: string): Record<string, unknown> => JSON.parse(readFileSync(join(lease.dir, sub, `${id}.json`), "utf8")) as Record<string, unknown>;
  const detached = (over: Partial<HolderMeta> = {}): HolderMeta => ({ ...base, detached: { id: "hook-1", sessionPid: process.pid, expiresAt: lease.clock.ms + 180_000 }, ...over });

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-job-fields-"));
    lease = scriptedLease(join(tmp, "lease"), one);
    restore = () => {};
  });
  afterEach(() => {
    restore();
    rmSync(tmp, { recursive: true, force: true });
  });

  type Row = {
    name: string;
    /** Drives the lease; the row's events are then read from `lease.events`. */
    drive: () => Promise<void>;
    type: LeaseEvent["type"];
    cls?: string;
    /** What the one event of `type` in `cls` must contain. */
    fields: { priority?: string; label?: string };
    /** Whether the event must have no `priority` key and no `label` key at all. */
    bare?: true;
  };

  const rows = (): Row[] => [
    { name: "acquire, labelled, heavy", drive: async () => void (await acquireLease(opts(), { ...base, jobLabel: "api: gate" })), type: "acquire", fields: { priority: "normal", label: "api: gate" } },
    { name: "acquire, display label only", drive: async () => void (await acquireLease(opts(), { ...base, label: "unlabelled" })), type: "acquire", fields: { priority: "normal" } },
    { name: "acquire, high", drive: async () => void (await acquireLease(opts(), { ...base, jobLabel: "1234: build", priority: "high" })), type: "acquire", fields: { priority: "high", label: "1234: build" } },
    { name: "acquire, no label (tryAcquireLease)", drive: async () => void tryAcquireLease(opts(), base), type: "acquire", fields: { priority: "normal" } },
    { name: "acquire, long label", drive: async () => void (await acquireLease(opts(), { ...base, jobLabel: long })), type: "acquire", fields: { priority: "normal", label: long.slice(0, 200) } },
    { name: "acquire, simulator class", drive: async () => void (await acquireLease(opts(), { ...base, simulator: true, jobLabel: "app: ui" })), type: "acquire", cls: "simulator", fields: { priority: "normal", label: "app: ui" } },
    { name: "acquire, simulator command's heavy slot", drive: async () => void (await acquireLease(opts(), { ...base, simulator: true, jobLabel: "app: ui" })), type: "acquire", fields: { priority: "normal", label: "app: ui" } },
    { name: "acquire, sessions class", drive: async () => void (await acquireSessionLease(opts(), { ...base, label: "engine: run" })), type: "acquire", cls: "sessions", fields: {}, bare: true },
    {
      name: "release, own holder",
      drive: async () => {
        const h = (await acquireLease(opts(), { ...base, jobLabel: "api: gate", priority: "high" })) as LeaseHandle;
        h.release({ exitCode: 0 });
      },
      type: "release",
      fields: { priority: "high", label: "api: gate" },
    },
    {
      name: "release, detached holder",
      drive: async () => {
        tryAcquireLease(opts(), detached({ jobLabel: "api: gate" }));
        expect(releaseHolder(opts(), "hook-1")).toBe(true);
      },
      type: "release",
      fields: { priority: "normal", label: "api: gate" },
    },
    {
      name: "release, detached holder with no label",
      drive: async () => {
        tryAcquireLease(opts(), detached());
        expect(releaseHolder(opts(), "hook-1")).toBe(true);
      },
      type: "release",
      fields: { priority: "normal" },
    },
    {
      name: "release, older-build record (releaseHolder)",
      drive: async () => {
        plantHolder(lease, "old-1", { expiresAt: lease.clock.ms + 60_000 });
        expect(releaseHolder(opts(), "old-1")).toBe(true);
      },
      type: "release",
      fields: {},
      bare: true,
    },
    {
      name: "release, simulator holder",
      drive: async () => {
        const h = (await acquireLease(opts(), { ...base, simulator: true, jobLabel: "app: ui" })) as LeaseHandle;
        h.release();
      },
      type: "release",
      cls: "simulator",
      fields: { priority: "normal", label: "app: ui" },
    },
    {
      name: "timeout max-wait",
      drive: async () => {
        tryAcquireLease(opts(), base);
        await acquireLease(opts(), { ...base, jobLabel: "docs: build" }, { maxWaitMs: 1_000 });
      },
      type: "timeout",
      fields: { priority: "normal", label: "docs: build" },
    },
    {
      name: "timeout stopped",
      drive: async () => {
        const ac = new AbortController();
        ac.abort();
        await acquireLease(opts(), { ...base, jobLabel: "docs: build", priority: "high" }, { signal: ac.signal });
      },
      type: "timeout",
      fields: { priority: "high", label: "docs: build" },
    },
    {
      name: "timeout disk-full (acquireLease)",
      drive: async () => {
        restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
        await acquireLease(opts(), { ...base, jobLabel: "api: build" });
      },
      type: "timeout",
      fields: { priority: "normal", label: "api: build" },
    },
    {
      name: "timeout disk-full (tryAcquireLease)",
      drive: async () => {
        restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
        tryAcquireLease(opts(), { ...base, jobLabel: "api: build" });
      },
      type: "timeout",
      fields: { priority: "normal", label: "api: build" },
    },
    {
      name: "timeout, simulator max-wait",
      drive: async () => {
        (await acquireLease(opts(), { ...base, simulator: true })) as LeaseHandle;
        await acquireLease(opts(), { ...base, simulator: true, jobLabel: "app: ui" }, { maxWaitMs: 0 });
      },
      type: "timeout",
      cls: "simulator",
      fields: { priority: "normal", label: "app: ui" },
    },
    {
      name: "timeout, sessions disk-full",
      drive: async () => {
        restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
        await acquireSessionLease(opts(), { ...base, label: "engine: run" });
      },
      type: "timeout",
      cls: "sessions",
      fields: {},
      bare: true,
    },
  ];

  it.each(rows().map((r) => [r.name] as const))("%s", async (name) => {
    const row = rows().find((r) => r.name === name)!;
    await row.drive();
    const [event, ...more] = eventsOf(row.type, row.cls);
    expect(more).toEqual([]);
    expect(event).toMatchObject(row.fields);
    if (row.bare) expect(event).not.toHaveProperty("priority");
    if (row.fields.label === undefined) expect(event).not.toHaveProperty("label");
  });

  describe("the holder record", () => {
    it.each<[string, HolderMeta, unknown]>([
      ["a labelled holder", { ...base, jobLabel: "api: gate" }, "api: gate"],
      ["an unlabelled holder", base, null],
      ["a holder given only a display label", { ...base, label: "unlabelled" }, null],
    ])("%s records label %j", async (_name, meta, label) => {
      const h = (await acquireLease(opts(), meta)) as LeaseHandle;
      expect(record("holders", h.id!).label).toEqual(label);
      expect(record("holders", h.id!)).toHaveProperty("label", label);
      h.release();
    });

    it("cuts the record's label and the holder's command with one rule", async () => {
      const h = (await acquireLease(opts(), { ...base, label: long, jobLabel: long })) as LeaseHandle;
      const rec = record("holders", h.id!);
      expect(rec.label).toBe(long.slice(0, 200));
      expect(rec.command).toBe(rec.label);
      h.release();
    });

    it("writes a simulator holder's label on its simulator record, and none on a sessions holder", async () => {
      const sim = (await acquireLease(opts(), { ...base, simulator: true, jobLabel: "app: ui" })) as LeaseHandle;
      expect(record("simulator", sim.id!)).toHaveProperty("label", "app: ui");
      sim.release();
      const session = (await acquireSessionLease(opts(), { ...base, label: "engine: run" })) as LeaseHandle;
      expect(record("sessions", session.id!)).not.toHaveProperty("label");
      session.release();
    });

    it.each<[string, Record<string, unknown>, unknown]>([
      ["a string", { label: "api: gate" }, "api: gate"],
      ["null", { label: null }, null],
      ["a number", { label: 5 }, undefined],
      ["an object", { label: { a: 1 } }, undefined],
      ["no key", {}, undefined],
    ])("reads a planted record's label as %s through status", (_name, rec, expected) => {
      tryAcquireLease(opts({ policy: { heavyCeiling: 99, heavyWarning: 99 } }), base)!.release();
      plantHolder(lease, "other", rec);
      lease.alive.add(4242);
      const live = leaseStatus(opts({ policy: { heavyCeiling: 99, heavyWarning: 99 } })).live.find((h) => h.id === "other")!;
      if (expected === undefined) expect(live).not.toHaveProperty("label");
      else expect(live.label).toEqual(expected);
    });
  });

  it("never records command text that was not given as a label", async () => {
    const h = (await acquireLease(opts(), { command: "FOO=secret make", cwd: "/work" })) as LeaseHandle;
    expect(readFileSync(join(lease.dir, "holders", `${h.id}.json`), "utf8")).not.toContain("secret");
    h.release({ exitCode: 0 });
    const acquire = eventsOf("acquire")[0]!;
    expect(acquire).not.toHaveProperty("label");
    expect(JSON.stringify(lease.events)).not.toContain("secret");
  });

  it("emits nothing for a borrowed admission", async () => {
    const a = tryAcquireLease(opts(), base)!;
    lease.events.length = 0;
    const nested = (await acquireLease(opts({ inheritedHolderId: a.id! }), { ...base, jobLabel: "api: gate" })) as LeaseHandle;
    expect(nested.leased).toBe(true);
    nested.release();
    expect(lease.events).toEqual([]);
    a.release();
  });

  it("writes no heavy event when a simulator command yields, only the simulator's own timeout at the end of its budget", { timeout: 10_000 }, async () => {
    lease.alive.add(4242);
    plantHolder(lease, "parent", { pid: 4242, expiresAt: lease.clock.ms + 600_000 });
    // A waiter that holds heavy but is not ready: the simulator holder yields to it, and is admitted again at once.
    const keepFresh = (): void => plantTicket(lease, "nested", 5, { holdsHeavy: true, ready: false }, { sub: "simulator-waiting" });
    keepFresh();
    lease.clock.onSleep = keepFresh;
    let reads = 0;
    const guarded = opts({ now: () => (++reads > 20_000 ? (() => { throw new Error("spinning: the clock was read too often"); })() : lease.clock.now()) });
    const r = await acquireLease(guarded, { ...base, simulator: true, jobLabel: "app: ui" }, { maxWaitMs: 20_000 });
    expect(r).toMatchObject({ refused: "max-wait", slot: "simulator" });
    expect(lease.events.filter((e) => e.type === "timeout")).toEqual([expect.objectContaining({ class: "simulator", refused: "max-wait", priority: "normal", label: "app: ui" })]);
    expect(lease.events.filter((e) => e.class === "heavy" && ["acquire", "release", "timeout", "fail-open"].includes(e.type))).toEqual([]);
    expect(lease.events.filter((e) => e.type === "fail-open")).toEqual([]);
  });
});
