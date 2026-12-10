import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseHeavyQueueArgs, processWatchDeps, runHeavyQueue } from "../src/cli-heavy-queue.js";
import { StatsCache, type QueueSummary } from "../src/lease-stats.js";
import { acquireLease, type LeaseHandle, type LeaseOptions, type LeaseRefusal } from "../src/lease.js";
import { cliLeaseDeps, runStatus, type LeaseCliDeps } from "../src/lease-run.js";
import { plantHolder, plantTicket, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const FRONT_END = { gated: true, background: true, suspendable: true, uncapped: true };

describe("parseHeavyQueueArgs", () => {
  it.each<[string, string[], unknown]>([
    ["status", ["status"], { kind: "status" }],
    ["stats, defaulting to 24 h", ["stats"], { kind: "stats", sinceMs: 24 * 3_600_000, json: false }],
    ["stats --json", ["stats", "--json"], { kind: "stats", sinceMs: 24 * 3_600_000, json: true }],
    ["stats --since in minutes", ["stats", "--since", "90m"], { kind: "stats", sinceMs: 90 * 60_000, json: false }],
    ["stats --since 1m, the shortest", ["stats", "--since", "1m"], { kind: "stats", sinceMs: 60_000, json: false }],
    ["stats --since in hours, then --json", ["stats", "--since", "6h", "--json"], { kind: "stats", sinceMs: 6 * 3_600_000, json: true }],
    ["stats --json, then --since in days", ["stats", "--json", "--since", "7d"], { kind: "stats", sinceMs: 7 * 86_400_000, json: true }],
    ["stats --since 90d, the longest", ["stats", "--since", "90d"], { kind: "stats", sinceMs: 90 * 86_400_000, json: false }],
    ["--label, then --shell", ["run", "--label", "s: lint", "--shell", "npm run lint && npm test"], { kind: "run", label: "s: lint", jobLabel: "s: lint", shell: "npm run lint && npm test", ...FRONT_END }],
    ["--label, then -- argv", ["run", "--label", "s: t", "--", "npm", "test"], { kind: "run", label: "s: t", jobLabel: "s: t", argv: ["npm", "test"], ...FRONT_END }],
    ["--no-suspend after the label", ["run", "--label", "x", "--no-suspend", "--", "make"], { kind: "run", label: "x", jobLabel: "x", argv: ["make"], noSuspend: true, ...FRONT_END }],
    ["--priority high before --label", ["run", "--priority", "high", "--label", "x", "--", "make"], { kind: "run", label: "x", jobLabel: "x", argv: ["make"], priority: "high", ...FRONT_END }],
    ["--priority high after --label", ["run", "--label", "x", "--priority", "high", "--", "make"], { kind: "run", label: "x", jobLabel: "x", argv: ["make"], priority: "high", ...FRONT_END }],
    ["--priority high between --label and --no-suspend", ["run", "--label", "x", "--priority", "high", "--no-suspend", "--", "make"], { kind: "run", label: "x", jobLabel: "x", argv: ["make"], priority: "high", noSuspend: true, ...FRONT_END }],
    ["--no-suspend before --label", ["run", "--no-suspend", "--label", "x", "--", "make"], { kind: "run", label: "x", jobLabel: "x", argv: ["make"], noSuspend: true, ...FRONT_END }],
    ["--priority high alone, with --shell", ["run", "--priority", "high", "--shell", "npm test"], { kind: "run", label: "unlabelled", shell: "npm test", priority: "high", ...FRONT_END }],
    ["--priority normal", ["run", "--priority", "normal", "--", "make"], { kind: "run", label: "unlabelled", argv: ["make"], ...FRONT_END }],
    ["no label", ["run", "--", "make"], { kind: "run", label: "unlabelled", argv: ["make"], ...FRONT_END }],
    ["--priority after -- belongs to the command", ["run", "--", "make", "--priority", "high"], { kind: "run", label: "unlabelled", argv: ["make", "--priority", "high"], ...FRONT_END }],
    ["a second -- belongs to the command", ["run", "--", "npm", "test", "--", "--bail"], { kind: "run", label: "unlabelled", argv: ["npm", "test", "--", "--bail"], ...FRONT_END }],
  ])("parses %s", (_name, argv, expected) => {
    expect(parseHeavyQueueArgs(argv)).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ["no arguments", []],
    ["an unknown subcommand", ["bogus"]],
    ["run with no command", ["run"]],
    ["nothing after --", ["run", "--"]],
    ["--shell with extra arguments", ["run", "--shell", "a", "b"]],
    ["--shell with no command", ["run", "--shell"]],
    ["--label with no value", ["run", "--label"]],
    ["--priority with no value", ["run", "--priority"]],
    ["--priority with no value before --", ["run", "--priority", "--", "make"]],
    ["an unknown --priority value", ["run", "--priority", "urgent", "--", "make"]],
    ["an empty --priority value", ["run", "--priority", "", "--", "make"]],
    ["a repeated --priority", ["run", "--priority", "high", "--priority", "normal", "--", "make"]],
    ["a repeated --label", ["run", "--label", "a", "--label", "b", "--", "make"]],
    ["a repeated --no-suspend", ["run", "--no-suspend", "--no-suspend", "--", "make"]],
    ["an unknown flag", ["run", "--max-wait", "5", "--", "make"]],
    ["stats --since 0m", ["stats", "--since", "0m"]],
    ["stats --since 0h", ["stats", "--since", "0h"]],
    ["stats --since 91d", ["stats", "--since", "91d"]],
    ["stats --since 2161h, past 90 days", ["stats", "--since", "2161h"]],
    ["stats --since with no unit", ["stats", "--since", "24"]],
    ["stats --since with a word", ["stats", "--since", "soon"]],
    ["stats --since with a fraction", ["stats", "--since", "1.5h"]],
    ["stats --since with a sign", ["stats", "--since", "-1h"]],
    ["stats --since with no value", ["stats", "--since"]],
    ["a repeated stats --since", ["stats", "--since", "1h", "--since", "2h"]],
    ["a repeated stats --json", ["stats", "--json", "--json"]],
    ["an extra stats argument", ["stats", "now"]],
  ])("rejects %s", (_name, argv) => {
    expect(parseHeavyQueueArgs(argv)).toBeUndefined();
  });
});

class FakeChild extends EventEmitter {
  kill = vi.fn(() => true);
  pid = 4321;
}

describe("runHeavyQueue", () => {
  let tmp: string;
  let lease: ScriptedLease;
  let err: string[];
  let out: string[];
  let child: FakeChild;
  let spawned: { file: string; args: string[]; env: NodeJS.ProcessEnv }[];
  let ticks: (() => void)[];
  let cancelled: number;

  const deps = (over: Partial<LeaseCliDeps> = {}, env: NodeJS.ProcessEnv = {}): LeaseCliDeps => ({
    ...cliLeaseDeps((l) => err.push(l), { env }),
    leaseOptions: () => lease.opts(),
    ancestors: () => [],
    spawn: (file, args, o) => (spawned.push({ file, args, env: o.env }), child),
    governor: { every: (fn) => (ticks.push(fn), () => void cancelled++) },
    env,
    cwd: tmp,
    out: (t) => out.push(t),
    signals: Object.assign(new EventEmitter(), { pid: 999, kill: vi.fn() }),
    ...over,
  });
  /** Lets the run get through the lease and spawn, then ends the child. */
  const finishWith = async (code: number): Promise<void> => {
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    child.emit("close", code, null);
  };

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "cli-heavy-queue-"));
    lease = scriptedLease(join(tmp, "lease"));
    err = [];
    out = [];
    spawned = [];
    ticks = [];
    cancelled = 0;
    child = new FakeChild();
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  describe("exit codes", () => {
    it.each(["", "bogus", "run", "run --shell a b"])("exits 2 with the usage on %j and takes no slot", async (line) => {
      expect(await runHeavyQueue(line.split(" ").filter(Boolean), deps())).toBe(2);
      expect(err.join("\n")).toMatch(/usage: heavy-queue run --label/);
      expect(existsSync(lease.dir)).toBe(false);
    });

    it.each([0, 3, 255])("returns the command's exit code %i", async (code) => {
      const done = runHeavyQueue(["run", "--label", "x", "--", "npm", "test"], deps());
      await finishWith(code);
      expect(await done).toBe(code);
    });

    it("builds watch's lease options once and draws their warnings in the frame, never on stderr", async () => {
      let built = 0;
      const d = deps({ leaseOptions: (warn) => (built++, warn?.("lease: ignoring invalid CO_LEASE_SLOTS"), warn?.("lease: ignoring invalid CO_LEASE_SLOTS"), lease.opts()) });
      let seenNotes: readonly string[] = [];
      let reads = 0;
      const code = await runHeavyQueue(["watch"], d, (_d, _opts, notes) => ({
        status: () => (reads++, { level: "normal", capacity: 1, live: [] }),
        now: () => new Date(0),
        every: (fn) => (fn(), fn(), () => {}),
        write: () => {},
        isTTY: false,
        columns: () => 80,
        rows: () => 24,
        notes: () => (seenNotes = notes(), seenNotes),
        onStop: (fn) => (queueMicrotask(fn), () => {}),
      }));
      expect(code).toBe(0);
      expect(reads).toBe(3);
      expect(built).toBe(1);
      expect(seenNotes).toEqual(["lease: ignoring invalid CO_LEASE_SLOTS"]);
      expect(err).toEqual([]);
    });

    it("exits 74 on disk full and 78 on a misconfigured lease, and never 75", async () => {
      const refuse = (r: LeaseRefusal) => deps({ acquire: (async () => r) as unknown as typeof acquireLease });
      const full: LeaseRefusal = { refused: "disk-full", waitedMs: 0, level: "normal", live: 0, code: "ENOSPC" };
      expect(await runHeavyQueue(["run", "--", "make"], refuse(full))).toBe(74);
      const bad = deps({ leaseOptions: () => { throw new Error("CO_LEASE_DIR must be absolute"); } });
      expect(await runHeavyQueue(["run", "--", "make"], bad)).toBe(78);
      expect(await runHeavyQueue(["status"], bad)).toBe(78);
      expect(await runHeavyQueue(["watch"], bad)).toBe(78);
    });
  });

  describe("parity with heavy-queue", () => {
    it("runs under nice -n 10 in its own group", async () => {
      const done = runHeavyQueue(["run", "--label", "x", "--shell", "npm test"], deps());
      await finishWith(0);
      await done;
      expect(spawned[0]).toMatchObject({ file: "/usr/bin/nice", args: ["-n", "10", "/bin/sh", "-c", "npm test"] });
    });

    it("gates the ticket, marks the holder suspendable and schedules the governor tick", async () => {
      const metas: unknown[] = [];
      const acquire = (async (o: LeaseOptions, m: unknown, w: { maxWaitMs?: number }) => (metas.push([m, w.maxWaitMs]), acquireLease(o, m as never, w))) as typeof acquireLease;
      const done = runHeavyQueue(["run", "--label", "x", "--", "sleep", "100"], deps({ acquire }));
      await finishWith(0);
      await done;
      expect(metas[0]).toMatchObject([{ label: "x", gated: true, suspendable: true }, undefined]);
      expect(ticks).toHaveLength(1);
      expect(cancelled).toBe(1);
    });

    it.each<[string, string[], NodeJS.ProcessEnv]>([
      ["--no-suspend", ["run", "--no-suspend", "--", "sleep", "100"], {}],
      ["HEAVY_QUEUE_NO_SUSPEND=1", ["run", "--", "sleep", "100"], { HEAVY_QUEUE_NO_SUSPEND: "1" }],
      ["a never-suspend command", ["run", "--", "docker", "build", "."], {}],
    ])("does not mark the holder suspendable under %s", async (_n, argv, env) => {
      const metas: Record<string, unknown>[] = [];
      const acquire = (async (o: LeaseOptions, m: Record<string, unknown>, w: never) => (metas.push(m), acquireLease(o, m as never, w))) as unknown as typeof acquireLease;
      const done = runHeavyQueue(argv, deps({ acquire }, env));
      await finishWith(0);
      await done;
      expect(metas[0]).not.toHaveProperty("suspendable", true);
      expect(ticks).toEqual([]);
    });

    describe("--priority high", () => {
      let spawnOpts: { detached?: boolean }[];
      const runHigh = async (argv: string[], env: NodeJS.ProcessEnv = {}): Promise<Record<string, unknown>> => {
        const metas: Record<string, unknown>[] = [];
        const acquire = (async (o: LeaseOptions, m: Record<string, unknown>, w: never) => (metas.push(m), acquireLease(o, m as never, w))) as unknown as typeof acquireLease;
        const done = runHeavyQueue(argv, deps({ acquire, spawn: (file, args, o) => (spawned.push({ file, args, env: o.env }), spawnOpts.push(o), child) }, env));
        await finishWith(0);
        await done;
        return metas[0]!;
      };
      beforeEach(() => {
        spawnOpts = [];
      });

      it.each<[string, string[], string[]]>([
        ["--shell", ["run", "--priority", "high", "--shell", "npm test"], ["/bin/sh", "-c", "npm test"]],
        ["-- argv", ["run", "--priority", "high", "--", "npm", "test"], ["npm", "test"]],
      ])("spawns %s under nice -n 10 like a normal run, in its own group", async (_n, argv, command) => {
        await runHigh(argv);
        expect(spawned[0]).toMatchObject({ file: "/usr/bin/nice", args: ["-n", "10", ...command] });
        expect(spawnOpts[0]).toMatchObject({ detached: true });
      });

      it("still records the child's group, so signals reach it", async () => {
        const setChildPid = vi.fn();
        const acquire = (async (o: LeaseOptions, m: never, w: never) => {
          const got = (await acquireLease(o, m, w)) as LeaseHandle;
          return { ...got, setChildPid, childEnv: () => got.childEnv(), release: (x?: never) => got.release(x) };
        }) as unknown as typeof acquireLease;
        const done = runHeavyQueue(["run", "--priority", "high", "--", "make"], deps({ acquire }));
        await finishWith(0);
        await done;
        expect(setChildPid).toHaveBeenCalledExactlyOnceWith(4321, 4321);
      });

      it("records the priority on the holder meta, gated, and is never suspendable: no governor tick", async () => {
        const meta = await runHigh(["run", "--priority", "high", "--", "sleep", "100"]);
        expect(meta).toMatchObject({ priority: "high", gated: true });
        expect(meta.suspendable).toBeFalsy();
        expect(ticks).toEqual([]);
      });

      it("leaves a normal run as it was: nice -n 10, suspendable and no priority in the meta", async () => {
        const meta = await runHigh(["run", "--priority", "normal", "--", "sleep", "100"]);
        expect(spawned[0]).toMatchObject({ file: "/usr/bin/nice", args: ["-n", "10", "sleep", "100"] });
        expect(meta).not.toHaveProperty("priority");
        expect(meta).toMatchObject({ suspendable: true });
        expect(ticks).toHaveLength(1);
      });
    });

    it("ignores CO_LEASE_MAX_WAIT, HEAVY_QUEUE_STATE and HEAVY_QUEUE_METRICS", async () => {
      const waits: unknown[] = [];
      const acquire = (async (o: LeaseOptions, m: never, w: { maxWaitMs?: number }) => (waits.push(w.maxWaitMs), acquireLease(o, m, w))) as typeof acquireLease;
      const env = { CO_LEASE_MAX_WAIT: "5", HEAVY_QUEUE_STATE: join(tmp, "state"), HEAVY_QUEUE_METRICS: join(tmp, "metrics") };
      const done = runHeavyQueue(["run", "--", "make"], deps({ acquire }, env));
      await finishWith(0);
      await done;
      expect(waits).toEqual([undefined]);
      expect(err.join("\n")).not.toMatch(/CO_LEASE_MAX_WAIT/);
      expect(existsSync(join(tmp, "state")) || existsSync(join(tmp, "metrics"))).toBe(false);
    });
  });

  describe("waiting", () => {
    it("waits past 100 s in one line, holding no slot, and then runs the command", async () => {
      plantHolder(lease, "other", { pid: 4242 });
      lease.alive.add(4242);
      const seen: { tickets: string[]; holders: string[] }[] = [];
      lease.clock.onSleep = () => {
        seen.push({ tickets: readdirSync(join(lease.dir, "waiting")), holders: readdirSync(join(lease.dir, "holders")) });
        // Beat the planted holder's heartbeat until 250 s have passed, then release its slot.
        const file = join(lease.dir, "holders", "other.json");
        if (lease.clock.ms - start > 250_000) rmSync(file);
        else utimesSync(file, lease.clock.ms / 1000, lease.clock.ms / 1000);
      };
      const start = lease.clock.ms;
      const done = runHeavyQueue(["run", "--label", "x", "--", "make"], deps());
      await vi.waitFor(() => expect(spawned).toHaveLength(1), { timeout: 5000 });
      child.emit("close", 0, null);
      expect(await done).toBe(0);
      expect(lease.clock.ms - start).toBeGreaterThan(100_000);
      expect(seen.length).toBeGreaterThan(1);
      for (const s of seen.slice(0, -1)) expect(s).toEqual({ tickets: [expect.stringMatching(/\.json$/)], holders: ["other.json"] });
      expect(err.filter((l) => l.startsWith("lease: waiting"))).not.toEqual([]);
    });
  });

  describe("the job label (issue #356)", () => {
    /** Runs `argv` to completion, reading the holder record of the class at the moment the command spawns. */
    const runRecording = async (argv: string[], sub: string): Promise<{ record: Record<string, unknown> }> => {
      let record: Record<string, unknown> | undefined;
      const spawn: LeaseCliDeps["spawn"] = (file, args, o) => {
        spawned.push({ file, args, env: o.env });
        const [name] = readdirSync(join(lease.dir, sub));
        record = JSON.parse(readFileSync(join(lease.dir, sub, name!), "utf8")) as Record<string, unknown>;
        return child;
      };
      const done = runHeavyQueue(argv, deps({ spawn }));
      await vi.waitFor(() => expect(record).toBeDefined());
      child.emit("close", 0, null);
      await done;
      return { record: record! };
    };
    const jobEvents = (type: string, cls: string) => lease.events.filter((e) => e.type === type && e.class === cls);

    it("keeps `unlabelled` as the holder's command and records no label, on the record or on either event, without --label", async () => {
      const { record } = await runRecording(["run", "--", "true"], "holders");
      expect(record).toMatchObject({ command: "unlabelled", label: null });
      for (const e of [...jobEvents("acquire", "heavy"), ...jobEvents("release", "heavy")]) {
        expect(e).toMatchObject({ priority: "normal" });
        expect(e).not.toHaveProperty("label");
      }
      expect(jobEvents("acquire", "heavy")).toHaveLength(1);
      expect(jobEvents("release", "heavy")).toHaveLength(1);
    });

    it("records the given label on the record and on both events", async () => {
      const { record } = await runRecording(["run", "--label", "x: y", "--", "true"], "holders");
      expect(record).toMatchObject({ command: "x: y", label: "x: y" });
      expect(jobEvents("acquire", "heavy")).toEqual([expect.objectContaining({ label: "x: y", priority: "normal" })]);
      expect(jobEvents("release", "heavy")).toEqual([expect.objectContaining({ label: "x: y", priority: "normal" })]);
    });

    it("records a high priority beside the label", async () => {
      await runRecording(["run", "--label", "x: y", "--priority", "high", "--", "true"], "holders");
      expect(jobEvents("acquire", "heavy")).toEqual([expect.objectContaining({ label: "x: y", priority: "high" })]);
    });

    it("carries the label of a simulator command on its simulator-class events and record", async () => {
      const { record } = await runRecording(["run", "--label", "app: ui", "--shell", "xcrun simctl boot iPhone"], "simulator");
      expect(record).toMatchObject({ label: "app: ui" });
      expect(jobEvents("acquire", "simulator")).toEqual([expect.objectContaining({ label: "app: ui", priority: "normal" })]);
      expect(jobEvents("release", "simulator")).toEqual([expect.objectContaining({ label: "app: ui", priority: "normal" })]);
    });
  });

  describe("stats", () => {
    const planted = (): void => {
      mkdirSync(lease.dir, { mode: 0o700 });
      const ts = (agoMs: number): string => new Date(lease.clock.now() - agoMs).toISOString();
      const lines = [
        { ts: ts(3_600_000), type: "acquire", id: "a", waitedMs: 5000, level: "normal", step: 4, live: 0, capacity: 1, priority: "normal", label: "api: build" },
        { ts: ts(1_800_000), type: "release", id: "a", heldMs: 600_000, priority: "normal", label: "api: build" },
        { ts: ts(30 * 3_600_000), type: "acquire", id: "old", waitedMs: 0, level: "normal", step: 4, live: 0, capacity: 1, priority: "normal" },
      ];
      writeFileSync(join(lease.dir, "events.jsonl"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""));
    };

    it("prints the figures as JSON over the last 24 hours with --json, and exits 0 (issue #358)", async () => {
      planted();
      expect(await runHeavyQueue(["stats", "--json"], deps())).toBe(0);
      const s = JSON.parse(out.join(""));
      expect(s.window).toMatchObject({ since: new Date(lease.clock.now() - 86_400_000).toISOString(), until: new Date(lease.clock.now()).toISOString(), skippedLines: 0 });
      expect(s).toMatchObject({ started: 1, waits: { all: { started: 1, medianSec: 5 } }, hours: { held: 0.17 } });
      expect(s.owners).toEqual([expect.objectContaining({ owner: "api", jobs: 1 })]);
    });

    it("reads --since as the window's start", async () => {
      planted();
      expect(await runHeavyQueue(["stats", "--json", "--since", "45m"], deps())).toBe(0);
      const s = JSON.parse(out.join(""));
      expect(s.window.since).toBe(new Date(lease.clock.now() - 45 * 60_000).toISOString());
      expect(s.started).toBe(0);
    });

    it("prints the tables without --json", async () => {
      planted();
      expect(await runHeavyQueue(["stats"], deps())).toBe(0);
      expect(out.join("")).toMatch(/^heavy queue stats {2}last 24 h {2}/);
      expect(out.join("")).toMatch(/^WAITS \(jobs started in the window\)$/m);
      expect(out.join("")).toMatch(/^SUSPENSIONS {2}0 \(0 jobs\)$/m);
    });

    it("writes nothing: no directory for a missing lease, and no record beside the log for a present one", async () => {
      expect(await runHeavyQueue(["stats", "--json"], deps())).toBe(0);
      expect(JSON.parse(out.join("")).started).toBe(0);
      expect(existsSync(lease.dir)).toBe(false);
      planted();
      expect(await runHeavyQueue(["stats"], deps())).toBe(0);
      expect(readdirSync(lease.dir)).toEqual(["events.jsonl"]);
    });

    it("counts a live holder and a waiting ticket from the lease's own status", async () => {
      planted();
      plantHolder(lease, "h", { pid: 4242, command: "make", label: "app: gate" });
      lease.alive.add(4242);
      plantTicket(lease, "w", 3, { label: "cmd", gated: true, ready: false, waitedMs: 10_000 }, { ageMs: 2_000 });
      expect(await runHeavyQueue(["stats", "--json"], deps())).toBe(0);
      const s = JSON.parse(out.join(""));
      expect(s.hours.heldStillRunning).toBe(1);
      expect(s.waitingNow).toEqual({ count: 1, longestSec: 12 });
    });

    it("exits 2 with the usage, naming stats, and 78 on a misconfigured lease", async () => {
      expect(await runHeavyQueue(["stats", "--since", "0h"], deps())).toBe(2);
      expect(err.join("\n")).toContain("heavy-queue stats [--since <duration>] [--json]");
      expect(await runHeavyQueue(["stats"], deps({ leaseOptions: () => { throw new Error("CO_LEASE_DIR must be absolute"); } }))).toBe(78);
    });
  });

  describe("status's 24 hour summary", () => {
    const SUMMARY: QueueSummary = { since: "2026-12-08T20:00:00.000Z", started: 3, over60s: 1, medianWaitSec: 0, p90WaitSec: 70, maxWaitSec: 70, waitedHours: 0.1, heldHours: 0.5, waitedToHeld: 0.2, suspensions: 0, timeouts: 0, unattributed: 0 };

    it("prints stats when the summary reads (issue #359)", async () => {
      expect(await runHeavyQueue(["status"], deps({ queueSummary: () => SUMMARY }))).toBe(0);
      expect(JSON.parse(out.join("")).stats).toEqual(SUMMARY);
    });

    it("prints statsError and no stats when the summary throws, and still exits 0", async () => {
      const queueSummary = (): QueueSummary => {
        throw new Error("EIO");
      };
      expect(await runHeavyQueue(["status"], deps({ queueSummary }))).toBe(0);
      const printed = JSON.parse(out.join(""));
      expect(printed.statsError).toBe(true);
      expect(printed).not.toHaveProperty("stats");
    });

    it("prints neither key with no summary dependency", async () => {
      expect(await runHeavyQueue(["status"], deps({ queueSummary: undefined }))).toBe(0);
      const printed = JSON.parse(out.join(""));
      expect(printed).not.toHaveProperty("stats");
      expect(printed).not.toHaveProperty("statsError");
    });

    it("reads the log of the lease directory the status reads, in the default dependencies", async () => {
      mkdirSync(lease.dir, { mode: 0o700 });
      const ts = new Date(Date.now() - 600_000).toISOString();
      writeFileSync(join(lease.dir, "events.jsonl"), `${JSON.stringify({ ts, type: "acquire", id: "a", waitedMs: 2000, level: "normal", step: 4, live: 0, capacity: 1, priority: "normal" })}\n`);
      expect(await runHeavyQueue(["status"], deps())).toBe(0);
      expect(JSON.parse(out.join("")).stats).toMatchObject({ started: 1, medianWaitSec: 2, unattributed: 0 });
    });

    it("computes once for 15 watch frames 2 s apart, again at 30 s, and nothing else computes", () => {
      let now = 0;
      let computes = 0;
      const cache = new StatsCache(() => (computes++, SUMMARY), () => now);
      const d = deps({ queueSummary: (opts, status) => cache.get(opts, status) });
      const watch = processWatchDeps(d, lease.opts(), () => []);
      for (let t = 0; t < 30_000; t += 2_000) {
        now = t;
        expect(watch.status().stats).toEqual(SUMMARY);
      }
      expect(computes).toBe(1);
      now = 30_000;
      watch.status();
      expect(computes).toBe(2);
    });
  });

  describe("status", () => {
    it("prints what the lease's status prints, and no more", async () => {
      plantHolder(lease, "a", { pid: 4242, command: "make", suspended: true });
      lease.alive.add(4242);
      const d = deps();
      expect(await runHeavyQueue(["status"], d)).toBe(0);
      const viaFrontEnd = out.join("");
      out.length = 0;
      expect(runStatus(d)).toBe(0);
      expect(viaFrontEnd).toBe(out.join(""));
      expect(JSON.parse(viaFrontEnd).live).toEqual([expect.objectContaining({ command: "make", suspended: true })]);
    });

    it("includes each waiting ticket's wait so far as waitedSec", async () => {
      plantTicket(lease, "w", 3, { label: "api: gate", gated: true, ready: true, waitedMs: 30_000 }, { ageMs: 4_000 });
      expect(await runHeavyQueue(["status"], deps())).toBe(0);
      expect(JSON.parse(out.join("")).waiting).toEqual([{ seq: 3, label: "api: gate", gated: true, ready: true, waitedSec: 34 }]);
    });
  });
});

describe("package bin", () => {
  const read = (f: string) => JSON.parse(readFileSync(new URL(`../${f}`, import.meta.url), "utf8"));

  it("declares claude-orchestrator-heavy-queue, and package-lock.json's root bin agrees", () => {
    expect(read("package.json").bin["claude-orchestrator-heavy-queue"]).toBe("dist/src/cli-heavy-queue.js");
    expect(read("package-lock.json").packages[""].bin).toEqual(read("package.json").bin);
  });
});
