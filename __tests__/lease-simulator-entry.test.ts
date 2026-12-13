import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHeavyQueueArgs } from "../src/cli-heavy-queue.js";
import { renderQueue } from "../src/heavy-queue-watch.js";
import { runHook } from "../src/lease-hook.js";
import { acquireLease, leaseStatus, type HolderInfo, type LeaseHandle, type LeaseOptions, type LeaseRefusal, type LeaseStatus } from "../src/lease.js";
import { runLeased, runStatus, statusView, type LeaseCliDeps, type RunArgs, type StatusView } from "../src/lease-run.js";
import { isolatedLeaseEnv, plantHolder, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const SIM = "platform=iOS Simulator,name=iPhone 17";
const XCODE = `xcodebuild test -scheme X -destination '${SIM}'`;

describe("the hook", () => {
  const SESSION = 7001;
  let tmp: string;
  let dir: string;
  let scripted: ScriptedLease;

  const names = (sub: string): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).sort() : []);
  const call = (event: string, command: string, over: Record<string, unknown> = {}, input: Record<string, unknown> = {}): string =>
    JSON.stringify({ hook_event_name: event, tool_name: "Bash", tool_use_id: "toolu_1", cwd: "/work", tool_input: { command, ...input }, ...over });
  const run = async (stdin: string, heavyQueuePath: string = join(tmp, "no-heavy-queue")): Promise<string> => {
    const env = isolatedLeaseEnv(dir, { CO_LEASE_HOOK: "on", CO_LEASE_SESSION_PID: String(SESSION), CO_LEASE_SLOTS: "4", BASH_DEFAULT_TIMEOUT_MS: undefined });
    let out = "";
    const { dir: _dir, policy: _policy, warn: _warn, ...injected } = scripted.opts();
    await runHook([], { env, readStdin: async () => stdin, out: (t) => void (out += t), lease: injected, heavyQueuePath });
    return out;
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-sim-hook-"));
    dir = join(tmp, "lease");
    scripted = scriptedLease(dir, { alive: [SESSION], policy: { heavyCeiling: 4, heavyWarning: 2 } });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  it.each([XCODE, "scripts/ios-unit-tests.sh LOG", "xcrun simctl boot ABCD"])("takes the simulator slot as well as the heavy slot under one id for %j, and says so", async (command) => {
    const out = await run(call("PreToolUse", command));
    expect(names("holders")).toEqual(["hook-toolu_1.json"]);
    expect(names("simulator")).toEqual(["hook-toolu_1.json"]);
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toBe("lease: admitted after 0s (pressure=normal, 1/4 live, simulator slot 1/1)");
  });

  it("takes only the heavy slot for a heavy command that is not a simulator command", async () => {
    await run(call("PreToolUse", "npm test"));
    expect(names("holders")).toEqual(["hook-toolu_1.json"]);
    expect(names("simulator")).toEqual([]);
  });

  it("takes neither slot for a Mac destination's tests beyond the heavy one", async () => {
    await run(call("PreToolUse", "xcodebuild test -scheme X -destination 'platform=macOS'"));
    expect(names("holders")).toEqual(["hook-toolu_1.json"]);
    expect(names("simulator")).toEqual([]);
  });

  it.each(["PostToolUse", "PostToolUseFailure"])("releases both holders on %s, one release event in each class", async (event) => {
    await run(call("PreToolUse", XCODE));
    scripted.events.length = 0;
    expect(await run(call(event, XCODE))).toBe("");
    expect(names("holders")).toEqual([]);
    expect(names("simulator")).toEqual([]);
    expect(scripted.events.map((e) => `${e.type}:${e.class}`).sort()).toEqual(["release:heavy", "release:simulator"]);
  });

  it("denies a second simulator call after 450 s, naming the simulator slot and its holder, though heavy has room", async () => {
    scripted.alive.add(7002);
    plantHolder(scripted, "hook-other", { pid: 7002, command: "s1: ios unit tests", expiresAt: scripted.clock.ms + 600_000 }, { sub: "simulator" });
    const out = await run(call("PreToolUse", XCODE));
    expect(JSON.parse(out).hookSpecificOutput).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "lease: no slot after 450s (the simulator slot, pressure=normal, capacity 1, 1 live: 7002 s1: ios unit tests); rerun the command — this is not a test failure",
    });
    expect(names("holders")).toEqual([]);
    expect(names("simulator")).toEqual(["hook-other.json"]);
    expect(scripted.events).toContainEqual(expect.objectContaining({ type: "timeout", refused: "max-wait", waitedMs: 450_000, class: "simulator" }));
  });

  it("reroutes a second simulator call through heavy-queue after 450 s when the shim is present", async () => {
    scripted.alive.add(7002);
    plantHolder(scripted, "hook-other", { pid: 7002, command: "s1: ios unit tests", expiresAt: scripted.clock.ms + 600_000 }, { sub: "simulator" });
    const queue = join(tmp, "heavy-queue");
    writeFileSync(queue, '#!/bin/sh\nexec node "$HOME/x/dist/src/cli-heavy-queue.js" "$@"\n', { mode: 0o755 });
    const out = await run(call("PreToolUse", XCODE), queue);
    const decision = JSON.parse(out).hookSpecificOutput;
    expect(decision).toMatchObject({ permissionDecision: "allow", updatedInput: { run_in_background: true } });
    expect(decision.updatedInput.command).toBe(
      `${queue} run --label "lease-hook: xcodebuild test -scheme X -destination platform=iOS Simulato" --shell 'xcodebuild test -scheme X -destination '\\''${SIM}'\\'''`,
    );
    expect(names("simulator")).toEqual(["hook-other.json"]);
  });

  it("lets a heavy-only call through while a simulator call holds the simulator slot", async () => {
    await run(call("PreToolUse", XCODE));
    const out = await run(call("PreToolUse", "npm test", { tool_use_id: "toolu_2" }));
    expect(JSON.parse(out).hookSpecificOutput.additionalContext).toMatch(/^lease: admitted after 0s/);
    expect(names("holders")).toEqual(["hook-toolu_1.json", "hook-toolu_2.json"]);
  });

  it("denies run_in_background for a simulator command that is not otherwise heavy, without waiting", async () => {
    const out = await run(call("PreToolUse", "xcrun simctl boot ABCD", {}, { run_in_background: true }));
    expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(names("simulator")).toEqual([]);
  });

  it("takes no slot for heavy-queue run once the shim is installed, the slots being the CLI's", async () => {
    const shim = join(tmp, "heavy-queue");
    writeFileSync(shim, '#!/bin/sh\nexec node "$HOME/x/dist/src/cli-heavy-queue.js" "$@"\n');
    const command = "heavy-queue run --priority high --label 'x: ios unit tests' -- scripts/ios-unit-tests.sh LOG";
    expect(await run(call("PreToolUse", command), shim)).toBe("");
    expect(names("holders")).toEqual([]);
    expect(names("simulator")).toEqual([]);
  });
});

class FakeChild extends EventEmitter {
  kill = vi.fn((_sig?: NodeJS.Signals) => true);
  pid: number | undefined = 4321;
}

describe("runLeased", () => {
  let err: string[];
  let acquired: { meta: Record<string, unknown>; wait: { onWait?(s: LeaseStatus & { waitedMs: number; slot?: "simulator" }): void } }[];
  let outcome: LeaseHandle | LeaseRefusal;
  let child: FakeChild;
  let spawned: number;

  const handle = (): LeaseHandle => ({
    id: "1-aa",
    leased: true,
    admission: { waitedMs: 0, level: "normal", live: 1, capacity: 1, simulator: { live: 1, capacity: 1 } },
    childEnv: () => ({ CO_LEASE_HOLDER: "1-aa" }),
    setChildPid: vi.fn(),
    release: vi.fn(),
  });
  const holder = (over: Partial<HolderInfo> = {}): HolderInfo => ({ id: "1-aa", pid: 11, command: "s1: ios unit tests", cwd: "/w", startedAt: 0, level: "normal", ageSec: 7, ...over });
  const deps = (over: Partial<LeaseCliDeps> = {}): LeaseCliDeps => ({
    leaseOptions: () => ({ dir: "/lease" }) as LeaseOptions,
    acquire: (async (_o: LeaseOptions, meta: Record<string, unknown>, wait: never) => {
      acquired.push({ meta, wait });
      return outcome;
    }) as unknown as typeof acquireLease,
    leaseStatus: () => ({ level: "normal", capacity: 4, step: 4, signals: null, live: [], simulator: { capacity: 1, live: [holder()] } }),
    ancestors: () => [],
    spawn: () => {
      spawned++;
      return child;
    },
    env: {},
    cwd: "/work",
    out: () => {},
    err: (l) => err.push(l),
    signals: Object.assign(new EventEmitter(), { pid: 999, kill: vi.fn() }),
    ...over,
  });
  const finish = async (args: Partial<RunArgs>, over: Partial<LeaseCliDeps> = {}): Promise<number> => {
    const done = runLeased({ kind: "run", argv: ["true"], ...args }, deps(over));
    await vi.waitFor(() => expect(spawned + err.length).toBeGreaterThan(0));
    if (spawned > 0) child.emit("close", 0, null);
    return done;
  };

  beforeEach(() => {
    err = [];
    acquired = [];
    spawned = 0;
    child = new FakeChild();
    outcome = handle();
  });

  it.each<[string, Partial<RunArgs>, boolean]>([
    ["an xcodebuild test argv on a simulator", { argv: ["xcodebuild", "test", "-scheme", "X", "-destination", SIM] }, true],
    ["the ios unit-test script", { argv: ["scripts/ios-unit-tests.sh", "/logs"] }, true],
    ["a --shell line with the test in a later segment", { argv: undefined, shell: `cd app && ${XCODE}` }, true],
    ["a simctl boot argv", { argv: ["xcrun", "simctl", "boot", "ABCD"] }, true],
    ["a Mac destination", { argv: ["xcodebuild", "test", "-destination", "platform=macOS"] }, false],
    ["npm test", { argv: ["npm", "test"] }, false],
    ["a --shell line that is not a simulator command", { argv: undefined, shell: "make && swift test" }, false],
  ])("marks the request for the simulator slot: %s -> %s", async (_name, args, expected) => {
    expect(await finish(args)).toBe(0);
    if (expected) expect(acquired[0]!.meta).toMatchObject({ simulator: true });
    else expect(acquired[0]!.meta).not.toHaveProperty("simulator");
  });

  it("marks what heavy-queue run builds from the ios unit-test script, with its other options intact", async () => {
    const args = parseHeavyQueueArgs(["run", "--priority", "high", "--label", "s1: ios unit tests", "--", "scripts/ios-unit-tests.sh", "LOG_DIR"]) as RunArgs;
    expect(await finish(args)).toBe(0);
    expect(acquired[0]!.meta).toMatchObject({ simulator: true, priority: "high", gated: true, label: "s1: ios unit tests" });
  });

  it("names the simulator slot in the wait line, once a minute, and heavy as before", async () => {
    const done = runLeased({ kind: "run", argv: ["scripts/ios-unit-tests.sh", "LOG"] }, deps());
    await vi.waitFor(() => expect(acquired).toHaveLength(1));
    const onWait = acquired[0]!.wait.onWait!;
    const status = { level: "normal" as const, capacity: 1, step: 4, signals: null, live: [holder()] };
    onWait({ ...status, waitedMs: 61_000, slot: "simulator" });
    onWait({ ...status, waitedMs: 130_000 });
    expect(err.filter((l) => l.startsWith("lease: waiting"))).toEqual([
      "lease: waiting 61s for the simulator slot (pressure=normal, 1/1 live)",
      "lease: waiting 130s for a slot (pressure=normal, 1/1 live)",
    ]);
    await vi.waitFor(() => expect(spawned).toBe(1));
    child.emit("close", 0, null);
    await done;
  });

  it("refuses with the simulator slot named, from the status's simulator section, and exits 75", async () => {
    outcome = { refused: "max-wait", waitedMs: 100_000, level: "normal", live: 1, slot: "simulator" };
    expect(await finish({ argv: ["scripts/ios-unit-tests.sh", "LOG"] })).toBe(75);
    expect(err).toEqual(["lease: no slot after 100s (the simulator slot, pressure=normal, capacity 1, 1 live: 11 s1: ios unit tests); rerun the command — this is not a test failure"]);
    expect(spawned).toBe(0);
  });

  describe("against a real lease directory", () => {
    let tmp: string;
    let lease: ScriptedLease;
    beforeEach(() => {
      tmp = mkdtempSync(join(tmpdir(), "lease-sim-run-"));
      lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 4, heavyWarning: 2 } });
    });
    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    it("gives the simulator slot back when a signal arrives while the command waits for its heavy slot, and exits 128 plus the signal", async () => {
      const one = scriptedLease(join(tmp, "one"), { policy: { heavyCeiling: 1, heavyWarning: 1 } });
      one.alive.add(4242);
      plantHolder(one, "busy", { pid: 4242, expiresAt: one.clock.ms + 600_000 });
      const signals = Object.assign(new EventEmitter(), { pid: 999, kill: vi.fn() });
      const d = deps({ leaseOptions: () => one.opts(), acquire: acquireLease, leaseStatus: (o) => leaseStatus(o), signals });
      const done = runLeased({ kind: "run", argv: ["scripts/ios-unit-tests.sh", "LOG"], maxWaitSec: 3600 }, d);
      // Waiting for the heavy slot: it holds the simulator holder and has slept once.
      await vi.waitFor(() => expect(one.clock.sleeps.length).toBeGreaterThan(0));
      expect(readdirSync(join(one.dir, "simulator"))).toHaveLength(1);
      signals.emit("SIGTERM");
      // Synchronously: the re-raised default action kills the process before anything async runs.
      expect(signals.kill).toHaveBeenCalledWith(999, "SIGTERM");
      expect(readdirSync(join(one.dir, "simulator"))).toEqual([]);
      expect(await done).toBe(143);
      expect(spawned).toBe(0);
      expect(readdirSync(join(one.dir, "simulator-waiting"))).toEqual([]);
    });

    it("runs a second simulator command only after the first one's child exits, and a heavy one beside it at once", async () => {
      const children: FakeChild[] = [];
      const real = (): LeaseCliDeps =>
        deps({
          leaseOptions: () => lease.opts(),
          acquire: acquireLease,
          leaseStatus: (o) => leaseStatus(o),
          spawn: () => {
            const c = new FakeChild();
            children.push(c);
            return c;
          },
        });
      const args = (argv: string[]): RunArgs => ({ kind: "run", argv, maxWaitSec: 3600 });
      // The fake clock runs past the 90 s heartbeat window while the second command waits; a live child PID is what keeps the first holder live (its heartbeat timer is real).
      lease.alive.add(4321); // every FakeChild has this pid
      const first = runLeased(args(["scripts/ios-unit-tests.sh", "A"]), real());
      await vi.waitFor(() => expect(children).toHaveLength(1));
      const heavy = runLeased(args(["npm", "test"]), real());
      await vi.waitFor(() => expect(children).toHaveLength(2));
      const second = runLeased(args(["xcodebuild", "test", "-destination", SIM]), real());
      lease.clock.onSleep = () => {
        // The second has waited, a full minute and more of the lease's clock, without a child.
        if (lease.clock.sleeps.length === 30) children[0]!.emit("close", 0, null);
      };
      await vi.waitFor(() => expect(children).toHaveLength(3), { timeout: 4000 });
      expect(lease.clock.sleeps.length).toBeGreaterThanOrEqual(30);
      expect(err.some((l) => /waiting \d+s for the simulator slot/.test(l))).toBe(true);
      children[1]!.emit("close", 0, null);
      children[2]!.emit("close", 3, null);
      expect(await Promise.all([first, heavy, second])).toEqual([0, 0, 3]);
      expect(existsSync(join(lease.dir, "simulator")) ? readdirSync(join(lease.dir, "simulator")) : []).toEqual([]);
      expect(readdirSync(join(lease.dir, "holders"))).toEqual([]);
    });
  });
});

describe("status", () => {
  const holder = (over: Partial<HolderInfo> = {}): HolderInfo => ({ id: "1-aa", pid: 11, command: "s1: ios unit tests", cwd: "/w", startedAt: 0, level: "normal", ageSec: 7, ...over });
  const view = (simulator?: LeaseStatus["simulator"]): StatusView =>
    statusView({ leaseStatus: () => ({ level: "normal", capacity: 4, step: 4, signals: null, live: [], ...(simulator && { simulator }) }) }, {} as LeaseOptions);

  it("prints the simulator slot's capacity, holders and waiters, in the shape of the heavy ones", () => {
    const waiting = [{ seq: 4, label: "s2: ios unit tests", gated: true, ready: true, priority: "high" as const }];
    expect(view({ capacity: 1, live: [holder()], waiting }).simulator).toEqual({
      capacity: 1,
      live: [{ pid: 11, command: "s1: ios unit tests", ageSec: 7 }],
      waiting,
    });
  });

  it("prints an idle simulator slot as capacity and no holders", () => {
    expect(view({ capacity: 1, live: [] }).simulator).toEqual({ capacity: 1, live: [] });
  });

  it("leaves the section out when the lease reports none", () => {
    expect(view()).not.toHaveProperty("simulator");
  });

  it("is in runStatus's JSON", () => {
    const out: string[] = [];
    const d = {
      leaseOptions: () => ({ dir: "/lease" }) as LeaseOptions,
      leaseStatus: () => ({ level: "normal" as const, capacity: 4, step: 4, signals: null, live: [], simulator: { capacity: 1, live: [holder()] } }),
      out: (t: string) => out.push(t),
    } as unknown as LeaseCliDeps;
    expect(runStatus(d)).toBe(0);
    expect(JSON.parse(out.join("")).simulator).toEqual({ capacity: 1, live: [{ pid: 11, command: "s1: ios unit tests", ageSec: 7 }] });
  });
});

describe("heavy-queue watch", () => {
  const base: StatusView = { level: "normal", capacity: 4, live: [{ pid: 5, command: "npm test", ageSec: 3 }] };
  const frame = (v: StatusView): string[] => renderQueue(v, { now: new Date("2026-11-23T16:52:13Z"), width: 200, timeZone: "America/Los_Angeles" }).split("\n");

  it("shows the simulator holder and the waiters under plain headings, between the heavy tables and the unowned line", () => {
    const lines = frame({
      ...base,
      simulator: { capacity: 1, live: [{ pid: 11, command: "s1: ios unit tests", ageSec: 75 }], waiting: [{ seq: 4, label: "s2: ios unit tests", gated: true, ready: true, priority: "high" }, { seq: 5, label: "s3: UI tests", gated: false }] },
      unowned: { simulators: 0, claude: 0, others: [] },
    });
    const at = lines.indexOf("SIMULATOR SLOT (1/1)");
    expect(at).toBeGreaterThan(lines.indexOf("WAITING (0)"));
    expect(lines.slice(at + 1, at + 3).join("\n")).toMatch(/PID\s+AGE\s+COMMAND\n\s+11\s+1:15\s+s1: ios unit tests/);
    const waiting = lines.indexOf("SIMULATOR WAITING (2)");
    expect(waiting).toBeGreaterThan(at);
    expect(lines.slice(waiting + 1, waiting + 4).join("\n")).toMatch(/#\s+SEQ\s+PRI\s+WAIT\s+LABEL\n\s+1\s+4\s+high\s+\?\s+s2: ios unit tests\n\s+2\s+5\s+normal\s+\?\s+s3: UI tests/);
    expect(lines.findIndex((l) => l.startsWith("UNOWNED"))).toBeGreaterThan(waiting);
  });

  it("shows a free slot, and no waiting heading when no one waits", () => {
    const lines = frame({ ...base, simulator: { capacity: 1, live: [] } });
    const at = lines.indexOf("SIMULATOR SLOT (0/1)");
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe("  free");
    expect(lines.some((l) => l.startsWith("SIMULATOR WAITING"))).toBe(false);
  });

  it("draws no simulator heading when the view has no simulator section", () => {
    expect(frame(base).some((l) => l.startsWith("SIMULATOR"))).toBe(false);
  });
});
