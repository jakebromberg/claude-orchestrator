/** What a halt reports once the load has settled: idle CPU, the busiest processes, and a running backup. Everything it reads is injected. No load-time side effects. */
import type { CpuTicks } from "./lease.js";
/** How long `halt` waits before it samples the load, unless `--settle` says otherwise. */
export declare const SETTLE_SEC = 60;
/** The interval CPU use is measured over. */
export declare const SAMPLE_SEC = 5;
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
    top: {
        pid: number;
        cpuPct: number;
        command: string;
    }[];
}
/** `ps` `time` (`[[dd-]hh:]mm:ss[.cc]`, and macOS's minutes past 59) in seconds, or NaN. */
export declare function parseCpuTime(text: string): number;
/** Reads the CPU times twice, `SAMPLE_SEC` apart. A process that started or ended in between is not listed. Throws when `cpu` does. */
export declare function sampleLoad({ cpu, cpuTimes, sleep, pid }: LoadDeps): Promise<LoadReport>;
/** Whether `tmutil status` output says a backup is running. */
export declare function backupRunning(status: string): boolean;
