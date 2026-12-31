import type { HaltProcessDeps } from "../../src/halt-freeze.js";
import type { HolderInfo } from "../../src/lease.js";

export interface FakeProc {
  pid: number;
  ppid: number;
  pgid: number;
  uid?: number;
  stat?: string;
  start?: number;
  command: string;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `ms` as `ps -o lstart=` prints it under `LC_ALL=C TZ=UTC`. */
export function lstart(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

/** The start time of every fake process that names none. */
export const STARTED = Date.UTC(2026, 0, 5, 9, 0, 0);

/** The caller of the command under test: its shell (group 50) and itself (group 60). */
export const CALLER = { pid: 61, shell: 51 };

/** A process table that answers `ps` and takes signals, so no test touches a real process. */
export class FakeMachine {
  procs: FakeProc[] = [
    { pid: 1, ppid: 0, pgid: 1, uid: 0, command: "/sbin/launchd" },
    { pid: CALLER.shell, ppid: 1, pgid: 50, command: "-zsh" },
    { pid: CALLER.pid, ppid: CALLER.shell, pgid: 60, command: "node cli-heavy-queue.js halt" },
  ];
  /** Every signal sent, as `[pid, signal]`. */
  signals: [number, string][] = [];
  holders: HolderInfo[] = [];
  now = STARTED + 3_600_000;
  /** Runs before a signal is applied; a throw is the signal call failing. */
  beforeSignal: (pid: number, signal: string) => void = () => {};
  /** Run around each scan of the whole table, not around a lookup of one pid. */
  beforeScan: () => void = () => {};
  afterScan: () => void = () => {};
  /** A start source that no clock change shifts, as `/proc` is on Linux. */
  stableStart?: (pid: number) => number | undefined;
  /** Runs before a lookup of one pid. */
  beforeLookup: (pid: number) => void = () => {};
  /** The `ps` arguments of every call. */
  scans: string[][] = [];

  add(...procs: FakeProc[]): void {
    this.procs.push(...procs);
  }

  proc(pid: number): FakeProc {
    return this.procs.find((p) => p.pid === pid)!;
  }

  remove(...pids: number[]): void {
    this.procs = this.procs.filter((p) => !pids.includes(p.pid));
  }

  stopped(): number[] {
    return this.procs.filter((p) => p.stat?.startsWith("T")).map((p) => p.pid);
  }

  /** A heavy-queue job: its front end (pid `front`, in the session's group) and its child leading group `child`. */
  job(id: string, label: string, front: number, child: number, command = "/bin/sh -c npm test"): void {
    this.add({ pid: front, ppid: CALLER.shell, pgid: front, command: "node cli-heavy-queue.js run" }, { pid: child, ppid: front, pgid: child, command });
    this.holders.push({ id, pid: front, childPid: child, pgid: child, childStart: STARTED, command: label, cwd: "/", startedAt: this.now - 90_000, level: "normal", ageSec: 90 });
  }

  deps(): HaltProcessDeps {
    return {
      ps: (args) => {
        this.scans.push(args);
        const only = args.includes("-p") ? Number(args[args.indexOf("-p") + 1]) : undefined;
        const commands = args.some((a) => a.includes("command="));
        if (only === undefined) this.beforeScan();
        else this.beforeLookup(only);
        const rows = this.procs.filter((p) => only === undefined || p.pid === only);
        if (rows.length === 0) throw new Error("ps: no such process");
        const text = rows.map((p) => `${p.pid} ${p.ppid} ${p.pgid} ${p.uid ?? 501} ${p.stat ?? "S"} ${lstart(p.start ?? STARTED)}${commands ? `     ${p.command}` : ""}`).join("\n");
        if (only === undefined) this.afterScan();
        return text;
      },
      ...(this.stableStart && { stableStart: this.stableStart }),
      kill: (pid, signal) => {
        this.beforeSignal(pid, signal);
        const hit = this.procs.filter((p) => (pid < 0 ? p.pgid === -pid : p.pid === pid));
        if (hit.length === 0) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
        this.signals.push([pid, signal]);
        for (const p of hit) p.stat = signal === "SIGSTOP" ? "T" : "S";
      },
      sleep: async (ms) => {
        this.now += ms;
      },
      now: () => this.now,
      alive: (pid) => this.procs.some((p) => p.pid === pid),
      pid: CALLER.pid,
      uid: 501,
    };
  }
}
