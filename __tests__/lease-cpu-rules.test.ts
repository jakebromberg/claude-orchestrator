import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  acquireLease,
  cpuRulesFromEnv,
  resumeOldest,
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

/**
 * The switch that turns the lease's CPU rules off (issue #375): with `cpuRules: false` no gated ticket waits on the CPU busy share or on a suspended
 * holder, no holder is stopped for CPU, and a holder stopped for CPU before the switch resumes without the minimum stop or the CPU test. Memory and
 * step 0 keep their rules. Each case runs with the switch on as well, so a row that passes either way is not mistaken for the switch working.
 */
const SECOND = 1000;
const WIDE = { heavyCeiling: 8, heavyWarning: 8 };
const TICKS = { idle: 1, total: 10 };

describe("cpuRulesFromEnv", () => {
  it.each<[raw: string | undefined, on: boolean, warns: boolean]>([
    [undefined, true, false],
    ["on", true, false],
    ["off", false, false],
    [" OFF ", false, false],
    ["0", true, true],
    ["", true, true],
  ])("reads CO_LEASE_CPU_RULES=%j as on=%s", (raw, on, warns) => {
    const warn = vi.fn();
    expect(cpuRulesFromEnv(raw === undefined ? {} : { CO_LEASE_CPU_RULES: raw }, warn)).toBe(on);
    expect(warn).toHaveBeenCalledTimes(warns ? 1 : 0);
  });
});

describe("suspend and resume with the CPU rules off", () => {
  let dir: string;
  let lease: ScriptedLease;
  let handles: Record<string, LeaseHandle>;
  let stop: ReturnType<typeof vi.fn>;
  let cont: ReturnType<typeof vi.fn>;
  const pgid = { a: 9101, b: 9102, c: 9103 };
  const opts = (over: Partial<LeaseOptions> = {}): LeaseOptions =>
    lease.opts({ policy: WIDE, cpuTimes: () => TICKS, headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", freePct: 60 } }), ...over });
  const advance = (ms: number): void => void (lease.clock.ms += ms);
  const beat = (): void => readdirSync(join(dir, "holders")).forEach((f) => utimesSync(join(dir, "holders", f), lease.clock.ms / 1000, lease.clock.ms / 1000));
  const suspendC = (over: Partial<LeaseOptions> = {}): boolean => suspendNewest(opts(over), handles.c!, pgid.c, "sleep 100", stop);
  const resumeC = (over: Partial<LeaseOptions> = {}) => resumeOldest(opts(over), handles.c!, pgid.c, cont);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-cpu-rules-"));
    lease = scriptedLease(dir);
    stop = vi.fn(() => true);
    cont = vi.fn(() => true);
    handles = {};
    for (const name of ["a", "b", "c"] as const) {
      handles[name] = tryAcquireLease(opts(), { command: `job ${name}`, cwd: "/w", suspendable: true })!;
      advance(5 * SECOND);
    }
    advance(30 * SECOND);
    plantCpu(lease, 0.99, TICKS);
  });
  afterEach(() => {
    for (const h of Object.values(handles)) h.release();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each<[rules: boolean, stops: boolean]>([
    [true, true],
    [false, false],
  ])("at 99%% busy, with the CPU rules on=%s, stops the newest holder: %s", (rules, stops) => {
    expect(suspendC({ cpuRules: rules })).toBe(stops);
    expect(stop).toHaveBeenCalledTimes(stops ? 1 : 0);
  });

  it.each<[name: string, over: () => Partial<LeaseOptions>]>([
    ["memory at the suspend threshold", () => ({ headroom: scriptedHeadroomSampler({ level: "warning", step: 4, signals: { level: "warning", freePct: 10 } }) })],
    ["step 0", () => ({ headroom: scriptedHeadroomSampler({ level: "critical", step: 0, signals: { level: "critical", freePct: 60 } }) })],
  ])("still stops the newest holder for %s", (_name, over) => {
    plantCpu(lease, 0.1, TICKS);
    expect(suspendC({ cpuRules: false, ...over() })).toBe(true);
  });

  it.each<[rules: boolean, resumes: boolean]>([
    [true, false],
    [false, true],
  ])("resumes a holder stopped for CPU a second ago at 99%% busy, with the CPU rules on=%s: %s", (rules, resumes) => {
    handles.c!.setSuspended!(true);
    writeSuspension(dir, { pgid: pgid.c, by: "lease", reason: "CPU 97% busy", at: new Date(lease.clock.ms).toISOString(), remindAt: "2099-01-01T00:00:00.000Z", leader: "sleep 100" });
    advance(SECOND);
    beat();
    plantCpu(lease, 0.99, TICKS);
    expect(resumeC({ cpuRules: rules })).toBe(resumes ? "resumed" : undefined);
  });

  it("keeps the memory test on resume: free memory at the reserve holds a CPU stop", () => {
    handles.c!.setSuspended!(true);
    writeSuspension(dir, { pgid: pgid.c, by: "lease", reason: "CPU 97% busy", at: new Date(lease.clock.ms).toISOString(), remindAt: "2099-01-01T00:00:00.000Z", leader: "sleep 100" });
    advance(SECOND);
    beat();
    const lowFree = scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", freePct: 10 } });
    expect(resumeC({ cpuRules: false, headroom: lowFree })).toBeUndefined();
  });
});

/** A CPU whose busy share is `busy` throughout: the cumulative tick counters integrate it in 100 ms steps. */
function steadyCpu(lease: ScriptedLease, busy: number): () => CpuTicks {
  let last = lease.clock.ms;
  let idle = 0;
  let total = 1_000;
  return () => {
    for (let t = last; t < lease.clock.ms; t += 100) {
      total += 100;
      idle += 100 * (1 - busy);
    }
    last = lease.clock.ms;
    return { idle, total };
  };
}

describe("the gate with the CPU rules off", () => {
  let tmp: string;
  let lease: ScriptedLease;
  const gated: HolderMeta = { command: "queued", cwd: "/w", weight: 2 ** 30, gated: true };

  /** Polls a gated head of line every 3 s for 30 s with one live holder planted (so the no-wedge rule stays out of it); the number admitted. */
  async function admittedIn30s(over: Partial<LeaseOptions>, { suspendedHolder = false } = {}): Promise<number> {
    const o = lease.opts({
      policy: WIDE,
      cpuTimes: steadyCpu(lease, 0.99),
      headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: { level: "normal", memsizeBytes: 256 * 2 ** 30, freePct: 100 } }),
      pollMs: 3_000,
      control: { settleMs: 0 },
      ...over,
    });
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    plantHolder(lease, "4242-live", { weight: 2 ** 30 });
    if (suspendedHolder) plantHolder(lease, "4243-stopped", { pid: 4243, weight: 2 ** 30, suspended: true });
    const held: LeaseHandle[] = [];
    const start = lease.clock.ms;
    while (lease.clock.ms - start < 30 * SECOND) {
      lease.clock.ms += 3_000;
      readdirSync(join(lease.dir, "holders")).forEach((f) => utimesSync(join(lease.dir, "holders", f), lease.clock.ms / 1000, lease.clock.ms / 1000));
      const r = await acquireLease(o, gated, { maxWaitMs: 0 });
      if ("leased" in r) held.push(r as LeaseHandle);
    }
    for (const h of held) h.release();
    return held.length;
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-cpu-rules-gate-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: WIDE, alive: [process.pid, 4242, 4243] });
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each<[rules: boolean, opens: boolean]>([
    [true, false],
    [false, true],
  ])("at 99%% busy, with the CPU rules on=%s, admits a gated ticket: %s", async (rules, opens) => {
    expect((await admittedIn30s({ cpuRules: rules })) > 0).toBe(opens);
  });

  it.each<[rules: boolean, opens: boolean]>([
    [true, false],
    [false, true],
  ])("with a suspended holder and an idle CPU, with the CPU rules on=%s, admits a gated ticket: %s", async (rules, opens) => {
    expect((await admittedIn30s({ cpuRules: rules, cpuTimes: steadyCpu(lease, 0.1) }, { suspendedHolder: true })) > 0).toBe(opens);
  });
});
