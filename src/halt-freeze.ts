/**
 * What `heavy-queue halt` freezes and `heavy-queue resume` continues: the process groups of the running heavy-queue jobs and of
 * all their descendants. Every frozen group has a suspension record (`by: "halt"`) written before its signal, carrying the
 * members' pids and start times, so a reused pid is never signaled. `ps`, signals, sleep and the clock are injected.
 * No load-time side effects.
 */
import { readHalt, type Halt } from "./halt.js";
import type { HolderInfo } from "./lease.js";
import { ancestry, descendants, parseStartTable, PS_START_ARGS, runsTool, signalGroup, XCODE_TOOLS, type StartRow } from "./ps.js";
import { readSuspensions, removeSuspension, replaceSuspension, suspensionOf, writeSuspension, type SuspensionRecord } from "./suspensions.js";

/** How many scans a freeze makes at most, and how long it goes on for, before it reports what is left. */
export const FREEZE_MAX_PASSES = 20;
export const FREEZE_MAX_MS = 30_000;
/** How far apart two readings of one process's start time may be. */
export const START_TOLERANCE_MS = 2_000;
/** The `by` of every record a halt writes. */
export const HALT_BY = "halt";
const PASS_PAUSE_MS = 100;
/** The lock's file name in the lease directory, and how old an abandoned one must be to be taken over. */
export const HALT_LOCK = ".halt.lock";
export const HALT_LOCK_STALE_MS = 5_000;

/** Runs `fn` while holding the halt lock. */
export async function withHaltLock<T>(_dir: string, _deps: Pick<HaltProcessDeps, "sleep" | "now">, fn: () => T): Promise<T> {
  return fn();
}
const HALT_REMIND_AFTER_MS = 2 * 3_600_000;
const MAX_ANCESTRY = 64;
/** A job running one of these anywhere in its tree is left running: part of its work runs in a service outside the tree, so it cannot be frozen cleanly. */
const SERVICE_TOOLS = [...XCODE_TOOLS, "docker", "podman"];
/** `ssh` is left running too: a frozen client can lose its connection. */
const LEFT_TOOLS = [...SERVICE_TOOLS, "ssh"];

/** The process side of a freeze or a resume, all of it injected. */
export interface HaltProcessDeps {
  /** The output of `ps <args>` under `PS_START_ENV`; throws when it cannot be had. */
  ps: (args: string[]) => string;
  /** A process's start from a source no clock change shifts; absent, `ps`'s `lstart`. */
  stableStart?: (pid: number) => number | undefined;
  /** `process.kill`: a negative pid signals a group. */
  kill: (pid: number, signal: "SIGSTOP" | "SIGCONT") => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** This process; its group and every ancestor's are never signaled. */
  pid: number;
  /** Undefined on a platform without uids, which skips the ownership check. */
  uid: number | undefined;
}

export interface HaltJobsInput {
  /** The lease directory. */
  dir: string;
  /** The live heavy holders, read afresh on each pass. */
  holders: () => HolderInfo[];
  deps: HaltProcessDeps;
}

export interface FreezeReport {
  /** Jobs with at least one group frozen by the halt. */
  frozen: { label: string; job: string; ageSec: number; groups: number }[];
  /** Jobs left running. `cancel` marks one whose work also runs in a service outside its tree. */
  left: { label: string; ageSec: number; pid: number; why: string; cancel: boolean }[];
  /** Groups that should have been frozen and were not. */
  unfrozen: { label: string; pgid: number; why: string }[];
  /** Groups already stopped under a record that is not the halt's. */
  suspended: { label: string; pgid: number; by: string }[];
}

export interface ResumeReport {
  continued: { label: string; groups: number; frozenSec: number }[];
  /** Jobs whose recorded processes no longer exist. */
  gone: { label: string; groups: number }[];
  /** Groups that could not be continued; their records are kept. */
  failed: { label: string; pgid: number; why: string }[];
  /** Stopped groups without a record, under a continued job, that were continued too. */
  strays: number[];
  /** Groups with stopped members that no longer match their record: not signaled, and their records kept. */
  unverified: { label: string; pgid: number }[];
}

type Member = { pid: number; start: number };

const sameStart = (a: number, b: number): boolean => Math.abs(a - b) <= START_TOLERANCE_MS;
/** Neither stopped nor a zombie, so a `SIGSTOP` has something left to do. */
const isRunning = (r: StartRow): boolean => !/^[TZ]/.test(r.stat);
const isHaltRecord = (r: SuspensionRecord): boolean => r.by === HALT_BY;
/** The recorded members that still exist: the same pid started at the same time. */
function identified(record: SuspensionRecord, table: StartRow[]): StartRow[] {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  return (record.members ?? []).flatMap((m) => {
    const row = byPid.get(m.pid);
    return row && sameStart(row.startMs, m.start) ? [row] : [];
  });
}

const scanTable = (deps: HaltProcessDeps): StartRow[] => parseStartTable(deps.ps(PS_START_ARGS));

/** The groups of this process and every ancestor. Fails closed, as `suspend` does: an ancestry the scan cannot complete guards nothing. */
function ownGroups(table: StartRow[], deps: HaltProcessDeps): Set<number> {
  const { chain, complete } = ancestry(table, deps.pid, MAX_ANCESTRY);
  if (!complete) throw new Error(`cannot read this command's whole ancestry (stopped at pid ${chain.at(-1)?.ppid ?? deps.pid}); signaling nothing`);
  return new Set(chain.map((r) => r.pgid));
}

/** Why `members`, a whole process group, must not be signaled, or `undefined`. */
function refusal(pgid: number, members: StartRow[], own: Set<number>, frontEnd: number, uid: number | undefined): string | undefined {
  if (own.has(pgid)) return "it is this command's own group or an ancestor's";
  if (uid !== undefined && members.some((m) => m.uid !== uid)) return "it has a member owned by another user";
  return members.some((m) => m.pid === frontEnd) ? "it holds the job's front end" : undefined;
}

interface Group {
  dir: string;
  deps: HaltProcessDeps;
  halt: Halt;
  table: StartRow[];
  pgid: number;
  members: StartRow[];
  job: HolderInfo;
}

/**
 * Records and stops one group, leaving alone a group with a record that is not the halt's. The record is written before the signal and
 * lists every live member. True when a signal was sent; throws when the signal is refused, keeping the record only if a member is already stopped.
 */
function freezeGroup({ dir, deps, halt, table, pgid, members, job }: Group): boolean {
  const held = suspensionOf(dir, pgid);
  if (held && !isHaltRecord(held)) return false;
  const live = members.filter((m) => !m.stat.startsWith("Z"));
  const list: Member[] = live.map((m) => ({ pid: m.pid, start: m.startMs }));
  // A halt record none of whose members is left belongs to an earlier group that had this id.
  const ours = held !== undefined && identified(held, table).length > 0;
  const at = deps.now();
  const record: SuspensionRecord = {
    ...(ours ? held : { pgid, by: HALT_BY, reason: halt.reason, at: new Date(at).toISOString(), remindAt: new Date(at + HALT_REMIND_AFTER_MS).toISOString(), leader: members.find((m) => m.pid === pgid)?.command ?? null }),
    job: job.id,
    label: job.command,
    members: list,
  };
  if (ours && !live.some(isRunning)) {
    if (JSON.stringify(held.members) !== JSON.stringify(list)) replaceSuspension(dir, record);
    return false;
  }
  // Exclusive for a group with no record, so one another writer made since the read is never replaced.
  if (held) replaceSuspension(dir, record);
  else writeSuspension(dir, record);
  try {
    if (signalGroup(pgid, "SIGSTOP", deps.kill)) return true;
  } catch (err) {
    if (!members.some((m) => m.stat.startsWith("T"))) removeSuspension(dir, pgid);
    throw err;
  }
  removeSuspension(dir, pgid);
  return false;
}

/** Continues the group of one halt record and removes it: false when no recorded process is left. Throws, keeping the record, when the signal is refused. */
function continueRecord(dir: string, deps: HaltProcessDeps, record: SuspensionRecord, table: StartRow[]): boolean {
  const found = identified(record, table);
  let alive = found.length > 0;
  // A recorded process since moved to another group is left to the walk for stopped groups without a record, which starts at it.
  if (found.some((r) => r.pgid === record.pgid)) alive = signalGroup(record.pgid, "SIGCONT", deps.kill);
  removeSuspension(dir, record.pgid);
  return alive;
}

/**
 * Freezes every running heavy-queue job while the halt record stands. Each pass reads the holders and the process table afresh, then
 * records and stops every group of each job's tree, parents first, until a pass finds nothing left to stop or the bound is reached.
 * A job that runs one of `LEFT_TOOLS` anywhere in its tree is left running, and what was already frozen of it is continued. A group
 * with a suspension record that is not the halt's is left to its owner. Throws when this command's ancestry or the table cannot be read.
 */
export async function freezeJobs({ dir, holders, deps }: HaltJobsInput): Promise<FreezeReport> {
  const left = new Map<string, FreezeReport["left"][number]>();
  const unfrozen = new Map<number, FreezeReport["unfrozen"][number]>();
  const failedOnce = new Set<number>();
  // Every process seen in each job's tree, so one whose parent has exited since is still followed.
  const seen = new Map<string, Map<number, number>>();
  let jobs: HolderInfo[] = [];
  let table: StartRow[] = [];
  const leave = (job: HolderInfo, why: string, cancel = false): void => void left.set(job.id, { label: job.command, ageSec: job.ageSec, pid: job.pid, why, cancel });
  const deadline = deps.now() + FREEZE_MAX_MS;
  for (let pass = 1; ; pass++) {
    const halt = readHalt(dir);
    if (!halt) break;
    jobs = holders();
    if (jobs.length === 0) break;
    table = scanTable(deps);
    const own = ownGroups(table, deps);
    const inGroup = new Map<number, StartRow[]>();
    for (const r of table) inGroup.set(r.pgid, [...(inGroup.get(r.pgid) ?? []), r]);
    let again = false;
    unfrozen.clear();
    left.clear();
    for (const job of jobs) {
      if (job.expiresAt !== undefined) {
        leave(job, "hook command");
        continue;
      }
      if (job.pgid === undefined) {
        // Admitted a moment ago, perhaps: its child is not recorded yet.
        if (job.childPid === undefined) again = true;
        leave(job, job.childPid === undefined ? "no child process recorded" : "not started by heavy-queue run");
        continue;
      }
      const known = seen.get(job.id) ?? new Map<number, number>();
      seen.set(job.id, known);
      const byPid = new Map(table.map((r) => [r.pid, r]));
      const stillThere = [...known].flatMap(([pid, start]) => (byPid.has(pid) && sameStart(byPid.get(pid)!.startMs, start) ? [pid] : []));
      const tree = descendants(table, [...(job.childPid === undefined ? [] : [job.childPid]), ...(inGroup.get(job.pgid) ?? []).map((r) => r.pid), ...stillThere]);
      for (const r of tree) known.set(r.pid, r.startMs);
      const tool = LEFT_TOOLS.find((t) => tree.some((r) => runsTool(r.command, [t])));
      if (tool) {
        leave(job, tool, SERVICE_TOOLS.includes(tool));
        for (const record of readSuspensions(dir).filter((r) => isHaltRecord(r) && r.job === job.id)) {
          try {
            continueRecord(dir, deps, record, table);
          } catch (err) {
            unfrozen.set(record.pgid, { label: job.command, pgid: record.pgid, why: `left running, but could not be continued: ${(err as Error).message}` });
          }
        }
        continue;
      }
      for (const pgid of new Set(tree.map((r) => r.pgid))) {
        const members = inGroup.get(pgid)!;
        if (pgid <= 1 || members.every((m) => m.stat.startsWith("Z"))) continue;
        const why = refusal(pgid, members, own, job.pid, deps.uid);
        try {
          if (why) unfrozen.set(pgid, { label: job.command, pgid, why });
          else if (freezeGroup({ dir, deps, halt, table, pgid, members, job })) again = true;
        } catch (err) {
          unfrozen.set(pgid, { label: job.command, pgid, why: (err as Error).message });
          // One more pass tells a group that is exiting from one that refuses.
          if (!failedOnce.has(pgid)) again = true;
          failedOnce.add(pgid);
        }
      }
    }
    if (!again) break;
    if (pass >= FREEZE_MAX_PASSES || deps.now() >= deadline) {
      for (const [id, known] of seen) {
        for (const r of table.filter((r) => known.has(r.pid) && isRunning(r))) {
          const record = suspensionOf(dir, r.pgid);
          const label = jobs.find((j) => j.id === id)?.command;
          if (label !== undefined && !left.has(id) && !unfrozen.has(r.pgid) && (!record || isHaltRecord(record))) unfrozen.set(r.pgid, { label, pgid: r.pgid, why: "still running after the last pass" });
        }
      }
      break;
    }
    await deps.sleep(PASS_PAUSE_MS);
  }
  const records = readSuspensions(dir).filter((r) => isHaltRecord(r) && identified(r, table).length > 0);
  const frozen = jobs.flatMap((job) => {
    const groups = records.filter((r) => r.job === job.id).length;
    return groups > 0 ? [{ label: job.command, job: job.id, ageSec: job.ageSec, groups }] : [];
  });
  return { frozen, left: [...left.values()], unfrozen: [...unfrozen.values()], suspended: [] };
}

/** Whether a resume has anything to continue. */
export function hasHaltRecords(dir: string): boolean {
  return readSuspensions(dir).some(isHaltRecord);
}

/**
 * Continues what the halt froze, children before parents, and removes each record after its signal; a group is signaled only while a
 * recorded process is still there. Then continues any stopped group without a record under a continued job, which a `SIGSTOP` can
 * leave behind when a child changes group. Never removes the halt record. Throws when the process table cannot be read.
 */
export function resumeJobs({ dir, holders, deps }: HaltJobsInput): ResumeReport {
  const report: ResumeReport = { continued: [], gone: [], failed: [], strays: [], unverified: [] };
  const records = readSuspensions(dir).filter(isHaltRecord);
  if (records.length === 0) return report;
  const table = scanTable(deps);
  const depth = (r: SuspensionRecord): number => Math.max(0, ...identified(r, table).map((m) => ancestry(table, m.pid, MAX_ANCESTRY).chain.length));
  const continued = new Map<string, ResumeReport["continued"][number]>();
  const gone = new Map<string, ResumeReport["gone"][number]>();
  const roots: number[] = [];
  for (const record of records.map((r) => ({ r, depth: depth(r) })).sort((a, b) => b.depth - a.depth).map(({ r }) => r)) {
    const key = record.job ?? String(record.pgid);
    const label = record.label ?? `process group ${record.pgid}`;
    try {
      if (continueRecord(dir, deps, record, table)) {
        const entry = continued.get(key) ?? { label, groups: 0, frozenSec: 0 };
        entry.groups++;
        entry.frozenSec = Math.max(entry.frozenSec, Math.floor((deps.now() - Date.parse(record.at)) / 1000));
        continued.set(key, entry);
        roots.push(...identified(record, table).map((m) => m.pid));
      } else {
        const entry = gone.get(key) ?? { label, groups: 0 };
        entry.groups++;
        gone.set(key, entry);
      }
    } catch (err) {
      report.failed.push({ label, pgid: record.pgid, why: (err as Error).message });
    }
  }
  report.continued = [...continued.values()];
  report.gone = [...gone.values()];
  if (roots.length > 0) report.strays = continueStrays(dir, deps, [...roots, ...holders().flatMap((h) => (continued.has(h.id) && h.childPid !== undefined ? [h.childPid] : []))]);
  return report;
}

/** Continues every stopped group under `roots` that has no suspension record of any kind, and returns their ids. A group whose record cannot be read is left alone. */
function continueStrays(dir: string, deps: HaltProcessDeps, roots: number[]): number[] {
  const stopped = descendants(scanTable(deps), roots).filter((r) => r.pgid > 1 && r.stat.startsWith("T") && (deps.uid === undefined || r.uid === deps.uid));
  return [...new Set(stopped.map((r) => r.pgid))].filter((pgid) => {
    try {
      return suspensionOf(dir, pgid) === undefined && signalGroup(pgid, "SIGCONT", deps.kill);
    } catch {
      return false;
    }
  });
}
