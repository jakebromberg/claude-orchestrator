import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireLease,
  cpuBusy,
  GATE_CPU_WINDOW_MS,
  GATE_SETTLE_MS,
  RESUMED_MIN_RUN_MS,
  resumeOldest,
  SUSPEND_MIN_STOP_MS,
  suspendNewest,
  tryAcquireLease,
  type CpuTicks,
  type HolderMeta,
  type LeaseHandle,
  type LeaseOptions,
} from "../src/lease.js";
import { writeSuspension } from "../src/suspensions.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantCpu, plantHolder, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

const SECOND = 1000;
const WIDE = { heavyCeiling: 8, heavyWarning: 8 };
const TICKS = { idle: 1, total: 10 };

it("names the damping times the issue asked for: 90 s stopped, 60 s running after a resume, a 30 s CPU window and a 45 s settle", () => {
  expect([SUSPEND_MIN_STOP_MS, RESUMED_MIN_RUN_MS, GATE_CPU_WINDOW_MS, GATE_SETTLE_MS]).toEqual([90_000, 60_000, 30_000, 45_000]);
});

/** The control loops of the heavy lease are damped: a stopped holder stays stopped for a while, a resumed one runs for a while, and the CPU gate reads a window and settles after each start. */
describe("suspend and resume hysteresis", () => {
  let dir: string;
  let lease: ScriptedLease;
  let handles: Record<string, LeaseHandle>;
  let stop: ReturnType<typeof vi.fn>;
  let cont: ReturnType<typeof vi.fn>;
  const pgid = { a: 9001, b: 9002, c: 9003 };
  const opts = (over: Partial<LeaseOptions> = {}): LeaseOptions =>
    lease.opts({
      policy: WIDE,
      cpuTimes: () => TICKS,
      headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", freePct: 60 } }),
      ...over,
    });
  const advance = (ms: number): void => void (lease.clock.ms += ms);
  const beat = (): void => readdirSync(join(dir, "holders")).forEach((f) => utimesSync(join(dir, "holders", f), lease.clock.ms / 1000, lease.clock.ms / 1000));
  const suspendC = (over: Partial<LeaseOptions> = {}): boolean => suspendNewest(opts(over), handles.c!, pgid.c, "sleep 100", stop);
  const resumeC = (over: Partial<LeaseOptions> = {}) => resumeOldest(opts(over), handles.c!, pgid.c, cont);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-control-"));
    lease = scriptedLease(dir);
    stop = vi.fn(() => true);
    cont = vi.fn(() => true);
    handles = {};
    for (const name of ["a", "b", "c"] as const) {
      handles[name] = tryAcquireLease(opts(), { command: `job ${name}`, cwd: "/w", suspendable: true })!;
      advance(5 * SECOND);
    }
    advance(30 * SECOND);
    plantCpu(lease, 0.97, TICKS);
  });
  afterEach(() => {
    for (const h of Object.values(handles)) h.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it("holds a suspended holder for the minimum stop, then resumes it once the machine has recovered", () => {
    expect(suspendC()).toBe(true);
    advance(SUSPEND_MIN_STOP_MS - SECOND);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC()).toBeUndefined();
    expect(cont).not.toHaveBeenCalled();
    advance(SECOND);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC()).toBe("resumed");
    expect(cont).toHaveBeenCalledTimes(1);
  });

  it.each<[name: string, at: (now: number) => string, resumes: boolean]>([
    ["suspended just now", (now) => new Date(now).toISOString(), false],
    ["suspended exactly the minimum stop ago", (now) => new Date(now - SUSPEND_MIN_STOP_MS).toISOString(), true],
    ["suspended a minute past the minimum stop ago", (now) => new Date(now - SUSPEND_MIN_STOP_MS - 60 * SECOND).toISOString(), true],
    ["a record dated an hour in the future, read as elapsed like a future mark", (now) => new Date(now + 3_600_000).toISOString(), true],
  ])("reads a lease record's own `at` for the stop: %s", (_name, at, resumes) => {
    handles.c!.setSuspended!(true);
    writeSuspension(dir, { pgid: pgid.c, by: "lease", reason: "CPU 97% busy", at: at(lease.clock.ms), remindAt: "2099-01-01T00:00:00.000Z", leader: "sleep 100" });
    plantCpu(lease, 0.1, TICKS);
    beat();
    expect(resumeC()).toBe(resumes ? "resumed" : undefined);
  });

  describe("a lone suspended holder (issue #346 review)", () => {
    /** The other two holders exit: stopping the one left relieves no leased load, and a stopped holder with nothing else running would hold the whole line. */
    const loneSuspended = (): void => {
      expect(suspendC()).toBe(true);
      handles.a!.release();
      handles.b!.release();
      advance(SECOND);
      beat();
    };

    it.each<[name: string, busy: number]>([["CPU 0.85, above the resume threshold", 0.85], ["CPU 0.99", 0.99]])("resumes at once, whatever the minimum stop and the CPU: %s", (_name, busy) => {
      loneSuspended();
      plantCpu(lease, busy, TICKS);
      expect(resumeC()).toBe("resumed");
      expect(cont).toHaveBeenCalledTimes(1);
    });

    it("resumes with no CPU reading at all", () => {
      loneSuspended();
      plantCpu(lease, null, TICKS);
      expect(resumeC()).toBe("resumed");
    });

    it("keeps the memory test: free memory at the reserve holds it", () => {
      loneSuspended();
      plantCpu(lease, 0.85, TICKS);
      const lowFree = scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", freePct: 10 } });
      expect(resumeC({ headroom: lowFree })).toBeUndefined();
    });

    it("still waits for the minimum stop and the CPU while another holder runs", () => {
      expect(suspendC()).toBe(true);
      advance(SECOND);
      beat();
      plantCpu(lease, 0.85, TICKS);
      expect(resumeC()).toBeUndefined();
    });
  });

  it.each<[name: string, reason: string, resumes: boolean]>([
    ["a CPU stop", "CPU 97% busy", false],
    ["a memory stop, which frees no memory and so is not held for the pager", "12% memory free", true],
    ["a step 0 stop", "step 0", true],
    ["a stop for CPU and memory together", "CPU 97% busy, 10% memory free", false],
    ["a reason it does not recognize, which keeps the stop", "planted", false],
  ])("holds the minimum stop only for what it was meant for: %s", (_name, reason, resumes) => {
    handles.c!.setSuspended!(true);
    writeSuspension(dir, { pgid: pgid.c, by: "lease", reason, at: new Date(lease.clock.ms).toISOString(), remindAt: "2099-01-01T00:00:00.000Z", leader: "sleep 100" });
    advance(SECOND);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC()).toBe(resumes ? "resumed" : undefined);
  });

  it("clears the mark of a group the owner resumed at once, whatever the stop so far", () => {
    handles.c!.setSuspended!(true);
    expect(resumeC()).toBe("cleared");
  });

  it.each<[name: string, busy: number, resumes: boolean]>([
    ["0.79, under the resume threshold", 0.79, true],
    ["0.80, at it", 0.8, false],
    ["0.89, which the gate would admit on but a stopped holder waits out", 0.89, false],
  ])("resumes only below CPU 0.80: %s", (_name, busy, resumes) => {
    expect(suspendC()).toBe(true);
    advance(SUSPEND_MIN_STOP_MS);
    beat();
    plantCpu(lease, busy, TICKS);
    expect(resumeC()).toBe(resumes ? "resumed" : undefined);
  });

  it.each<[name: string, afterResume: number, suspends: boolean]>([
    ["59 s after the resume", RESUMED_MIN_RUN_MS - SECOND, false],
    ["60 s after the resume", RESUMED_MIN_RUN_MS, true],
  ])("does not suspend a resumed holder again: %s", (_name, afterResume, suspends) => {
    expect(suspendC()).toBe(true);
    advance(SUSPEND_MIN_STOP_MS);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC()).toBe("resumed");
    advance(afterResume);
    beat();
    plantCpu(lease, 0.97, TICKS);
    expect(suspendC()).toBe(suspends);
  });

  it("keeps the 20 s minimum run for a holder that was never suspended", () => {
    advance(-20 * SECOND); // c is 15 s old
    plantCpu(lease, 0.97, TICKS);
    expect(suspendC()).toBe(false);
    advance(5 * SECOND);
    plantCpu(lease, 0.97, TICKS);
    expect(suspendC()).toBe(true);
  });

  it("takes the stop and run times from LeaseOptions.control when it names them", () => {
    expect(suspendC()).toBe(true);
    advance(10 * SECOND);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC({ control: { minStopMs: 10 * SECOND } })).toBe("resumed");
    advance(10 * SECOND);
    beat();
    plantCpu(lease, 0.97, TICKS);
    expect(suspendC({ control: { resumedMinRunMs: 10 * SECOND } })).toBe(true);
  });

  it.each<[name: string, value: number]>([["a negative", -1], ["not a number", Number.NaN], ["infinite", Number.POSITIVE_INFINITY]])("reads a control timing that is %s as its default", (_name, value) => {
    expect(suspendC()).toBe(true);
    advance(SECOND);
    beat();
    plantCpu(lease, 0.1, TICKS);
    // An unusable minStopMs must not turn the stop off (negative), nor hold the group for good (infinite): the default 90 s rule is the one in force.
    expect(resumeC({ control: { minStopMs: value } })).toBeUndefined();
    advance(SUSPEND_MIN_STOP_MS);
    beat();
    plantCpu(lease, 0.1, TICKS);
    expect(resumeC({ control: { minStopMs: value } })).toBe("resumed");
  });

  it("flaps at most once per stop plus run time when the CPU follows the holder's own state", () => {
    const suspendedAt: number[] = [];
    const stops: number[] = [];
    let stoppedAt: number | undefined;
    for (let elapsed = 0; elapsed < 10 * 60 * SECOND; elapsed += 2 * SECOND) {
      advance(2 * SECOND);
      beat();
      // Stopping the holder frees the machine; running it saturates the machine again.
      plantCpu(lease, stoppedAt === undefined ? 0.97 : 0.3, TICKS);
      if (stoppedAt !== undefined) {
        if (resumeC() === "resumed") {
          stops.push(lease.clock.ms - stoppedAt);
          stoppedAt = undefined;
        }
      } else if (suspendC()) {
        stoppedAt = lease.clock.ms;
        suspendedAt.push(lease.clock.ms);
      }
    }
    expect(suspendedAt.length).toBeGreaterThanOrEqual(2);
    expect(stops.every((s) => s >= SUSPEND_MIN_STOP_MS)).toBe(true);
    const gaps = suspendedAt.slice(1).map((t, i) => t - suspendedAt[i]!);
    expect(gaps.every((g) => g >= SUSPEND_MIN_STOP_MS + RESUMED_MIN_RUN_MS)).toBe(true);
    expect(suspendedAt.length).toBeLessThanOrEqual(4);
  });
});

/** A CPU whose busy share follows `busyAt(ms since the start)`: the cumulative tick counters integrate it in 100 ms steps. */
function scriptedCpu(lease: ScriptedLease, busyAt: (sinceStartMs: number) => number): () => CpuTicks {
  const start = lease.clock.ms;
  let last = start;
  let idle = 0;
  let total = 1_000;
  return () => {
    for (let t = last; t < lease.clock.ms; t += 100) {
      total += 100;
      idle += 100 * (1 - busyAt(t - start));
    }
    last = lease.clock.ms;
    return { idle, total };
  };
}

describe("the CPU gate", () => {
  let tmp: string;
  let lease: ScriptedLease;
  const gated: HolderMeta = { command: "queued", cwd: "/w", weight: 2 ** 30, gated: true };

  /**
   * Polls a gated head of line every 3 s for `forMs`, each poll a fresh waiter (so none waits behind another), with one live holder planted so the
   * no-wedge rule stays out of it and room for all (a ceiling of 8). Returns the lease clock, in ms since the start, of every admission.
   */
  async function poll(busyAt: (sinceStartMs: number) => number, forMs: number, over: Partial<LeaseOptions> = {}): Promise<number[]> {
    const start = lease.clock.ms;
    const o = lease.opts({
      policy: WIDE,
      cpuTimes: scriptedCpu(lease, busyAt),
      headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", memsizeBytes: 256 * 2 ** 30, freePct: 100 } }),
      pollMs: 3_000,
      ...over,
    });
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    plantHolder(lease, "4242-live", { weight: 2 ** 30 });
    const admitted: number[] = [];
    const held: LeaseHandle[] = [];
    while (lease.clock.ms - start < forMs) {
      lease.clock.ms += 3_000;
      readdirSync(join(lease.dir, "holders")).forEach((f) => utimesSync(join(lease.dir, "holders", f), lease.clock.ms / 1000, lease.clock.ms / 1000));
      const r = await acquireLease(o, gated, { maxWaitMs: 0 });
      if ("leased" in r) {
        admitted.push(lease.clock.ms - start);
        held.push(r as LeaseHandle);
      }
    }
    for (const h of held) h.release();
    return admitted;
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-gate-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: WIDE, alive: [process.pid, 4242] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it("admits at most one gated ticket per settle time when the CPU dips once", async () => {
    // Saturated for 30 s, then idle for a minute (a dip longer than the settle time), then saturated again.
    const admitted = await poll((t) => (t >= 30 * SECOND && t < 90 * SECOND ? 0.2 : 0.97), 120 * SECOND);
    expect(admitted.length).toBeGreaterThanOrEqual(1);
    expect(admitted.length).toBeLessThanOrEqual(2);
    expect(admitted.slice(1).every((t, i) => t - admitted[i]! >= GATE_SETTLE_MS)).toBe(true);
  });

  it("stays shut through a dip shorter than the averaging window", async () => {
    // One poll interval at 0.6 inside a saturated 0.97: the window average stays above 0.90 (0.97 less 3/30 of the 0.37 dip).
    expect(GATE_CPU_WINDOW_MS).toBeGreaterThanOrEqual(30 * SECOND);
    const admitted = await poll((t) => (t >= 30 * SECOND && t < 33 * SECOND ? 0.6 : 0.97), 90 * SECOND);
    expect(admitted).toEqual([]);
  });

  it("opens once the window average is under the limit, and not before the window shows it", async () => {
    // Idle from the start: the first poll has no history, the next has one interval of it.
    const admitted = await poll(() => 0.1, 30 * SECOND);
    expect(admitted[0]).toBeGreaterThanOrEqual(3 * SECOND);
    expect(admitted[0]).toBeLessThanOrEqual(9 * SECOND);
  });

  it("reads the average over LeaseOptions.control's window: a longer one lags further behind a machine that went idle", async () => {
    const busyAt = (t: number): number => (t < 90 * SECOND ? 0.97 : 0.2);
    const first = async (over: Partial<LeaseOptions>): Promise<number | undefined> => {
      const t = await poll(busyAt, 150 * SECOND, over);
      return t[0];
    };
    const short = await first({});
    // A fresh lease directory for the second run: the first one left its samples and its admission mark.
    lease = scriptedLease(join(tmp, "lease2"), { policy: WIDE, alive: [process.pid, 4242] });
    const long = await first({ control: { cpuWindowMs: 120 * SECOND } });
    expect(short).toBeDefined();
    expect(long).toBeDefined();
    expect(long! - short!).toBeGreaterThanOrEqual(3 * SECOND);
  });

  it("takes the window and the settle time from LeaseOptions.control when it names them", async () => {
    const admitted = await poll(() => 0.1, 60 * SECOND, { control: { settleMs: 6 * SECOND, cpuWindowMs: 6 * SECOND } });
    expect(admitted.length).toBeGreaterThanOrEqual(5);
  });

  it("keeps the window's samples in cpu.json beside the short reading, and the suspender's short reads leave them", async () => {
    await poll(() => 0.1, 30 * SECOND);
    const file = join(lease.dir, "cpu.json");
    const { samples } = JSON.parse(readFileSync(file, "utf8"));
    expect(samples.length).toBeGreaterThan(3);
    // The suspender's call: no window, so it carries the samples over as found.
    cpuBusy(lease.opts({ cpuTimes: () => ({ idle: 1e12, total: 2e12 }) }), lease.clock.ms + 3 * SECOND);
    expect(JSON.parse(readFileSync(file, "utf8")).samples).toEqual(samples);
  });

  describe("a window sample that cannot be trusted", () => {
    const now = (): number => lease.clock.ms;
    const current = { idle: 50_000, total: 100_000 };
    /** A short reading of 0.97 a second old, and a good sample 25 s ago from which the window average is 0.2; `bad` goes before it. */
    const plant = (bad: { at: number; ticks: CpuTicks }): void => {
      mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
      const good = { at: now() - 25 * SECOND, ticks: { idle: current.idle - 800, total: current.total - 1_000 } };
      writeFileSync(join(lease.dir, "cpu.json"), JSON.stringify({ at: now() - SECOND, ticks: current, busy: 0.97, samples: [bad, good] }));
      plantHolder(lease, "4242-live", { weight: 2 ** 30 });
    };
    const gate = async (over: Partial<LeaseOptions> = {}): Promise<boolean> => {
      const r = await acquireLease(lease.opts({ policy: WIDE, cpuTimes: () => current, ...over, headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", memsizeBytes: 256 * 2 ** 30, freePct: 100 } }) }), gated, { maxWaitMs: 0 });
      if ("leased" in r) (r as LeaseHandle).release();
      return "leased" in r;
    };

    it("admits on the window average when every sample is sound (the control for the rows below)", async () => {
      plant({ at: now() - 28 * SECOND, ticks: { idle: current.idle - 2_000, total: current.total - 3_000 } });
      expect(await gate()).toBe(true);
    });

    /** A planted short reading of 0.97 a second old, with `samples` given as [age in ms, idle behind the current counters, total behind them]. */
    const plantSamples = (samples: [number, number, number][]): void => {
      mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
      writeFileSync(join(lease.dir, "cpu.json"), JSON.stringify({ at: now() - SECOND, ticks: current, busy: 0.97, samples: samples.map(([age, idle, total]) => ({ at: now() - age, ticks: { idle: current.idle - idle, total: current.total - total } })) }));
      plantHolder(lease, "4242-live", { weight: 2 ** 30 });
    };

    it("reads the latest reading while the samples span under half the window, even when they say the machine was idle", async () => {
      plantSamples([[2 * SECOND, 800, 1_000]]);
      expect(await gate()).toBe(false);
    });

    it("does not average over a sample older than the window", async () => {
      // 100 s ago the machine had been idle; the 20 s since, which are all the window holds, were 0.97 busy.
      plantSamples([[100 * SECOND, 3_000, 4_000], [20 * SECOND, 30, 1_000]]);
      expect(await gate()).toBe(false);
    });

    it("reads a window longer than the samples can span as the longest they can: 160 s", async () => {
      // 100 s of samples at 0.2 busy behind a latest reading of 0.97. Unclamped, a 1000 s window never has half of itself to average, and the gate reads 0.97.
      plantSamples([[100 * SECOND, 800, 1_000]]);
      expect(await gate({ control: { cpuWindowMs: 1_000_000 } })).toBe(true);
    });

    it("adds this poll's sample when the latest reading is reused, so a short read of another reader does not thin the window", async () => {
      plantSamples([[25 * SECOND, 800, 1_000]]);
      await gate();
      const { samples } = JSON.parse(readFileSync(join(lease.dir, "cpu.json"), "utf8"));
      expect(samples.at(-1).at).toBe(now());
    });

    it.each<[name: string, bad: () => { at: number; ticks: CpuTicks }]>([
      ["one dated in the future", () => ({ at: now() + 60 * SECOND, ticks: { idle: 0, total: 1 } })],
      ["one from before a counter reset, whose total is above the current one", () => ({ at: now() - 28 * SECOND, ticks: { idle: 0, total: 1e12 } })],
    ])("drops %s, so it neither hides the sound ones behind it nor reads as a delta", async (_name, bad) => {
      plant(bad());
      expect(await gate()).toBe(true);
    });
  });

  it("passes when the CPU is unknown, as before", async () => {
    const admitted = await poll(() => 0.97, 12 * SECOND, { cpuTimes: undefined });
    expect(admitted.length).toBeGreaterThanOrEqual(1);
  });
});
