import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HALT_FILE, readHalt, removeHalt, writeHalt } from "../src/halt.js";
import { backfillable, BLOCKED_REASONS } from "../src/lease-blocked.js";
import { formatNoSlot } from "../src/lease-messages.js";
import { computeQueueStats, REASON_NAMES, type StatEvent } from "../src/lease-stats.js";
import { acquireLease, acquireSessionLease, haltQueue, leaseStatus, resumeOldest, resumeQueue, suspendNewest, tryAcquireLease, type HolderMeta, type LeaseOptions } from "../src/lease.js";
import { writeSuspension } from "../src/suspensions.js";
import { scriptedHeadroomSampler, scriptedPressureSampler } from "../src/testing.js";
import { plantHolder, scriptedLease, unwritableLeaseDir, type ScriptedLease } from "./helpers/lease.js";

/** The owner's halt switch (#389). */
let tmp: string;
let dir: string;
let lease: ScriptedLease;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "lease-halt-"));
  dir = join(tmp, "lease");
  lease = scriptedLease(dir, { policy: { heavyCeiling: 2, heavyWarning: 2 } });
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const opts = (over: Partial<LeaseOptions> = {}): LeaseOptions => lease.opts(over);
const halt = (reason = "video call"): Promise<unknown> => haltQueue(opts(), reason);
const files = (sub: string): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)) : []);
const meta = (over: Partial<HolderMeta> = {}): HolderMeta => ({ command: "npm test", cwd: "/", ...over });
const detached = (id: string) => ({ id, sessionPid: process.pid, expiresAt: lease.clock.ms + 600_000 });

describe("the record", () => {
  it("is absent with no halt, and with no lease directory", () => {
    expect(readHalt(dir)).toBeUndefined();
    expect(removeHalt(dir)).toBeUndefined();
    expect(existsSync(dir)).toBe(false);
  });

  it("holds the reason and the time, in the lease directory", async () => {
    await halt();
    expect(readHalt(dir)).toEqual({ reason: "video call", at: new Date(lease.clock.ms).toISOString() });
    expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf-8"))).toEqual(readHalt(dir));
  });

  it("keeps the original record on a second halt", async () => {
    const first = writeHalt(dir, "one", lease.clock.ms);
    const second = writeHalt(dir, "two", lease.clock.ms + 60_000);
    expect(first.already).toBe(false);
    expect(second).toEqual({ already: true, halt: first.halt });
    expect(readHalt(dir)).toEqual(first.halt);
    expect(files(".")).toEqual(expect.not.arrayContaining([expect.stringMatching(/\.tmp$/)]));
  });

  it.each<[string, (file: string) => void]>([
    ["text that is not JSON", (f) => writeFileSync(f, "nonsense")],
    ["JSON with no time", (f) => writeFileSync(f, '{"reason":"x"}')],
    ["JSON null", (f) => writeFileSync(f, "null")],
    ["an empty file", (f) => writeFileSync(f, "")],
    ["a directory", (f) => mkdirSync(f)],
    ["a symlink", (f) => symlinkSync(join(tmp, "nowhere"), f)],
  ])("still halts when it is %s, says how to clear it, and resume removes it", (_name, plant) => {
    mkdirSync(dir, { mode: 0o700 });
    plant(join(dir, HALT_FILE));
    const found = readHalt(dir);
    expect(found).toMatchObject({ unreadable: true });
    expect(found!.reason).toContain("heavy-queue resume");
    expect(Number.isNaN(Date.parse(found!.at))).toBe(false);
    expect(writeHalt(dir, "new", lease.clock.ms).already).toBe(true);
    expect(removeHalt(dir)).toMatchObject({ unreadable: true });
    expect(readHalt(dir)).toBeUndefined();
  });

  it.skipIf(process.getuid?.() === 0)("still halts when the record cannot be opened (mode 000), and resume removes it", () => {
    writeHalt(dir, "video call", lease.clock.ms);
    chmodSync(join(dir, HALT_FILE), 0o000);
    expect(readHalt(dir)).toMatchObject({ unreadable: true });
    expect(removeHalt(dir)).toMatchObject({ unreadable: true });
    expect(readHalt(dir)).toBeUndefined();
  });

  // [name, the reason as given, as every reader gets it]
  describe.each<[string, string, string]>([
    ["a newline", "video\r\ncall", "video call"],
    ["an escape sequence", "video \x1b[31mcall\x1b[0m\x1b]0;title\x07", "video call"],
  ])("a reason holding %s", (_name, given, clean) => {
    it("is cleaned when `halt` writes it", () => {
      expect(writeHalt(dir, given, lease.clock.ms).halt.reason).toBe(clean);
      expect(JSON.parse(readFileSync(join(dir, HALT_FILE), "utf-8")).reason).toBe(clean);
    });

    it("is cleaned in the halt event", async () => {
      await halt(given);
      expect(lease.events).toEqual([{ type: "halt", reason: clean }]);
    });

    it("is cleaned when a record written by hand is read", () => {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, HALT_FILE), JSON.stringify({ reason: given, at: new Date(lease.clock.ms).toISOString() }));
      expect(readHalt(dir)!.reason).toBe(clean);
    });
  });

  it.each<[string, () => string]>([
    ["cannot be read", () => unwritableLeaseDir(tmp)],
    ["is a symlink", () => {
      writeHalt(join(tmp, "real"), "x", lease.clock.ms);
      symlinkSync(join(tmp, "real"), join(tmp, "link"));
      return join(tmp, "link");
    }],
  ])("reads as no halt when the lease directory %s", (_name, at) => {
    expect(readHalt(at())).toBeUndefined();
  });
});

describe("admission during a halt", () => {
  // [name, the request]. Nothing is live, so the gated row is the no-wedge case too.
  it.each<[string, () => HolderMeta]>([
    ["ungated", () => meta()],
    ["gated, with nothing live (no-wedge)", () => meta({ gated: true })],
    ["high priority", () => meta({ gated: true, priority: "high" })],
    ["detached", () => meta({ detached: detached("hook-a") })],
    ["a simulator command", () => meta({ simulator: true })],
  ])("refuses %s, and admits it after resume", async (_name, request) => {
    await halt();
    expect(await acquireLease(opts(), request(), { maxWaitMs: 0 })).toMatchObject({ refused: "max-wait" });
    expect(files("holders")).toEqual([]);
    expect(files("simulator")).toEqual([]);
    resumeQueue(opts());
    const got = await acquireLease(opts(), request(), { maxWaitMs: 0 });
    expect(got).toMatchObject({ leased: true });
  });

  it("refuses tryAcquireLease", async () => {
    await halt();
    expect(tryAcquireLease(opts(), meta())).toBeNull();
  });

  it("does not affect the engine's session class", async () => {
    await halt();
    expect(await acquireSessionLease(opts(), { command: "s", cwd: "/" }, { maxWaitMs: 0 })).toMatchObject({ leased: true });
  });

  it.each(["gated", "ungated"])("admits a %s waiter after resume", async (kind) => {
    await halt();
    lease.clock.onSleep = () => {
      if (lease.clock.sleeps.length === 3) resumeQueue(opts());
    };
    const got = await acquireLease(opts(), meta({ gated: kind === "gated" }));
    expect(got).toMatchObject({ leased: true });
    expect(lease.clock.sleeps).toHaveLength(3);
    expect(lease.events.find((e) => e.type === "acquire")).toMatchObject({ blockedMs: { halted: expect.any(Number) } });
  });

  describe("a nested acquire that borrows a live holder", () => {
    const hookHolder = (id: string): void => plantHolder(lease, id, { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });

    it.each<[string, () => Promise<unknown>]>([
      ["by the inherited CO_LEASE_HOLDER (or an ancestor hook slot)", () => acquireLease(opts({ inheritedHolderId: "hook-outer" }), meta({ gated: true }), { maxWaitMs: 0 })],
      ["by a live detached id", () => acquireLease(opts(), meta({ detached: detached("hook-outer") }), { maxWaitMs: 0 })],
      ["for a simulator command under a heavy holder", () => acquireLease(opts({ inheritedHolderId: "hook-outer" }), meta({ simulator: true }), { maxWaitMs: 0 })],
    ])("is admitted %s", async (_name, acquire) => {
      hookHolder("hook-outer");
      await halt();
      expect(await acquire()).toMatchObject({ leased: true, id: expect.any(String) });
    });

    it("is refused when the inherited holder is gone", async () => {
      await halt();
      expect(await acquireLease(opts({ inheritedHolderId: "hook-outer" }), meta(), { maxWaitMs: 0 })).toMatchObject({ refused: "max-wait" });
      expect(await acquireLease(opts({ inheritedHolderId: "hook-outer" }), meta({ simulator: true }), { maxWaitMs: 0 })).toMatchObject({ refused: "max-wait" });
    });
  });

  describe("stopOnHalt", () => {
    it.each<[string, Partial<HolderMeta>]>([["heavy", {}], ["simulator", { simulator: true }]])("ends a %s wait at the first poll", async (_name, over) => {
      await halt();
      expect(await acquireLease(opts(), meta(over), { maxWaitMs: 450_000, stopOnHalt: true })).toMatchObject({ refused: "halted", waitedMs: 0 });
      expect(lease.clock.sleeps).toEqual([]);
      expect(files("waiting")).toEqual([]);
      expect(files("simulator-waiting")).toEqual([]);
    });

    it("picks up a halt that begins during the wait, at the next poll", async () => {
      plantHolder(lease, "a", { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });
      plantHolder(lease, "b", { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });
      lease.clock.onSleep = () => {
        if (lease.clock.sleeps.length === 3) writeHalt(dir, "now", lease.clock.ms);
      };
      expect(await acquireLease(opts(), meta(), { maxWaitMs: 450_000, stopOnHalt: true })).toMatchObject({ refused: "halted" });
      expect(lease.clock.sleeps).toHaveLength(3);
    });
  });

  it("does not end a borrower's wait while the mutex is busy", async () => {
    plantHolder(lease, "hook-outer", { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });
    writeHalt(dir, "x", lease.clock.ms);
    writeFileSync(join(dir, ".mutex"), "other");
    lease.clock.onSleep = () => {
      if (lease.clock.sleeps.length === 2) rmSync(join(dir, ".mutex"), { force: true });
    };
    expect(await acquireLease(opts(), meta({ detached: detached("hook-outer") }), { maxWaitMs: 60_000, stopOnHalt: true })).toMatchObject({ leased: true, id: "hook-outer" });
  });

  it("is not counted as a wait a backfill would have skipped", () => {
    expect(backfillable({ reasons: ["ahead", "halted"], wouldFitLiveOnly: true })).toBe(false);
  });

  describe("fail-open", () => {
    /** A mutex another process holds, kept fresh on the lease clock. */
    const busyMutex = (): void => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, ".mutex");
      const stamp = (): void => (writeFileSync(file, "other"), utimesSync(file, lease.clock.ms / 1000, lease.clock.ms / 1000));
      stamp();
      lease.clock.onSleep = stamp;
    };
    /** `waiting` as a plain file: every attempt is an I/O error, and the record beside it still reads. */
    const brokenWaiting = (): void => {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(dir, "waiting"), "");
    };

    it.each<[string, () => void]>([["a mutex busy past 30 s", busyMutex], ["an I/O error beside a readable record", brokenWaiting]])("does not happen during a halt on %s", async (_name, arrange) => {
      writeHalt(dir, "x", lease.clock.ms);
      arrange();
      expect(await acquireLease(opts(), meta(), { maxWaitMs: 60_000 })).toMatchObject({ refused: "max-wait" });
      expect(tryAcquireLease(opts(), meta())).toBeNull();
    });

    it("still happens when the lease directory cannot be read at all", async () => {
      expect(await acquireLease(opts({ dir: unwritableLeaseDir(tmp) }), meta(), { maxWaitMs: 0 })).toMatchObject({ leased: false });
    });
  });
});

describe("halt and resume through the lease", () => {
  it("writes a halt and a halt-resume event, and no second halt event", async () => {
    await halt("a");
    await halt("b");
    lease.clock.ms += 5_000;
    expect(resumeQueue(opts())).toMatchObject({ reason: "a" });
    expect(resumeQueue(opts())).toBeUndefined();
    expect(lease.events).toEqual([
      { type: "halt", reason: "a" },
      { type: "halt-resume", haltedMs: 5_000 },
    ]);
  });

  it("waits for an admission in flight before it returns", async () => {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, ".mutex"), "other");
    lease.clock.onSleep = () => {
      if (lease.clock.sleeps.length === 2) rmSync(join(dir, ".mutex"), { force: true });
    };
    await halt();
    expect(lease.clock.sleeps).toHaveLength(2);
    expect(readHalt(dir)).toBeDefined();
    expect(existsSync(join(dir, ".mutex"))).toBe(false);
  });

  it("gives up on a mutex that never frees, with the halt written", async () => {
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, ".mutex"), "other");
    await halt();
    expect(readHalt(dir)).toBeDefined();
    expect(lease.clock.sleeps.length).toBeLessThanOrEqual(100);
  });

  it("shows in leaseStatus with its age, only while halted", async () => {
    expect(leaseStatus(opts())).not.toHaveProperty("halted");
    await halt();
    lease.clock.ms += 90_000;
    expect(leaseStatus(opts()).halted).toEqual({ reason: "video call", at: readHalt(dir)!.at, ageSec: 90 });
  });

  it("is named on the no-slot line", async () => {
    await halt();
    const line = formatNoSlot({ refused: "max-wait", waitedMs: 100_000, level: "normal", live: 0 }, leaseStatus(opts()));
    expect(line).toMatch(/^lease: no slot after 100s /);
    expect(line).toContain("the owner halted heavy work (video call)");
    expect(line).toContain("do not resume");
  });
});

describe("the statistics", () => {
  const T = Date.parse("2026-12-31T12:00:00Z");
  const ev = (extra: Record<string, unknown>): StatEvent => ({ ts: new Date(T - 1_000).toISOString(), ...extra }) as StatEvent;

  it("names halted as a reason", () => {
    expect(BLOCKED_REASONS).toContain("halted");
    expect(REASON_NAMES.halted).toBe("halted by the owner");
  });

  it("counts a wait a halt ended as waited, not as a timeout", () => {
    const events = [ev({ type: "timeout", refused: "halted", waitedMs: 60_000, blockedMs: { halted: 60_000 } }), ev({ type: "halt", reason: "x" }), ev({ type: "halt-resume", haltedMs: 1 })];
    const stats = computeQueueStats(events, { waiting: [], live: [] }, T - 3_600_000, T, { logFrom: null, skippedLines: 0 });
    expect(stats.timeouts).toEqual({ total: 0, maxWait: 0, stopped: 0, diskFull: 0, simulator: 0 });
    expect(stats.hours.waited).toBeCloseTo(60_000 / 3_600_000);
    expect(stats.reasons.byReason.find((r) => r.reason === "halted")).toMatchObject({ jobs: 1 });
  });
});

describe("the governor during a halt (#390)", () => {
  const record = { pgid: 5000, by: "lease", reason: "CPU 99% busy", at: new Date(0).toISOString(), remindAt: new Date(0).toISOString(), leader: "sleep 100" };

  it("continues nothing until the halt is lifted", async () => {
    const got = await acquireLease(opts(), meta({ suspendable: true }));
    if (!("leased" in got)) throw new Error("not admitted");
    got.setSuspended!(true);
    writeSuspension(dir, record);
    await halt();
    const sent: number[] = [];
    const cont = (g: number) => (sent.push(g), true);
    // Everything else it needs to resume holds: CPU rules off, plenty of memory, and nothing else running.
    const calm = () => opts({ cpuRules: false, headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", freePct: 60 } }) });
    expect(resumeOldest(calm(), got, 5000, cont)).toBeUndefined();
    expect(sent).toEqual([]);
    resumeQueue(opts());
    expect(resumeOldest(calm(), got, 5000, cont)).toBe("resumed");
    expect(sent).toEqual([5000]);
  });

  it("stops nothing", async () => {
    const first = await acquireLease(opts(), meta());
    lease.clock.ms += 1_000;
    const newest = await acquireLease(opts(), meta({ suspendable: true }));
    if (!("leased" in first) || !("leased" in newest)) throw new Error("not admitted");
    lease.clock.ms += 30_000;
    await halt();
    const sent: number[] = [];
    const tick = () => suspendNewest(opts({ level: scriptedPressureSampler("critical"), cpuTimes: undefined }), newest, 5000, "x", (g) => (sent.push(g), true));
    expect(tick()).toBe(false);
    resumeQueue(opts());
    expect(tick()).toBe(true);
  });

  it("does not continue a dead owner's group", async () => {
    plantHolder(lease, "dead", { pid: 4242, pgid: 5000, childPid: process.pid, suspended: true });
    writeSuspension(dir, record);
    await halt();
    const asked: number[] = [];
    tryAcquireLease(opts({ processCommand: (g) => (asked.push(g), "other") }), meta());
    expect(asked).toEqual([]);
    expect(JSON.parse(readFileSync(join(dir, "holders", "dead.json"), "utf-8"))).not.toHaveProperty("claimedAt");
    resumeQueue(opts());
    tryAcquireLease(opts({ processCommand: (g) => (asked.push(g), "other") }), meta());
    expect(asked).toEqual([5000]);
  });
});
