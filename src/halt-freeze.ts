/**
 * What `heavy-queue halt` freezes and `heavy-queue resume` continues: the process groups of the running heavy-queue jobs and of
 * all their descendants. Every frozen group has a suspension record (`by: "halt"`) written before its signal, carrying the
 * members' pids and start times. A group is signaled only while a process with a recorded pid and start time is in it,
 * read again right before the signal; a job's child is used only while its start time matches the one on its holder.
 * One lock serializes a freeze pass, a resume and the writing of the halt. `ps`, signals, sleep and the clock are injected.
 * No load-time side effects.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { tryLockOnce, type FileLock } from "./file-lock.js";
import type { HaltRules } from "./halt-rules.js";
import { readHalt, type Halt } from "./halt.js";
import { programName } from "./heavy-queue-watch.js";
import { leftRunning, programOf } from "./left-running.js";
import type { HolderInfo } from "./lease.js";
import { ancestry, descendants, isClaudeCommand, isPid, parseStartTable, pidAlive, PS_IDENT_ARGS, PS_START_ARGS, signalGroup, type StartRow } from "./ps.js";
import { HALT_BY, isHaltRecord, readSuspensions, removeSuspension, replaceSuspension, suspensionOf, writeSuspension, type SuspensionRecord } from "./suspensions.js";

/** How many scans a freeze makes at most while groups are still changing, and how long it goes on for, before it reports what is left. */
export const FREEZE_MAX_PASSES = 20;
export const FREEZE_MAX_MS = 30_000;
/** How far apart two readings of one process's start time may be. */
export const START_TOLERANCE_MS = 2_000;
/** The lock's file name in the lease directory. */
export const HALT_LOCK = ".halt.lock";
/** How long a lock whose owner is alive must go without a refresh to be taken over; a dead owner's is taken at once. */
export const HALT_LOCK_STALE_MS = 60_000;
/** How long a halt or a resume waits for another one before it gives up: past `HALT_LOCK_STALE_MS`, so a wedged owner does not stop it. */
const HALT_LOCK_WAIT_MS = 90_000;
/** How long it waits before it says it is waiting. */
const HALT_LOCK_NOTE_MS = 2_000;
const HALT_LOCK_RETRY_MS = 100;
const PASS_PAUSE_MS = 100;
/** The pause while a job's fetch is waited for. */
const FETCH_PAUSE_MS = 500;
const HALT_REMIND_AFTER_MS = 2 * 3_600_000;
const MAX_ANCESTRY = 64;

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
  /** Whether a process exists (default `pidAlive`). */
  alive?: (pid: number) => boolean;
  /** Default `tryLockOnce`. */
  tryLock?: typeof tryLockOnce;
}

/** What a halt or a resume says about its lock. */
export interface HaltLockNotes {
  /** Another run has held the lock for a while, and this one is waiting. */
  waiting?: () => void;
  /** The lock cannot be made, so this run goes on without it. */
  unlocked?: (why: string) => void;
}

export interface HaltJobsInput {
  /** The lease directory. */
  dir: string;
  /** The live heavy holders, read afresh on each pass. */
  holders: () => HolderInfo[];
  deps: HaltProcessDeps;
  notes?: HaltLockNotes;
  /** The owner's rules; absent, none. Read by a freeze only. */
  rules?: HaltRules;
  /** Live holders of the other classes (simulator, engine sessions), whose trees a freeze rule never touches either. */
  others?: () => HolderInfo[];
  /** The halt lock the caller holds; a signal is not sent once it has been taken over. */
  lock?: FileLock;
}

/** Every live holder is in exactly one of `frozen`, `left`, `unfrozen` and `suspended`, by its label. */
export interface FreezeReport {
  /** Jobs with at least one group frozen by the halt, and every group that should be. */
  frozen: { label: string; job?: string; ageSec: number; groups: number }[];
  /** Jobs left running. `cancel` marks one whose work also runs in a service outside its tree. */
  left: { label: string; ageSec: number; pid: number; why: string; cancel: boolean }[];
  /** Groups that should have been frozen and were not. */
  unfrozen: { label: string; pgid: number; why: string }[];
  /** Groups already stopped under a record that is not the halt's. */
  suspended: { label: string; pgid: number; by: string }[];
  /** Freeze patterns ignored for matching too much. */
  problems?: string[];
  /** The halt was lifted while this ran; what it had stopped was continued. */
  lifted?: true;
  /** After a lifted halt, the groups that could not be continued. */
  stuck?: ResumeReport["failed"];
}

export interface ResumeReport {
  continued: { label: string; groups: number; frozenSec: number }[];
  /** Jobs whose recorded processes no longer exist. */
  gone: { label: string; groups: number }[];
  /** Groups that could not be continued; their records are kept and the halt stays. */
  failed: { label: string; pgid: number; why: string }[];
  /** Stopped groups without a record, under a continued job, that were continued too. */
  strays: number[];
  /** Groups with stopped members that no longer match their record: not signaled, and their records kept. */
  unverified: { label: string; pgid: number }[];
}

type Member = { pid: number; start: number };
/** A scanned row with `start`, the value identities are compared by. */
type Row = StartRow & { start: number };

const sameStart = (a: number, b: number): boolean => Math.abs(a - b) <= START_TOLERANCE_MS;
const isZombie = (r: Row): boolean => r.stat.startsWith("Z");
const isStopped = (r: Row): boolean => r.stat.startsWith("T");
/** Neither stopped nor a zombie, so a `SIGSTOP` has something left to do. */
const isRunning = (r: Row): boolean => !isStopped(r) && !isZombie(r);

const scanTable = (deps: Pick<HaltProcessDeps, "ps" | "stableStart">, args: string[]): Row[] => parseStartTable(deps.ps(args)).map((r) => ({ ...r, start: deps.stableStart ? (deps.stableStart(r.pid) ?? NaN) : r.startMs }));

/** The row of one process, or `undefined` when it cannot be had. */
function lookUp(deps: Pick<HaltProcessDeps, "ps" | "stableStart">, pid: number): Row | undefined {
  try {
    return scanTable(deps, ["-o", PS_IDENT_ARGS.at(-1)!, "-p", String(pid)]).find((r) => r.pid === pid);
  } catch {
    return undefined;
  }
}

/** Whether one of `members`, the leader first, is still the same process in group `pgid`: read right before a signal, so a pid reused since the scan is not signaled. */
function stillIn(deps: HaltProcessDeps, pgid: number, members: Member[]): boolean {
  return [...members].sort((a, b) => Number(b.pid === pgid) - Number(a.pid === pgid)).some((m) => {
    const row = lookUp(deps, m.pid);
    return row !== undefined && row.pgid === pgid && !isZombie(row) && sameStart(row.start, m.start);
  });
}

/** The recorded members that still exist: the same pid started at the same time. A zombie does not count. */
function identified(record: SuspensionRecord, table: Row[]): Row[] {
  const byPid = new Map(table.map((r) => [r.pid, r]));
  return (record.members ?? []).flatMap((m) => {
    const row = byPid.get(m.pid);
    return row && !isZombie(row) && sameStart(row.start, m.start) ? [row] : [];
  });
}

/** The groups of this process and every ancestor. Fails closed, as `suspend` does: an ancestry the scan cannot complete guards nothing. */
function ownGroups(table: Row[], deps: HaltProcessDeps): Set<number> {
  const { chain, complete } = ancestry(table, deps.pid, MAX_ANCESTRY);
  if (!complete) throw new Error(`cannot read this command's whole ancestry (stopped at pid ${chain.at(-1)?.ppid ?? deps.pid}); signaling nothing`);
  return new Set(chain.map((r) => r.pgid));
}

/**
 * The job's child when it can be shown to be the process its holder recorded: it started when the holder says, or, for a
 * holder written without that time, the live front end is its parent. `why` says why a process at its pid is not used.
 */
function childOf(job: HolderInfo, byPid: Map<number, Row>): { child?: Row; why?: string } {
  const row = job.childPid === undefined ? undefined : byPid.get(job.childPid);
  if (!row || isZombie(row)) return {};
  if (job.childStart !== undefined) return sameStart(row.start, job.childStart) ? { child: row } : { why: "its recorded child pid now belongs to another process" };
  const front = byPid.get(job.pid);
  return front && !isZombie(front) && row.ppid === job.pid ? { child: row } : { why: "its child cannot be verified: the holder has no start time and the front end is not its parent" };
}

/** Why `members`, a whole process group, must not be signaled, or `undefined`. */
function refusal(pgid: number, members: Row[], own: Set<number>, frontEnd: number | undefined, uid: number | undefined): string | undefined {
  if (own.has(pgid)) return "it is this command's own group or an ancestor's";
  if (uid !== undefined && members.some((m) => m.uid !== uid)) return "it has a member owned by another user";
  return members.some((m) => m.pid === frontEnd) ? "it holds the job's front end" : undefined;
}

/** What the halt lock needs; without `ps` an owner's start time is neither written nor checked. */
export type HaltLockDeps = Pick<HaltProcessDeps, "sleep" | "now"> & Partial<Pick<HaltProcessDeps, "ps" | "pid" | "stableStart" | "alive" | "tryLock">>;

/** The lock's tag, `<pid>-<start>`, and the reading of another's: its owner is gone when the pid is dead or has been reused. */
function lockOwner(deps: HaltLockDeps): { tag: string; ownerGone: (token: string) => boolean } {
  const { ps, stableStart, alive = pidAlive, pid = process.pid } = deps;
  const startOf = (of: number): number | undefined => (ps ? lookUp({ ps, stableStart }, of)?.start : undefined);
  return {
    tag: `${pid}-${startOf(pid) ?? ""}`,
    ownerGone: (token) => {
      const parts = token.split("-");
      const owner = Number(parts[0]);
      if (parts.length !== 3 || !isPid(owner)) return false;
      if (!alive(owner)) return true;
      const then = parts[1] ? Number(parts[1]) : NaN;
      const now = Number.isFinite(then) ? startOf(owner) : undefined;
      // A start that cannot be read now leaves a live pid its lock.
      return now !== undefined && Number.isFinite(now) && !sameStart(now, then);
    },
  };
}

const SHELL = /^-?(\S*\/)?(sh|bash|zsh|fish|dash|ksh|tcsh|csh|nu|pwsh)(\s|$)/;
const TERMINAL = /(^|\/)(Terminal|iTerm2?|iTermServer[^\s/]*|ghostty|alacritty|kitty|WezTerm|wezterm-gui|Warp|tmux|screen|SCREEN|zellij|xterm|gnome-terminal-server|konsole|sshd|login)(:|\s|$|\.app\/)/;
/** A lease front end, waiting or running: frozen, it would lose its place or its heartbeat. */
const LEASE_FRONT_END = /cli-(heavy-queue|lease)\.js|claude-orchestrator-(heavy-queue|lease)\b/;
const WATCHDOG = /cli-watchdog\.js|claude-orchestrator-watchdog\b/;
/** Agent CLIs other than `claude` (`isClaudeCommand`). */
const AGENTS = new Set(["agy", "codex"]);
/** A freeze pattern that names more process groups than this is too broad to be meant. */
const RULE_MAX_GROUPS = 10;
/** How much of a label or command line a user's pattern is matched against, which bounds what a slow pattern can cost. */
const RULE_TEXT_MAX = 512;

/** Whether `command` is an agent's CLI, run directly or by `node`. */
function isAgent(command: string): boolean {
  if (isClaudeCommand(command)) return true;
  const { name, args } = programOf(command);
  const run = name === "node" ? programOf(args.find((w) => w !== "" && !w.startsWith("-")) ?? "").name : name;
  return AGENTS.has(run);
}

/**
 * Why a group a freeze rule names must not be frozen beyond `refusal`'s reasons: what it holds besides the named process.
 * `held` is every process of a live lease holder's tree, `agents` every agent CLI and its descendants.
 */
function ruleRefusal(members: Row[], held: Set<number>, agents: Set<number>): string | undefined {
  const has = (test: (m: Row) => boolean): boolean => members.some(test);
  if (has((m) => held.has(m.pid))) return "its group has a process of a lease holder";
  if (has((m) => LEASE_FRONT_END.test(m.command))) return "its group has a lease front end";
  if (has((m) => agents.has(m.pid))) return "its group has a process of an agent session";
  if (has((m) => SHELL.test(m.command))) return "its group has a shell";
  if (has((m) => TERMINAL.test(m.command.split(/\s+-/)[0]!))) return "its group has a terminal";
  if (has((m) => programOf(m.command).name === "ssh")) return "its group has ssh";
  if (has((m) => WATCHDOG.test(m.command))) return "its group has the watchdog";
  return has((m) => m.ppid === 1 && m.command.startsWith("/System/")) ? "its group has a macOS system process" : undefined;
}

/** Which of the owner's patterns match a text, each text matched once, against its first `RULE_TEXT_MAX` characters. */
function matcher(patterns: RegExp[]): (text: string) => Set<RegExp> {
  const cache = new Map<string, Set<RegExp>>();
  return (text) => {
    const cut = text.slice(0, RULE_TEXT_MAX);
    let found = cache.get(cut);
    if (!found) cache.set(cut, (found = new Set(patterns.filter((p) => p.test(cut)))));
    return found;
  };
}

/**
 * Takes the lock that serializes halt and resume, waiting while another run holds it. A dead owner's lock is taken over at
 * once, a live one's after `HALT_LOCK_STALE_MS` without a refresh. `undefined` when the lock cannot be made at all (a full
 * disk, say), which `notes.unlocked` is told: the caller goes on without it, since refusing would leave jobs stopped.
 * Throws when another run keeps holding it.
 */
export async function acquireHaltLock(dir: string, deps: HaltLockDeps, notes: HaltLockNotes = {}): Promise<FileLock | undefined> {
  const { sleep, now, tryLock = tryLockOnce } = deps;
  const from = now();
  let options: ReturnType<typeof lockOwner> | undefined;
  let noted = false;
  for (;;) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      options ??= lockOwner(deps);
      const lock = tryLock(join(dir, HALT_LOCK), { staleAfterMs: HALT_LOCK_STALE_MS, ...options });
      if (lock) return lock;
    } catch (err) {
      notes.unlocked?.((err as Error).message);
      return undefined;
    }
    if (now() >= from + HALT_LOCK_WAIT_MS) throw new Error("another halt or resume is still running");
    if (!noted && now() >= from + HALT_LOCK_NOTE_MS) {
      noted = true;
      notes.waiting?.();
    }
    await sleep(HALT_LOCK_RETRY_MS);
  }
}

/** Runs `fn` while holding the halt lock, or with none when it cannot be made (`acquireHaltLock`). */
export async function withHaltLock<T>(dir: string, deps: HaltLockDeps, fn: (lock: FileLock | undefined) => T, notes?: HaltLockNotes): Promise<T> {
  const lock = await acquireHaltLock(dir, deps, notes);
  try {
    return fn(lock);
  } finally {
    lock?.release();
  }
}

interface Released {
  continued: SuspensionRecord[];
  gone: SuspensionRecord[];
  unverified: SuspensionRecord[];
  failed: ResumeReport["failed"];
  strays: number[];
}

const TOOK_OVER = "another halt or resume took over";

const labelOf = (record: SuspensionRecord): string => record.label ?? `process group ${record.pgid}`;

/**
 * Continues the groups of `records`, children before parents, then any stopped group with no record under them or under a
 * verified job child, which a `SIGSTOP` can leave behind when a child changes group. A record is removed only after that
 * second walk, so a run that cannot finish it is finished by the next one. A group with stopped members none of which
 * matches its record is not signaled and keeps it. Throws when the process table cannot be read at the start.
 */
function release({ dir, holders, deps, lock }: HaltJobsInput, records: SuspensionRecord[]): Released {
  const out: Released = { continued: [], gone: [], unverified: [], failed: [], strays: [] };
  if (records.length === 0) return out;
  const table = scanTable(deps, PS_IDENT_ARGS);
  const depthOf = (rows: Row[]): number => Math.max(0, ...rows.map((m) => ancestry(table, m.pid, MAX_ANCESTRY).chain.length));
  const done: SuspensionRecord[] = [];
  const roots: number[] = [];
  const send = (pgid: number, members: Member[]): boolean => {
    // The lookup is the slow part, so the lock is read after it, right before the signal.
    const there = stillIn(deps, pgid, members);
    if (lock && !lock.refresh()) throw new Error(TOOK_OVER);
    if (!there) throw new Error("it changed while it was being continued; run resume again");
    return signalGroup(pgid, "SIGCONT", deps.kill);
  };
  for (const { record, found } of records.map((record) => ({ record, found: identified(record, table) })).sort((a, b) => depthOf(b.found) - depthOf(a.found))) {
    try {
      let alive = found.length > 0;
      // A recorded process since moved to another group is left to the walk below, which starts at it.
      if (found.some((r) => r.pgid === record.pgid)) alive = send(record.pgid, record.members!);
      else if (table.some((r) => r.pgid === record.pgid && isStopped(r))) {
        out.unverified.push(record);
        continue;
      }
      done.push(record);
      roots.push(...found.map((r) => r.pid));
      (alive ? out.continued : out.gone).push(record);
    } catch (err) {
      out.failed.push({ label: labelOf(record), pgid: record.pgid, why: (err as Error).message });
    }
  }
  let walked = true;
  try {
    const after = scanTable(deps, PS_IDENT_ARGS);
    const own = ownGroups(after, deps);
    const byPid = new Map(after.map((r) => [r.pid, r]));
    const released = new Set(records.map((r) => r.job));
    for (const job of holders()) {
      const { child } = released.has(job.id) ? childOf(job, byPid) : {};
      if (child) roots.push(child.pid);
    }
    const stopped = descendants(after, roots).filter((r) => r.pgid > 1 && isStopped(r) && !own.has(r.pgid) && (deps.uid === undefined || r.uid === deps.uid));
    // `descendants` lists parents first, so the reverse continues children first.
    for (const r of stopped.reverse()) {
      if (out.strays.includes(r.pgid)) continue;
      try {
        if (suspensionOf(dir, r.pgid) === undefined && send(r.pgid, [r])) out.strays.push(r.pgid);
      } catch (err) {
        walked = false;
        out.failed.push({ label: `process group ${r.pgid}`, pgid: r.pgid, why: (err as Error).message });
      }
    }
    // A run that took the lock over may have written these records anew.
    if (walked && lock && !lock.refresh()) throw new Error(TOOK_OVER);
  } catch (err) {
    walked = false;
    for (const record of done) out.failed.push({ label: labelOf(record), pgid: record.pgid, why: `continued, but could not look for what it left stopped: ${(err as Error).message}` });
  }
  if (walked) for (const record of done) removeSuspension(dir, record.pgid);
  return out;
}

interface Group {
  input: HaltJobsInput;
  halt: Halt;
  table: Row[];
  pgid: number;
  members: Row[];
  /** The holder's id, absent for a freeze rule's group. */
  job?: string;
  label: string;
}

/**
 * Records and stops one group. The record is written before the signal and lists every live member. `"sent"` when a signal
 * was sent; `"changed"` when the group, the halt or the lock changed since the scan, so nothing was; `"done"` when there is
 * nothing to do. Throws when the signal is refused, keeping the record only if a member is already stopped.
 */
function freezeGroup({ input: { dir, deps, lock }, halt, table, pgid, members, job, label }: Group): "sent" | "changed" | "done" {
  const holding = (): boolean => !lock || lock.refresh();
  // Without the lock, the record is no longer this run's to write.
  if (!holding()) return "changed";
  const held = suspensionOf(dir, pgid);
  const live = members.filter((m) => !isZombie(m));
  const list: Member[] = live.map((m) => ({ pid: m.pid, start: m.start }));
  // A halt record none of whose members is left belongs to an earlier group that had this id.
  const ours = held !== undefined && identified(held, table).length > 0;
  const at = deps.now();
  const record: SuspensionRecord = {
    ...(ours ? held : { pgid, by: HALT_BY, reason: halt.reason, at: new Date(at).toISOString(), remindAt: new Date(at + HALT_REMIND_AFTER_MS).toISOString(), leader: members.find((m) => m.pid === pgid)?.command ?? null }),
    ...(job !== undefined && { job }),
    label,
    members: list,
  };
  if (ours && !live.some(isRunning)) {
    if (JSON.stringify(held.members) !== JSON.stringify(list)) replaceSuspension(dir, record);
    return "done";
  }
  // Exclusive for a group with no record, so one another writer made since the read is never replaced.
  if (held) replaceSuspension(dir, record);
  else writeSuspension(dir, record);
  const drop = (): void => {
    if (holding() && !members.some(isStopped)) removeSuspension(dir, pgid);
  };
  try {
    // The lookup is the slow part, so the halt and the lock are read after it, right before the signal.
    if (stillIn(deps, pgid, list) && readHalt(dir) && holding() && signalGroup(pgid, "SIGSTOP", deps.kill)) return "sent";
  } catch (err) {
    drop();
    throw err;
  }
  drop();
  return "changed";
}

/** One job as a pass sees it. */
interface Seen {
  job: HolderInfo;
  tree: Row[];
  groups: number[];
  why?: string;
}

/**
 * Freezes every running heavy-queue job while the halt record stands. Each pass takes the halt lock, reads the holders and
 * the process table afresh, then records and stops every group of each job's tree, parents first, until a pass finds nothing
 * left to stop or the bound is reached. A job `leftRunning` names is left running, and what was already frozen of it is
 * continued; one only fetching over ssh is waited for, and frozen when the fetch ends or at the time bound. A group with a
 * suspension record that is not the halt's is left to its owner. The owner's `leave` rules leave a job running the same way,
 * and a `freeze` rule's process has its group frozen unless `ruleRefusal` names something in it that must not be. If the halt is lifted part way, what this run stopped is continued. Throws when this command's ancestry or the table cannot be read.
 */
export async function freezeJobs(input: HaltJobsInput): Promise<FreezeReport> {
  const { dir, holders, deps } = input;
  const left = new Map<string, FreezeReport["left"][number]>();
  const unfrozen = new Map<string, FreezeReport["unfrozen"][number]>();
  const suspended = new Map<string, FreezeReport["suspended"][number]>();
  const failedOnce = new Set<number>();
  /** The groups this run signaled. */
  const mine = new Set<number>();
  // Every process seen in each job's tree, so one whose parent has exited since is still followed.
  const seen = new Map<string, Map<number, number>>();
  let jobs: Seen[] = [];
  let table: Row[] = [];
  let lifted = false;
  const stuck: ResumeReport["failed"] = [];
  // The groups the freeze rules named, with their labels.
  const ruled = new Map<number, string>();
  const freezeRules = input.rules?.freeze ?? [];
  const leaveRules = input.rules?.leave ?? [];
  const matching = matcher([...leaveRules, ...freezeRules]);
  const matches = (patterns: RegExp[], text: string): boolean => {
    const found = matching(text);
    return patterns.some((p) => found.has(p));
  };
  /** Freeze patterns found too broad, with what to say of them; ignored for the rest of the run. */
  const broad = new Map<RegExp, string>();
  /** Matches what is there now before the lock is taken, so that a slow pattern does not hold it. */
  const matchAhead = (): void => {
    if (leaveRules.length + freezeRules.length === 0) return;
    for (const job of holders()) matching(job.command);
    for (const r of scanTable(deps, PS_START_ARGS)) matching(r.command);
  };
  const deadline = deps.now() + FREEZE_MAX_MS;
  const leave = (job: HolderInfo, why: string, cancel = false): void => void left.set(job.id, { label: job.command, ageSec: job.ageSec, pid: job.pid, why, cancel });
  const miss = (job: HolderInfo, pgid: number, why: string): void => void unfrozen.set(`${job.id}:${pgid}`, { label: job.command, pgid, why });

  const liftedNow = (held: HaltJobsInput): void => {
    lifted = true;
    const { failed, unverified } = release(held, readSuspensions(dir).filter((r) => isHaltRecord(r) && mine.has(r.pgid)));
    stuck.push(...failed, ...unverified.map((r) => ({ label: labelOf(r), pgid: r.pgid, why: "it no longer matches its record" })));
  };

  /** One pass under the lock: whether another is needed, and whether a fetch is being waited for. */
  const pass = (lock: FileLock | undefined, force: boolean): { again: boolean; waiting: boolean } => {
    const held = { ...input, lock };
    const stopHere = { again: false, waiting: false };
    let again = false;
    /** Freezes one group, noting under `key` why it could not be. */
    const stop = (group: { pgid: number; members: Row[]; job?: string; label: string }, key: string): void => {
      const { pgid, label } = group;
      try {
        const done = freezeGroup({ input: held, halt: halt!, table, ...group });
        if (done === "sent") mine.add(pgid);
        if (done !== "done") again = true;
      } catch (err) {
        unfrozen.set(key, { label, pgid, why: (err as Error).message });
        // One more pass tells a group that is exiting from one that refuses.
        if (!failedOnce.has(pgid)) again = true;
        failedOnce.add(pgid);
      }
    };
    const halt = readHalt(dir);
    if (!halt) {
      liftedNow(held);
      return stopHere;
    }
    const live = holders();
    jobs = [];
    left.clear();
    unfrozen.clear();
    suspended.clear();
    if (live.length === 0 && freezeRules.length === 0) return stopHere;
    table = scanTable(deps, PS_START_ARGS);
    const own = ownGroups(table, deps);
    const byPid = new Map(table.map((r) => [r.pid, r]));
    const inGroup = new Map<number, Row[]>();
    for (const r of table) inGroup.set(r.pgid, [...(inGroup.get(r.pgid) ?? []), r]);
    let waiting = false;
    /** The groups of jobs not to be frozen in this pass, so that a holder nested in one does not freeze them. */
    const spared = new Set<number>();
    const rolledBack: Seen[] = [];
    /** Every process of every job's tree: none of them is a freeze rule's. */
    const inJobs = new Set<number>();
    for (const job of live) {
      const entry: Seen = { job, tree: [], groups: [] };
      jobs.push(entry);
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
      const { child, why } = childOf(job, byPid);
      const stillThere = [...known].flatMap(([pid, start]) => (byPid.has(pid) && sameStart(byPid.get(pid)!.start, start) ? [pid] : []));
      const group = inGroup.get(job.pgid) ?? [];
      entry.tree = descendants(table, [...(child ? [child.pid, ...group.map((r) => r.pid)] : []), ...stillThere]);
      for (const r of entry.tree) {
        known.set(r.pid, r.start);
        inJobs.add(r.pid);
      }
      entry.groups = [...new Set(entry.tree.map((r) => r.pgid))].filter((pgid) => pgid > 1 && !inGroup.get(pgid)!.every(isZombie));
      if (why) miss(job, job.pgid, why);
      else if (entry.tree.length === 0 && group.some(isRunning)) miss(job, job.pgid, "its child has exited, so what is left of its group cannot be verified");
      const { tool, fetching } = leftRunning(entry.tree.filter((r) => !isZombie(r)).map((r) => r.command));
      const kept = tool?.why ?? (matches(leaveRules, job.command) || entry.tree.some((r) => matches(leaveRules, r.command)) ? "matches a leave rule" : undefined);
      if (kept) {
        leave(job, kept, tool?.service);
        rolledBack.push(entry);
      }
      if (kept || (fetching && !force)) for (const pgid of entry.groups) spared.add(pgid);
      if (fetching && !kept && !force) waiting = true;
    }
    for (const { job, groups } of rolledBack) {
      const records = readSuspensions(dir).filter((r) => isHaltRecord(r) && (r.job === job.id || groups.includes(r.pgid)));
      const { failed, unverified } = release(held, records);
      for (const f of failed) miss(job, f.pgid, `left running, but could not be continued: ${f.why}`);
      for (const r of unverified) miss(job, r.pgid, "left running, but it no longer matches its record");
    }
    for (const { job, tree, groups } of jobs) {
      if (left.has(job.id) || tree.length === 0) continue;
      if (groups.some((pgid) => spared.has(pgid))) {
        // Its own fetch is being waited for, or it is inside a job left running.
        if (!waiting) leave(job, "inside a job that is left running");
        continue;
      }
      for (const pgid of groups) {
        const members = inGroup.get(pgid)!;
        const record = suspensionOf(dir, pgid);
        if (record && !isHaltRecord(record)) {
          if (members.some(isRunning)) miss(job, pgid, `it is running, but ${record.by} has a suspension record for it`);
          else suspended.set(`${job.id}:${pgid}`, { label: job.command, pgid, by: record.by });
          continue;
        }
        const why = refusal(pgid, members, own, job.pid, deps.uid);
        if (why) {
          miss(job, pgid, why);
          continue;
        }
        stop({ pgid, members, job: job.id, label: job.command }, `${job.id}:${pgid}`);
      }
    }
    if (freezeRules.length > 0) {
      const all = [...live, ...(input.others?.() ?? [])];
      // Every process under a live holder, a hook holder's whole session among them.
      const roots = all.flatMap((h) => [h.pid, h.childPid ?? h.pid, ...(inGroup.get(h.pgid ?? 0) ?? []).map((r) => r.pid)]);
      const theirs = new Set([...inJobs, ...descendants(table, roots).map((r) => r.pid)]);
      const agents = new Set(descendants(table, table.filter((r) => isAgent(r.command)).map((r) => r.pid)).map((r) => r.pid));
      const candidates = table.filter((r) => r.pid > 1 && r.pgid > 1 && !isZombie(r) && (deps.uid === undefined || r.uid === deps.uid));
      for (const pattern of freezeRules) {
        const groups = new Set(candidates.filter((r) => matching(r.command).has(pattern)).map((r) => r.pgid)).size;
        if (groups > RULE_MAX_GROUPS && !broad.has(pattern)) broad.set(pattern, `ignoring the freeze pattern /${pattern.source}/: it matches ${groups} process groups, more than ${RULE_MAX_GROUPS}`);
      }
      const rules = freezeRules.filter((p) => !broad.has(p));
      const named = candidates.filter((r) => !theirs.has(r.pid) && !LEASE_FRONT_END.test(r.command) && matches(rules, r.command) && !matches(leaveRules, r.command));
      for (const pgid of new Set(named.map((r) => r.pgid))) {
        const lead = named.find((r) => r.pgid === pgid)!;
        const members = inGroup.get(pgid)!;
        const label = `${programName(lead.command)} (freeze rule)`;
        const refused = refusal(pgid, members, own, undefined, deps.uid) ?? ruleRefusal(members, theirs, agents);
        const record = suspensionOf(dir, pgid);
        if (refused) left.set(`rule:${pgid}`, { label, ageSec: Math.max(0, Math.floor((deps.now() - lead.startMs) / 1000)), pid: lead.pid, why: refused, cancel: false });
        else if (!record || isHaltRecord(record)) {
          ruled.set(pgid, label);
          stop({ pgid, members, label }, `rule:${pgid}`);
        }
      }
    }
    if (!readHalt(dir)) {
      liftedNow(held);
      return stopHere;
    }
    return { again, waiting };
  };
  let busy = 0;
  let overtime = 0;
  for (;;) {
    const force = deps.now() >= deadline;
    matchAhead();
    const { again, waiting } = await withHaltLock(dir, deps, (lock) => pass(lock, force), input.notes);
    if (lifted || (!again && !waiting)) break;
    if (!waiting) busy++;
    // Past the time bound, one pass to freeze what was waited for and one to see that it stopped.
    if (deps.now() >= deadline) overtime++;
    if (busy >= FREEZE_MAX_PASSES || overtime >= 2) {
      for (const { job, tree } of jobs) {
        for (const r of tree.filter(isRunning)) {
          const record = suspensionOf(dir, r.pgid);
          if (!left.has(job.id) && !unfrozen.has(`${job.id}:${r.pgid}`) && (!record || isHaltRecord(record))) miss(job, r.pgid, "still running after the last pass");
        }
      }
      for (const [pgid, label] of ruled) {
        if (!unfrozen.has(`rule:${pgid}`) && table.some((r) => r.pgid === pgid && isRunning(r))) unfrozen.set(`rule:${pgid}`, { label, pgid, why: "still running after the last pass" });
      }
      break;
    }
    await deps.sleep(waiting ? FETCH_PAUSE_MS : PASS_PAUSE_MS);
  }

  if (lifted) return { frozen: [], left: [], unfrozen: [], suspended: [], lifted: true, ...(stuck.length > 0 && { stuck }) };
  const records = jobs.length === 0 && ruled.size === 0 ? [] : readSuspensions(dir).filter((r) => isHaltRecord(r) && identified(r, table).length > 0);
  const frozen: FreezeReport["frozen"] = [];
  const missed = new Set([...unfrozen.keys()].map((key) => key.slice(0, key.lastIndexOf(":"))));
  for (const { job, groups } of jobs) {
    const theirs = [...suspended.keys()].filter((key) => key.startsWith(`${job.id}:`));
    // What should have been done and was not outranks every other list, a job left running included.
    if (missed.has(job.id)) {
      left.delete(job.id);
      for (const key of theirs) suspended.delete(key);
      continue;
    }
    if (left.has(job.id)) continue;
    const count = records.filter((r) => r.job === job.id || groups.includes(r.pgid)).length;
    if (count > 0) {
      frozen.push({ label: job.command, job: job.id, ageSec: job.ageSec, groups: count });
      for (const key of theirs) suspended.delete(key);
    } else if (theirs.length === 0) leave(job, "no running process");
  }
  for (const r of records.filter((r) => r.job === undefined)) {
    const since = Math.min(...identified(r, table).map((m) => m.startMs));
    frozen.push({ label: r.label ?? `process group ${r.pgid}`, ageSec: Math.max(0, Math.floor((deps.now() - since) / 1000)), groups: 1 });
  }
  return { frozen, left: [...left.values()], unfrozen: [...unfrozen.values()], suspended: [...suspended.values()], ...(broad.size > 0 && { problems: [...broad.values()] }) };
}

/** Whether a resume has anything to continue. */
export function hasHaltRecords(dir: string): boolean {
  return readSuspensions(dir).some(isHaltRecord);
}

/**
 * Continues what the halt froze (`release`) and says what became of each job. Never removes the halt record. The caller
 * holds the halt lock (`withHaltLock`) from before this until the halt is lifted.
 */
export function resumeJobs(input: HaltJobsInput): ResumeReport {
  const { dir, deps } = input;
  const out = release(input, readSuspensions(dir).filter(isHaltRecord));
  const continued = new Map<string, ResumeReport["continued"][number]>();
  const gone = new Map<string, ResumeReport["gone"][number]>();
  for (const record of out.continued) {
    const key = record.job ?? String(record.pgid);
    const entry = continued.get(key) ?? { label: labelOf(record), groups: 0, frozenSec: 0 };
    entry.groups++;
    entry.frozenSec = Math.max(entry.frozenSec, Math.floor((deps.now() - Date.parse(record.at)) / 1000));
    continued.set(key, entry);
  }
  for (const record of out.gone) {
    const key = record.job ?? String(record.pgid);
    const entry = gone.get(key) ?? { label: labelOf(record), groups: 0 };
    entry.groups++;
    gone.set(key, entry);
  }
  return { continued: [...continued.values()], gone: [...gone.values()], failed: out.failed, strays: out.strays, unverified: out.unverified.map((r) => ({ label: labelOf(r), pgid: r.pgid })) };
}
