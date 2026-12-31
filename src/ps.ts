import { basename } from "node:path";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/** The default bound of one `ps` call. */
export const PS_TIMEOUT_MS = 2_000;
/** Room for a process table with very long command lines; `execFileSync` fails past its bound. */
const PS_MAX_BUFFER = 64 * 1024 * 1024;

/** Runs `ps` and returns trimmed stdout; throws on failure. Bounded (`PS_TIMEOUT_MS` unless `timeoutMs`) and stderr is discarded, so a hung `ps` cannot stall a caller and nothing writes past a `warn` seam. */
export function ps(args: string[], { timeoutMs = PS_TIMEOUT_MS, env }: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): string {
  return execFileSync("ps", args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: PS_MAX_BUFFER, stdio: ["ignore", "pipe", "ignore"], ...(env && { env: { ...process.env, ...env } }) }).trim();
}

/** One `ps -o <field>= -p <pid>` value; throws on failure. */
export const psField = (pid: number, field: string, opts?: { timeoutMs?: number }): string => ps(["-o", `${field}=`, "-p", String(pid)], opts);

/** `startPid` and its parents, nearest first, at most `depth` entries; stops at pid 1 and any failure ends the walk with what it has found. */
export function psAncestors(startPid: number, depth: number): number[] {
  const found: number[] = [];
  try {
    for (let pid = startPid; found.length < depth && Number.isInteger(pid) && pid > 1; pid = Number(psField(pid, "ppid"))) {
      found.push(pid);
    }
  } catch {
    // A failed lookup ends the walk, never an error.
  }
  return found;
}

/** A PID that `kill(pid, 0)` checks as one process: `0` and negatives address a group, or every process, and `process.kill` rejects 2^31 and above. */
export const isPid = (n: unknown): boolean => Number.isInteger(n) && (n as number) > 0 && (n as number) < 2 ** 31;

/** Whether any member of process group `pgid` is alive: `kill(-pgid, 0)` finds one, or `EPERM` says one is owned by another user. A non-pid is never alive, so `-0` and negatives cannot address every process. */
export function groupAlive(pgid: number, kill: (pid: number, signal: 0) => unknown = process.kill): boolean {
  if (!isPid(pgid)) return false;
  try {
    kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Sends `signal` to process group `pgid`; false when the group is gone (`ESRCH`) or `pgid` is not a pid (nothing is sent), any other error propagates. */
export function signalGroup<S extends NodeJS.Signals>(pgid: number, signal: S, kill: (pid: number, signal: S) => unknown = process.kill): boolean {
  if (!isPid(pgid)) return false;
  try {
    kill(-pgid, signal);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw err;
  }
}

/** Whether `kill(pid, 0)` finds the process: it exists, or exists under another user (`EPERM`). */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** `ps` `etime`, `[[dd-]hh:]mm:ss`, in milliseconds; NaN for any other shape. */
export function parseElapsed(etime: string): number {
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(etime);
  return m ? (((Number(m[1] ?? 0) * 24 + Number(m[2] ?? 0)) * 60 + Number(m[3])) * 60 + Number(m[4])) * 1000 : NaN;
}

/** The one process-table scan: `ps` arguments whose output `parsePsTable` reads. Callers keep their own `ps` (and timeout), so injected dependencies stay text-in. */
export const PS_TABLE_ARGS = ["-axo", "pid=,ppid=,pgid=,uid=,stat=,etime=,rss=,command="];

/** One row of the process table. */
export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  /** `ps` `stat`: state letter first, then flags. */
  stat: string;
  /** Time since the process started (`etime`), or NaN when the column cannot be read. */
  elapsedMs: number;
  /** Resident memory (`rss`, KiB on the wire) in bytes, or NaN when the column cannot be read. */
  rssBytes: number;
  command: string;
}

/** The rows of `PS_TABLE_ARGS` output; a line that is not a row is skipped. */
export function parsePsTable(text: string): ProcRow[] {
  return text.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), stat: m[5], elapsedMs: parseElapsed(m[6]), rssBytes: /^\d+$/.test(m[7]) ? Number(m[7]) * 1024 : NaN, command: m[8] }] : [];
  });
}

/** A command whose first word's basename is `claude`, the one rule of what a Claude process is (the watchdog and the unowned-memory report). */
export const isClaudeCommand = (command: string): boolean => basename(command.trim().split(/\s+/)[0]!) === "claude";

/** A command under CoreSimulator: a device's own files (`Devices/<udid>/...`) or a runtime's processes (`Volumes/...` or any `.simruntime/` root); the one rule of what a simulator process is (the unowned-memory report). */
export const isSimulatorCommand = (command: string): boolean => /\/CoreSimulator\/(Devices|Volumes)\/|\.simruntime\//.test(command);

/** The Xcode tools whose running marks a simulator as in use and a command as unsuspendable. */
export const XCODE_TOOLS = ["xcodebuild", "simctl"];

/** True when `command` runs one of `names`: the name preceded by the start, whitespace, `/` or a shell separator and followed by whitespace or the end, so a tool path with spaces still counts and `mysimctl` does not. */
export const runsTool = (command: string, names: string[]): boolean => new RegExp(`(^|[\\s/;&|(])(${names.join("|")})(\\s|$)`).test(command);

/** The device UDID in a command's `CoreSimulator/Devices/<udid>/` path, else `undefined`. */
export const simulatorUdid = (command: string): string | undefined => /\/CoreSimulator\/Devices\/([0-9A-F]{8}(?:-[0-9A-F]{4}){3}-[0-9A-F]{12})\//i.exec(command)?.[1]?.toUpperCase();

/** `pid` and its parents through `rows`, nearest first, without pid 1. `complete` is false when a link is missing from the scan or the chain is not finished within `max` rows (a loop), so a caller that guards on the chain can fail closed. */
export function ancestry<R extends Pick<ProcRow, "pid" | "ppid">>(rows: R[], pid: number, max: number): { chain: R[]; complete: boolean } {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const chain: R[] = [];
  while (pid > 1) {
    const row = byPid.get(pid);
    if (!row || chain.length >= max) return { chain, complete: false };
    chain.push(row);
    pid = row.ppid;
  }
  return { chain, complete: true };
}

/** `ps` arguments for the table a halt reads: `PS_TABLE_ARGS`'s columns with the absolute start time in place of the elapsed time and memory. */
export const PS_START_ARGS = ["-axo", "pid=,ppid=,pgid=,uid=,stat=,lstart=,command="];
/** `PS_START_ARGS` without the command column, for a reader that needs only identities. */
export const PS_IDENT_ARGS = ["-axo", "pid=,ppid=,pgid=,uid=,stat=,lstart="];
/** The environment `PS_START_ARGS` must run under: `lstart` is written in the locale's language and the local zone otherwise. */
export const PS_START_ENV = { LC_ALL: "C", TZ: "UTC" };

/** One row of `PS_START_ARGS` output. */
export interface StartRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  stat: string;
  /** Epoch ms the process started, to the second. */
  startMs: number;
  command: string;
}

/** The rows of `PS_START_ARGS` output; a line that is not a row is skipped. */
export function parseStartTable(text: string): StartRow[] {
  return text.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d+:\d+:\d+\s+\d{4})(?:\s+(.*))?$/.exec(line);
    const startMs = m ? Date.parse(`${m[6]} UTC`) : NaN;
    return m && Number.isFinite(startMs) ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), uid: Number(m[4]), stat: m[5]!, startMs, command: m[7] ?? "" }] : [];
  });
}

/** The rows of `roots` and of everything descended from them through `rows`, parents before children, each once. */
export function descendants<R extends Pick<ProcRow, "pid" | "ppid">>(rows: R[], roots: Iterable<number>): R[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const children = new Map<number, R[]>();
  for (const r of rows) {
    const siblings = children.get(r.ppid);
    if (siblings) siblings.push(r);
    else children.set(r.ppid, [r]);
  }
  const found = new Set([...roots].flatMap((pid) => byPid.get(pid) ?? []));
  // A set's iteration reaches what is added during it, which makes this a breadth-first walk that ends on a loop.
  for (const r of found) for (const child of children.get(r.pid) ?? []) found.add(child);
  return [...found];
}

/**
 * A process's start from `/proc/<pid>/stat`, in ms since boot, which no clock change shifts (Linux's `lstart` is derived
 * from the boot time, which does); `undefined` without one. The field counts clock ticks, 100 to the second in userspace.
 */
export function procStart(pid: number, read: (path: string) => string = (path) => readFileSync(path, "utf8")): number | undefined {
  try {
    const stat = read(`/proc/${pid}/stat`);
    // The command, in parentheses, may hold spaces and parentheses; the fields after the last one start at the state (field 3), and the start time is field 22.
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    return Number.isFinite(ticks) ? ticks * 10 : undefined;
  } catch {
    return undefined;
  }
}

/** The start of `pid` as a halt compares it (`procStart` on Linux, `lstart` elsewhere), or `undefined` when it cannot be read. */
export function processStart(pid: number): number | undefined {
  if (process.platform === "linux") return procStart(pid);
  try {
    const started = Date.parse(`${ps(["-o", "lstart=", "-p", String(pid)], { env: PS_START_ENV })} UTC`);
    return Number.isFinite(started) ? started : undefined;
  } catch {
    return undefined;
  }
}
