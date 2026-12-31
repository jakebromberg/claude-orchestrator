import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHeavyQueueArgs, runHeavyQueue } from "../src/cli-heavy-queue.js";
import { tryLockOnce } from "../src/file-lock.js";
import { readHalt, writeHalt } from "../src/halt.js";
import { HALT_LOCK, HALT_LOCK_STALE_MS } from "../src/halt-freeze.js";
import { renderQueue } from "../src/heavy-queue-watch.js";
import { cliLeaseDeps, type LeaseCliDeps, type StatusView } from "../src/lease-run.js";
import { suspensionOf, writeSuspension } from "../src/suspensions.js";
import { CALLER, FakeMachine, STARTED } from "./helpers/fake-machine.js";
import { plantHolder, plantTicket, scriptedLease, unwritableLeaseDir, type ScriptedLease } from "./helpers/lease.js";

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
  // Absent unless a test gives one, so no test can reach a real process.
  processes: undefined,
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
    ["halt with a settle wait and JSON", ["halt", "--json", "--settle", "0", "--reason", "x"], { kind: "halt", reason: "x", settleSec: 0, json: true }],
    ["halt with a settle that is not a number", ["halt", "--reason", "x", "--settle", "soon"], undefined],
    ["halt with a negative settle", ["halt", "--reason", "x", "--settle", "-1"], undefined],
    ["halt with a settle past an hour", ["halt", "--reason", "x", "--settle", "3601"], undefined],
    ["halt with a repeated option", ["halt", "--reason", "x", "--json", "--json"], undefined],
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

describe("halt and resume with running jobs (#390)", () => {
  let m: FakeMachine;
  const machineDeps = (): LeaseCliDeps => deps({ processes: m.deps() });
  const on = (...argv: string[]): Promise<number> => runHeavyQueue(argv, machineDeps());

  beforeEach(() => {
    m = new FakeMachine();
    m.now = lease.clock.ms;
    m.add({ pid: 150, ppid: CALLER.shell, pgid: 150, command: "node cli-heavy-queue.js run" }, { pid: 200, ppid: 150, pgid: 200, command: "/bin/sh -c make" }, { pid: 300, ppid: 1, pgid: 300, command: "xcodebuild test" });
    lease.alive.add(150);
    plantHolder(lease, "a", { pid: 150, childPid: 200, pgid: 200, command: "s: tests", startedAt: lease.clock.ms - 65_000 });
  });

  it("freezes on halt, says what it froze, and continues it on resume", async () => {
    expect(await on("halt", "--reason", "video call")).toBe(0);
    expect(printed()).toContain("frozen: s: tests (running 1:05, 1 process group)");
    expect(m.stopped()).toEqual([200]);
    out = [];
    lease.clock.ms += 90_000;
    m.now = lease.clock.ms;
    plantTicket(lease, "w", 1);
    expect(await on("resume")).toBe(0);
    expect(m.stopped()).toEqual([]);
    expect(printed()).toContain("continued: s: tests (frozen 1:30)");
    expect(printed()).toContain("1 waiting in the queue");
    expect(printed()).toContain("a build, gate or test among them may fail because clocks ran on while it was frozen; rerun it before suspecting the code");
    expect(readHalt(lease.dir)).toBeUndefined();
  });

  it("names a job it leaves running, with the front end's pid", async () => {
    m.proc(200).command = "docker build .";
    expect(await on("halt", "--reason", "x")).toBe(0);
    expect(printed()).toContain("left running: s: tests (docker, running 1:05, front end pid 150); cancel it if it must not run");
    expect(m.signals).toEqual([]);
  });

  it("exits 1 and names a group it could not freeze", async () => {
    m.beforeSignal = () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    };
    expect(await on("halt", "--reason", "x")).toBe(1);
    expect(printed()).toContain("not frozen: s: tests, process group 200: kill EPERM");
    expect(readHalt(lease.dir)).toBeDefined();
  });

  it("keeps the halt when a group cannot be continued, and a second resume finishes", async () => {
    await on("halt", "--reason", "x");
    m.beforeSignal = () => {
      throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    };
    expect(await on("resume")).toBe(1);
    expect(readHalt(lease.dir)).toBeDefined();
    expect(suspensionOf(lease.dir, 200)).toBeDefined();
    expect(err.join("\n")).toContain("still halted");
    m.beforeSignal = () => {};
    expect(await on("resume")).toBe(0);
    expect(readHalt(lease.dir)).toBeUndefined();
    expect(m.stopped()).toEqual([]);
  });

  it.each([
    ["halt", ["halt", "--reason", "x"], "could not freeze"],
    ["resume", ["resume"], "could not resume"],
  ])("%s exits 1 and stays halted when the process table cannot be read", async (_verb, argv, says) => {
    await on("halt", "--reason", "x");
    const blind = deps({ processes: { ...m.deps(), ps: () => { throw new Error("ps timed out"); } } });
    expect(await runHeavyQueue(argv, blind)).toBe(1);
    expect(err.join("\n")).toContain(says);
    expect(readHalt(lease.dir)).toBeDefined();
    expect(suspensionOf(lease.dir, 200)).toBeDefined();
  });

  it("continues what a halt froze even when the halt record is gone", async () => {
    await on("halt", "--reason", "x");
    rmSync(join(lease.dir, "halt.json"));
    expect(await on("resume")).toBe(0);
    expect(m.stopped()).toEqual([]);
  });
});

describe("the report once the load settles (#390)", () => {
  let m: FakeMachine;
  let slept: number[];
  const on = (argv: string[], over: Partial<NonNullable<LeaseCliDeps["processes"]>> = {}): Promise<number> => {
    let n = 0;
    const readings = ["7 0:00.00 node server.js\n", "7 0:02.50 node server.js\n"];
    const processes = { ...m.deps(), cpu: () => readings[n++]!, tmutil: () => "Running = 1;", ...over };
    return runHeavyQueue(argv, deps({ processes, leaseOptions: () => lease.opts({ sleep: async (ms) => { slept.push(ms); if (ms >= 1_000) printedBeforeWait ??= printed(); } }) }));
  };
  let printedBeforeWait: string | undefined;

  beforeEach(() => {
    m = new FakeMachine();
    slept = [];
    printedBeforeWait = undefined;
    lease.alive.add(150);
    m.add({ pid: 150, ppid: CALLER.shell, pgid: 150, command: "node cli-heavy-queue.js run" }, { pid: 200, ppid: 150, pgid: 200, command: "make" });
    plantHolder(lease, "a", { pid: 150, childPid: 200, pgid: 200, command: "s: tests" });
  });

  it("prints what it froze, waits a minute, then names the busiest processes and a backup", async () => {
    expect(await on(["halt", "--reason", "x"])).toBe(0);
    expect(slept).toContain(60_000);
    expect(printedBeforeWait).toContain("frozen: s: tests");
    expect(printed()).toContain("50% node server.js (pid 7)");
    expect(printed()).toContain("a Time Machine backup is running");
  });

  it("waits as long as --settle says, and not at all at 0", async () => {
    await on(["halt", "--reason", "x", "--settle", "7"]);
    expect(slept).toContain(7_000);
    slept = [];
    out = [];
    await on(["halt", "--reason", "x", "--settle", "0"]);
    expect(slept).not.toContain(7_000);
    expect(printed()).not.toContain("server.js");
  });

  it("prints one JSON document with --json", async () => {
    expect(await on(["halt", "--reason", "x", "--json"])).toBe(0);
    expect(JSON.parse(printed())).toMatchObject({ halted: { reason: "x", already: false }, frozen: [{ label: "s: tests", groups: 1 }], left: [], unfrozen: [], problems: [], timeMachine: true, load: { top: [{ pid: 7, cpuPct: 50 }] } });
  });

  it("goes on when the backup or the load cannot be read", async () => {
    const fail = () => {
      throw new Error("no");
    };
    expect(await on(["halt", "--reason", "x"], { tmutil: fail, cpu: fail })).toBe(0);
    expect(printed()).toContain("frozen: s: tests");
    expect(err.join("\n")).toContain("could not measure the load");
  });

  it("puts the error in the JSON document when the freeze fails", async () => {
    expect(await on(["halt", "--reason", "x", "--json", "--settle", "0"], { ps: () => { throw new Error("ps timed out"); } })).toBe(1);
    expect(JSON.parse(printed())).toMatchObject({ error: "ps timed out", frozen: [] });
  });

  it("applies the owner's rules and reports what it ignored in them", async () => {
    writeFileSync(join(lease.dir, "halt-rules.json"), JSON.stringify({ leave: ["s: tests", "("] }));
    await on(["halt", "--reason", "x", "--settle", "0"]);
    expect(printed()).toContain("left running: s: tests (matches a leave rule");
    expect(printed()).toContain("halt-rules.json");
    expect(m.signals).toEqual([]);
  });
});

describe("status", () => {
  it("marks a job the halt froze", async () => {
    plantHolder(lease, "a", { command: "s: tests" });
    lease.alive.add(4242);
    await run("status");
    expect(JSON.parse(printed()).live[0]).not.toHaveProperty("frozen");
    writeSuspension(lease.dir, { pgid: 200, by: "halt", reason: "x", at: new Date(0).toISOString(), remindAt: new Date(0).toISOString(), leader: null, job: "a" });
    out = [];
    await run("status");
    expect(JSON.parse(printed()).live[0].frozen).toBe(true);
  });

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

  it("shows a frozen job as frozen by the halt", () => {
    const frame = renderQueue({ ...view, live: [{ pid: 1, command: "s: tests", ageSec: 1, frozen: true }] }, { now: new Date(0), width: 200, timeZone: "UTC" });
    expect(frame).toContain("FROZEN (halt)");
  });

  it("shows the halt, its reason and its age in the header", () => {
    expect(header({ ...view, halted: { reason: "video\ncall", at: "2026-12-31T00:00:00.000Z", ageSec: 3725 } })).toContain("HALTED 1:02:05 (video call)");
    expect(header(view)).not.toContain("HALTED");
  });
});

describe("resume and a group it cannot identify", () => {
  it("lifts the halt, exits nonzero, and gives the command for the group", async () => {
    const m = new FakeMachine();
    m.add({ pid: 300, ppid: 1, pgid: 300, stat: "T", command: "other" });
    writeHalt(lease.dir, "video call", lease.clock.ms);
    const at = new Date(lease.clock.ms).toISOString();
    writeSuspension(lease.dir, { pgid: 300, by: "halt", reason: "video call", at, remindAt: at, leader: null, label: "s: tests", members: [{ pid: 300, start: 0 }] });
    expect(await runHeavyQueue(["resume"], deps({ processes: m.deps() }))).toBe(1);
    expect(readHalt(lease.dir)).toBeUndefined();
    expect(err.join("\n")).toContain("claude-orchestrator-lease resume 300");
    expect(suspensionOf(lease.dir, 300)).toBeDefined();
    expect(m.signals).toEqual([]);
  });
});

describe("halt and resume wait for each other", () => {
  it.each<[string, string[], boolean]>([
    ["halt writes its record", ["halt", "--reason", "x"], false],
    ["resume lifts the halt", ["resume"], true],
  ])("%s only once the lock is free", async (_name, argv, halted) => {
    if (halted) writeHalt(lease.dir, "video call", lease.clock.ms);
    else mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    const lock = tryLockOnce(join(lease.dir, HALT_LOCK), { staleAfterMs: HALT_LOCK_STALE_MS })!;
    const during: boolean[] = [];
    const sleep = async (): Promise<void> => {
      during.push(readHalt(lease.dir) !== undefined);
      lock.release();
    };
    expect(await runHeavyQueue(argv, deps({ leaseOptions: () => lease.opts({ sleep }) }))).toBe(0);
    expect(during[0]).toBe(halted);
    expect(readHalt(lease.dir) !== undefined).toBe(!halted);
  });
});

describe("a halt or resume and the lock", () => {
  const frozen = (): FakeMachine => {
    const m = new FakeMachine();
    m.add({ pid: 300, ppid: 1, pgid: 300, stat: "T", command: "make" });
    writeHalt(lease.dir, "video call", lease.clock.ms);
    const at = new Date(lease.clock.ms).toISOString();
    writeSuspension(lease.dir, { pgid: 300, by: "halt", reason: "video call", at, remindAt: at, leader: null, job: "a", label: "s: tests", members: [{ pid: 300, start: STARTED }] });
    return m;
  };
  const resume = (m: FakeMachine, over: Partial<NonNullable<LeaseCliDeps["processes"]>> = {}, more: Partial<LeaseCliDeps> = {}): Promise<number> => runHeavyQueue(["resume"], deps({ processes: { ...m.deps(), ...over }, ...more }));
  const takeOver = (): void => writeFileSync(join(lease.dir, HALT_LOCK), "another");

  it("leaves the halt and the records when the lock is taken over during the second scan", async () => {
    const m = frozen();
    let scans = 0;
    m.beforeScan = () => {
      if (++scans === 2) takeOver();
    };
    expect(await resume(m)).toBe(1);
    expect(readHalt(lease.dir)).toBeDefined();
    expect(suspensionOf(lease.dir, 300)).toBeDefined();
  });

  it("does not lift the halt when the lock is taken over after the records are gone", async () => {
    const m = frozen();
    const out = (text: string): void => {
      if (text.includes("continued:")) takeOver();
    };
    expect(await resume(m, {}, { out })).toBe(1);
    expect(readHalt(lease.dir)).toBeDefined();
    expect(err.join("\n")).toContain("took over");
  });

  it("resumes without the lock when it cannot be made, and says so", async () => {
    const m = frozen();
    const tryLock = (): never => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    expect(await resume(m, { tryLock })).toBe(0);
    expect(m.stopped()).toEqual([]);
    expect(readHalt(lease.dir)).toBeUndefined();
    expect(err.join("\n")).toContain("ENOSPC");
  });

  it.each([["halt", "--reason", "x"], ["resume"]])("`%s` says after 2 s that it waits for another", async (...argv) => {
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    const lock = tryLockOnce(join(lease.dir, HALT_LOCK), { staleAfterMs: HALT_LOCK_STALE_MS })!;
    const from = lease.clock.ms;
    const saidAt: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      lease.clock.ms += ms;
      if (err.some((l) => l.includes("waiting for another"))) saidAt.push(lease.clock.ms - from);
      if (lease.clock.ms - from >= 3_000) lock.release();
    };
    await runHeavyQueue(argv, deps({ leaseOptions: () => lease.opts({ sleep }) }));
    expect(saidAt[0]).toBeGreaterThanOrEqual(2_000);
    expect(err.filter((l) => l.includes("waiting for another"))).toHaveLength(1);
  });

  it("says it is waiting once, however often it waits", async () => {
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    const take = () => tryLockOnce(join(lease.dir, HALT_LOCK), { staleAfterMs: HALT_LOCK_STALE_MS })!;
    let lock = take();
    let waited = 0;
    let waits = 0;
    const sleep = async (ms: number): Promise<void> => {
      lease.clock.ms += ms;
      if ((waited += ms) < 3_000) return;
      waited = 0;
      waits++;
      lock.release();
    };
    // Taken again between the writing of the halt and the first freeze pass.
    const out = (text: string): void => {
      if (text.includes("lease: halted")) lock = take();
    };
    await runHeavyQueue(["halt", "--reason", "x"], deps({ processes: new FakeMachine().deps(), leaseOptions: () => lease.opts({ sleep }), out }));
    expect(waits).toBe(2);
    expect(err.filter((l) => l.includes("waiting for another"))).toHaveLength(1);
  });

  it("exits 1 and names a group left stopped by a halt lifted while freezing", async () => {
    const m = new FakeMachine();
    lease.alive.add(150);
    m.add({ pid: 150, ppid: CALLER.shell, pgid: 150, command: "node cli-heavy-queue.js run" }, { pid: 200, ppid: 150, pgid: 200, command: "make" });
    plantHolder(lease, "a", { pid: 150, childPid: 200, pgid: 200, command: "s: tests" });
    m.beforeSignal = (_pid, signal) => {
      if (signal === "SIGCONT") throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
      rmSync(join(lease.dir, "halt.json"));
    };
    expect(await runHeavyQueue(["halt", "--reason", "x"], deps({ processes: m.deps() }))).toBe(1);
    expect(printed()).toContain("still stopped: s: tests, process group 200: kill EPERM");
  });
});

