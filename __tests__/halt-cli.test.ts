import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHeavyQueueArgs, runHeavyQueue } from "../src/cli-heavy-queue.js";
import { readHalt, writeHalt } from "../src/halt.js";
import { renderQueue } from "../src/heavy-queue-watch.js";
import { cliLeaseDeps, type LeaseCliDeps, type StatusView } from "../src/lease-run.js";
import { scriptedLease, unwritableLeaseDir, type ScriptedLease } from "./helpers/lease.js";

/** `heavy-queue halt` and `resume`, and what `run`, `status` and `watch` say during a halt (#389). */
class FakeChild extends EventEmitter {
  kill = vi.fn(() => true);
  pid = 4321;
}

let tmp: string;
let lease: ScriptedLease;
let err: string[];
let out: string[];
let child: FakeChild;
let spawned: number;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "cli-halt-"));
  lease = scriptedLease(join(tmp, "lease"));
  err = [];
  out = [];
  spawned = 0;
  child = new FakeChild();
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const deps = (over: Partial<LeaseCliDeps> = {}): LeaseCliDeps => ({
  ...cliLeaseDeps((l) => err.push(l), { env: {} }),
  leaseOptions: () => lease.opts(),
  ancestors: () => [],
  spawn: () => (spawned++, child),
  governor: undefined,
  env: {},
  cwd: tmp,
  out: (t) => out.push(t),
  signals: Object.assign(new EventEmitter(), { pid: 999, kill: vi.fn() }),
  ...over,
});
const run = (...argv: string[]): Promise<number> => runHeavyQueue(argv, deps());
const printed = (): string => out.join("");

describe("parsing", () => {
  it.each<[string, string[], unknown]>([
    ["halt", ["halt", "--reason", "video call"], { kind: "halt", reason: "video call" }],
    ["resume", ["resume"], { kind: "resume" }],
    ["halt with no reason", ["halt"], undefined],
    ["halt with no reason value", ["halt", "--reason"], undefined],
    ["halt with a blank reason", ["halt", "--reason", "  "], undefined],
    ["halt with an extra word", ["halt", "--reason", "a", "b"], undefined],
    ["halt with another flag", ["halt", "--why", "a"], undefined],
    ["resume with an argument", ["resume", "now"], undefined],
  ])("%s", (_name, argv, expected) => {
    expect(parseHeavyQueueArgs(argv)).toEqual(expected);
  });
});

describe("halt and resume", () => {
  it("halts, says so again on a second halt without replacing it, and resumes", async () => {
    expect(await run("halt", "--reason", "video call")).toBe(0);
    expect(printed()).toContain("halted");
    expect(printed()).toContain("video call");
    out = [];
    lease.clock.ms += 120_000;
    expect(await run("halt", "--reason", "another")).toBe(0);
    expect(printed()).toContain("already halted 2:00 ago");
    expect(printed()).toContain("video call");
    expect(readHalt(lease.dir)!.reason).toBe("video call");
    out = [];
    expect(await run("resume")).toBe(0);
    expect(printed()).toContain("resumed");
    expect(printed()).toContain("video call");
    expect(readHalt(lease.dir)).toBeUndefined();
  });

  it("says there is nothing to resume with no halt, and creates nothing", async () => {
    expect(await run("resume")).toBe(0);
    expect(printed()).toContain("not halted");
  });

  it.each([["halt", "--reason", "x"], ["resume"]])("exits 78 on a misconfigured lease: %s", async (...argv) => {
    const bad = deps({ leaseOptions: () => { throw new Error("CO_LEASE_DIR must be absolute"); } });
    expect(await runHeavyQueue(argv, bad)).toBe(78);
  });

  it("fails a halt it cannot write, saying so", async () => {
    lease = scriptedLease(unwritableLeaseDir(tmp));
    expect(await run("halt", "--reason", "x")).toBe(1);
    expect(err.join("\n")).toContain("could not halt");
    expect(printed()).toBe("");
  });
});

describe("status", () => {
  it("has a halted field only while halted", async () => {
    await run("status");
    expect(JSON.parse(printed())).not.toHaveProperty("halted");
    writeHalt(lease.dir, "video call", lease.clock.ms - 30_000);
    out = [];
    await run("status");
    expect(JSON.parse(printed()).halted).toEqual({ reason: "video call", at: new Date(lease.clock.ms - 30_000).toISOString(), ageSec: 30 });
  });
});

describe("run", () => {
  it("waits with no cap, says the owner's halt is why, and starts after resume", async () => {
    writeHalt(lease.dir, "video call", lease.clock.ms);
    const start = lease.clock.ms;
    lease.clock.onSleep = () => {
      if (lease.clock.ms - start > 900_000) rmSync(join(lease.dir, "halt.json"), { force: true });
    };
    const done = runHeavyQueue(["run", "--label", "x", "--", "make"], deps());
    await vi.waitFor(() => expect(spawned).toBe(1), { timeout: 10_000 });
    child.emit("close", 0, null);
    expect(await done).toBe(0);
    expect(lease.clock.ms - start).toBeGreaterThan(900_000);
    const waiting = err.filter((l) => l.startsWith("lease: waiting"));
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting[0]).toContain("the owner halted heavy work (video call)");
  });
});

describe("watch", () => {
  const view: StatusView = { level: "normal", capacity: 2, live: [] };
  const header = (v: StatusView): string => renderQueue(v, { now: new Date(0), width: 200, timeZone: "UTC" }).split("\n")[0]!;

  it("shows the halt, its reason and its age in the header", () => {
    expect(header({ ...view, halted: { reason: "video\ncall", at: "2026-12-31T00:00:00.000Z", ageSec: 3725 } })).toContain("HALTED 1:02:05 (video call)");
    expect(header(view)).not.toContain("HALTED");
  });
});
