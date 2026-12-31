/** What a halt reports once the load has settled: idle CPU, the busiest processes, and a running backup. Everything it reads is injected. No load-time side effects. */
import type { CpuTicks } from "./lease.js";

/** How long `halt` waits before it samples the load, unless `--settle` says otherwise. */
export const SETTLE_SEC = 60;
/** The interval CPU use is measured over. */
export const SAMPLE_SEC = 5;

export interface LoadDeps {
  /** `ps -axo pid=,time=,command=` output. */
  cpu: () => string;
  cpuTimes?: () => CpuTicks;
  sleep: (ms: number) => Promise<void>;
  /** This process, left out of the list. */
  pid: number;
}

export interface LoadReport {
  sampleSec: number;
  /** Absent when the machine's CPU counters cannot be read. */
  idlePct?: number;
  /** The busiest processes over the sample; `cpuPct` is of one core, so it can pass 100. */
  top: { pid: number; cpuPct: number; command: string }[];
}

/** `ps` `time` (`[[dd-]hh:]mm:ss[.cc]`, and macOS's minutes past 59) in seconds, or NaN. */
export function parseCpuTime(_text: string): number {
  throw new Error("not implemented");
}

export async function sampleLoad(_deps: LoadDeps): Promise<LoadReport> {
  throw new Error("not implemented");
}

/** Whether `tmutil status` output says a backup is running. */
export function backupRunning(_status: string): boolean {
  throw new Error("not implemented");
}
