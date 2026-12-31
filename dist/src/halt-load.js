/** How long `halt` waits before it samples the load, unless `--settle` says otherwise. */
export const SETTLE_SEC = 60;
/** The interval CPU use is measured over. */
export const SAMPLE_SEC = 5;
/** Below this share of one core a process is not worth listing. */
const MIN_CPU_PCT = 1;
const TOP = 5;
const COMMAND_MAX = 100;
/** `ps` `time` (`[[dd-]hh:]mm:ss[.cc]`, and macOS's minutes past 59) in seconds, or NaN. */
export function parseCpuTime(text) {
    const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(text);
    return m ? ((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4]) : NaN;
}
function readTimes(text) {
    return new Map(text.split("\n").flatMap((line) => {
        const m = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line);
        const seconds = m ? parseCpuTime(m[2]) : NaN;
        return m && Number.isFinite(seconds) ? [[Number(m[1]), { seconds, command: m[3] }]] : [];
    }));
}
/** Reads the CPU times twice, `SAMPLE_SEC` apart. A process that started or ended in between is not listed. Throws when `cpu` does. */
export async function sampleLoad({ cpu, cpuTimes, sleep, pid }) {
    const ticks = cpuTimes?.();
    const before = readTimes(cpu());
    await sleep(SAMPLE_SEC * 1000);
    const after = readTimes(cpu());
    const now = cpuTimes?.();
    const top = [...after]
        .flatMap(([id, { seconds, command }]) => {
        const was = before.get(id);
        const cpuPct = was ? Math.round(((seconds - was.seconds) / SAMPLE_SEC) * 100) : 0;
        return id !== pid && cpuPct >= MIN_CPU_PCT ? [{ pid: id, cpuPct, command: command.slice(0, COMMAND_MAX) }] : [];
    })
        .sort((a, b) => b.cpuPct - a.cpuPct)
        .slice(0, TOP);
    const total = ticks && now ? now.total - ticks.total : 0;
    return { sampleSec: SAMPLE_SEC, ...(total > 0 && { idlePct: Math.round(((now.idle - ticks.idle) / total) * 100) }), top };
}
/** Whether `tmutil status` output says a backup is running. */
export function backupRunning(status) {
    return /\bRunning = 1;/.test(status);
}
//# sourceMappingURL=halt-load.js.map