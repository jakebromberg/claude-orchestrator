/**
 * Machine-wide lease for heavy commands (full test suites, `tsc`, `npm ci`).
 * Holders are files in `<dir>/holders/`; a request is admitted while the live
 * holder count is under the heavy capacity of the headroom step (`headroomCapacity(step, ceiling)`;
 * the step derived from the level when only a `level` sampler is given), or, when the machine's memory is known, while the
 * summed memory weights of the live holders and the request fit the byte budget (`heavyBudget`: free memory less the reserve, plus the weight of holders past the ramp window; the step's share of the usable bytes without a free reading). Liveness is a live
 * heartbeat (the holder file's mtime, refreshed every 30 s) or a live child PID,
 * so a crashed or killed holder cannot leak a slot. A detached holder (hook mode) is live while its session PID is
 * alive and its `expiresAt` has not passed. The lease fails open on I/O errors and a long-busy mutex,
 * except at `critical`, where nothing new starts. It never spins. A second holder class, `sessions/`, is the machine-wide pool of an
 * engine's implementer sessions (`acquireSessionLease`), on the same tickets and holders with heartbeat-only liveness.
 * A third, `simulator/`, is one slot (none at `critical`) that a command running tests or apps on an iOS simulator takes before
 * its heavy slot, under the same holder id, so two simulator runs never overlap.
 */
import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, rmSync, statSync, unlinkSync, utimesSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { sweepDeadTemps, writeFileAtomic } from "./atomic-write.js";
import { isWithinWindow, tryLockOnce } from "./file-lock.js";
import { headroomCapacity, heavyBudget, MAX_STEP, RAMP_MS, sessionHeadroomCapacity, simulatorCapacity, type FreeBudget } from "./headroom.js";
import { defaultHeadroomSampler, levelView, type HeadroomReading, type HeadroomSampler } from "./headroom-sampler.js";
import { haltView, readHalt, removeHalt, writeHalt, type Halt, type HaltView } from "./halt.js";
import { ensureOwnSubdir, isOwnDir, readLeaseRecord, readOwnFile } from "./lease-dir.js";
import { BlockedTracker, describeBlock, describeJoin, type BlockedDetail, type BlockedReason, type BlockedSummary, type GateFailures, type QueueDepth } from "./lease-blocked.js";
import { leaseEventSink } from "./lease-events.js";
import {
  DEFAULT_RESERVE_PCT,
  DEFAULT_SESSION_SLOTS,
  DEFAULT_UNMATCHED_GB,
  freeBytes,
  leaseDirectory,
  pressurePolicyFromEnv,
  reservePctFromEnv,
  sessionSlotsFromEnv,
  unmatchedBytesFromEnv,
  usableBytes,
  type MemorySignals,
  type PressureLevel,
  type PressurePolicy,
  type PressureSampler,
} from "./memory-pressure.js";
import { describeBoundedFailure } from "./bounded-failure.js";
import { isPid, pidAlive, PS_TIMEOUT_MS, psField, signalGroup, processStart } from "./ps.js";
import { isLeaseRecord, leaseSuspension, readSuspensions, removeLeaseSuspension, removeSuspension, suspensionOf, writeSuspension, type SuspensionRecord } from "./suspensions.js";

export { ensureOwnSubdir, isOwnDir, isPid, pidAlive };

const MUTEX_STALE_MS = 10_000;

/**
 * Bound on the default `LeaseOptions.processCommand` (a `ps` call): `attempt()` continues at most one dead owner's group,
 * so an acquire, which the engine's post-check makes on its event loop, blocks for one lookup at most. Re-exported by `sync-budget.ts`.
 */
export const PROCESS_COMMAND_TIMEOUT_MS = PS_TIMEOUT_MS;
/**
 * How long `attempt()`'s claim on a dead owner's group (`HolderRecord.claimedAt`) excludes other acquires, well above `PROCESS_COMMAND_TIMEOUT_MS`:
 * a claim that is not cleared (a lookup that threw, a busy mutex or a failed write) expires after this, and a later acquire takes the group again.
 */
export const DEAD_OWNER_CLAIM_MS = 30_000;
const ORPHAN_MAX_MS = 2 * 60 * 60_000;
/** A holder's mtime heartbeat period, and how old a beat may be before the holder is reaped; a blocking stretch in an engine that holds a session slot must fit in the difference (`__tests__/sync-call-budget.test.ts`). */
export const HEARTBEAT_MS = 30_000;
export const HEARTBEAT_STALE_MS = 90_000;
const FAIL_OPEN_MS = 30_000;
const POLL_MS = 3_000;
const COMMAND_MAX = 200;
/** A waiter's ticket is eligible while its mtime is this close to the reader's clock; a waiter refreshes it on every poll. */
const TICKET_FRESH_MS = 15_000;
/** The longest a detached holder may be set to live: the largest Bash call timeout (10 min) plus hook mode's 60 s grace. */
export const DETACHED_TTL_MAX_MS = 660_000;
/** The damped control loops' timings. Each is a `LeaseOptions.control` field and defaults to the constant beside it. */
export interface ControlTimings {
  /** A suspended holder stays stopped at least this long before it may be resumed. */
  minStopMs: number;
  /** A holder that was resumed is not suspended again until it has run this long. */
  resumedMinRunMs: number;
  /** The gate reads the CPU busy share averaged over this window. */
  cpuWindowMs: number;
  /** After a gated start the next waits this long. */
  settleMs: number;
}
/** Under overload a stopped holder frees the machine at once, so a resume threshold alone resumes it within a tick and the next tick stops it again: it stays stopped this long first. */
export const SUSPEND_MIN_STOP_MS = 90_000;
/** A resumed holder takes a while to load the machine again, so it is not stopped again before it has run this long (a holder never resumed keeps `SUSPEND_MIN_RUN_MS` from its start). */
export const RESUMED_MIN_RUN_MS = 60_000;
/** A newly admitted job takes tens of seconds to show its load, so a single reading sees a dip and admits a burst: the gate reads the average over this window. */
export const GATE_CPU_WINDOW_MS = 30_000;
/** After a gated start the next waits this long, longer than the averaging window so that the average has taken in the start's load before it is judged. */
export const GATE_SETTLE_MS = 45_000;
/** The longest window the gate can average over: `cpu.json` keeps at most 40 samples a poll apart (2 s at the least), which span 80 s, and the average needs half the window spanned; a longer one would never average, so it reads as this. */
export const GATE_CPU_WINDOW_MAX_MS = 160_000;
const CONTROL_DEFAULTS: ControlTimings = { minStopMs: SUSPEND_MIN_STOP_MS, resumedMinRunMs: RESUMED_MIN_RUN_MS, cpuWindowMs: GATE_CPU_WINDOW_MS, settleMs: GATE_SETTLE_MS };
/** The control-loop timings in force: `LeaseOptions.control` over the defaults; a field that is not a finite non-negative number reads as its default, and the window is capped at `GATE_CPU_WINDOW_MAX_MS`. */
const controlOf = (opts: LeaseOptions): ControlTimings => {
  const ok = (v: unknown, d: number): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : d);
  const c = opts.control;
  return { minStopMs: ok(c?.minStopMs, CONTROL_DEFAULTS.minStopMs), resumedMinRunMs: ok(c?.resumedMinRunMs, CONTROL_DEFAULTS.resumedMinRunMs), cpuWindowMs: Math.min(ok(c?.cpuWindowMs, CONTROL_DEFAULTS.cpuWindowMs), GATE_CPU_WINDOW_MAX_MS), settleMs: ok(c?.settleMs, CONTROL_DEFAULTS.settleMs) };
};
/** A gated ticket is admitted only while the average CPU busy share (over `GATE_CPU_WINDOW_MS`) is under this, nothing is suspended and the last gated start was `GATE_SETTLE_MS` ago (heavy-queue's gates). */
const GATE_CPU_BUSY = 0.90;
/** A suspendable holder's front end suspends it only while CPU busy is at or above this or the free memory percentage is at or under the second (heavy-queue's thresholds), or at step 0. */
const SUSPEND_CPU_BUSY = 0.95;
const SUSPEND_FREE_PCT = 12;
/** A holder is suspended only after running this long, and at most one is suspended per `SUSPEND_SPACING_MS`, machine-wide. */
export const SUSPEND_MIN_RUN_MS = 20_000;
const SUSPEND_SPACING_MS = 15_000;
/**
 * A suspended holder is resumed, after `SUSPEND_MIN_STOP_MS`, only while CPU busy is under this and, in count mode, the free memory percentage is above the second.
 * Well under `SUSPEND_CPU_BUSY`, so that the load of the one holder just resumed does not read as the overload that stopped it; the admission gate's 0.90 is a different test (a new start, averaged).
 */
const RESUME_CPU_BUSY = 0.80;
const RESUME_FREE_PCT = 20;
/** The `remindAt` of a record the lease writes; the watchdog reports a lease suspension this old. */
const SUSPEND_REMIND_MS = 30 * 60_000;
/** A stored CPU reading younger than this is gated on as it is; one up to `CPU_DELTA_MAX_MS` old is the base of a new delta; an older one is replaced and fails the poll. */
const CPU_REUSE_MS = 2_000;
const CPU_DELTA_MAX_MS = 10_000;
/** A detached holder's id, and the only ids `releaseHolder` accepts, so neither can name a path outside `holders/` or overrun a file name. */
const HOLDER_ID = /^[\w-]{1,160}$/;

type ReapReason = "stale-heartbeat" | "orphan-bound" | "corrupt" | "dead-session" | "expired";

export type LeaseEvent = (
  | {
      type: "acquire";
      id: string;
      waitedMs: number;
      level: PressureLevel;
      step: number;
      live: number;
      capacity: number;
      override?: true;
      weights?: Weights & { weight: number };
      /** The job's priority and the label its caller gave (see `HolderMeta.jobLabel`): written for the heavy and simulator classes (`priority` always, `label` only when given), never for sessions, and absent on an event an older build wrote. */
      priority?: LeasePriority;
      label?: string;
      /** Only on a ticket that was refused at least once, as on `timeout`: see `BlockedSummary`. `backfillMs` is the time of polls where the waiter fit against the live holders alone and no gate, `behindGated` or step 0 held it. Each interval between two refused polls goes to the earlier poll's reasons. */
      blockedMs?: Partial<Record<BlockedReason, number>>;
      backfillMs?: number;
      /** The line the waiter joined, measured at its first poll past the mutex (see `QueueDepth`): on the heavy, simulator and sessions classes, and absent on a `tryAcquireLease` admission and on an event an older build wrote, which is unknown and never 0. */
      joined?: QueueDepth;
    }
  /** A refused poll of a ticketed waiter whose reason set differs from its previous poll's (at most 20 per ticket); `waitedMs` is the wait so far. */
  | ({ type: "blocked"; id: string; waitedMs: number; level: PressureLevel; step: number } & BlockedDetail)
  | { type: "release"; id: string; heldMs: number; exitCode?: number; priority?: LeasePriority; label?: string }
  | { type: "reap"; id: string; reason: ReapReason }
  /** `level` is the confirmed level of a `stopped` refusal. `halted` is a wait ended by `LeaseWait.stopOnHalt`, not a timeout. */
  | ({ type: "timeout"; refused: "max-wait" | "stopped" | "disk-full" | "halted"; waitedMs: number; level?: PressureLevel; priority?: LeasePriority; label?: string; joined?: QueueDepth } & Partial<BlockedSummary>)
  /** `code` and `message` describe the I/O error; a busy mutex has neither. */
  | { type: "fail-open"; reason: "mutex-busy" | "io-error"; waitedMs: number; code?: string; message?: string }
  /** A SIGSTOP or SIGCONT the lease sent to a holder's group; `reason` is the trigger, or `dead-owner` for the continue of a group whose front end is gone. */
  | { type: "suspend" | "resume"; id: string; pgid: number; reason: string }
  /** The owner's halt of the whole queue, and its end (`resume` is taken by the SIGCONT above). Neither carries a `class`. */
  | { type: "halt"; reason: string }
  | { type: "halt-resume"; haltedMs: number }
) & {
  /** The holder class the event is about; absent in a record an older writer wrote, which means `heavy`. */
  class?: "heavy" | "sessions" | "simulator";
};

/** Cumulative CPU tick counters over all cores. */
export interface CpuTicks {
  idle: number;
  total: number;
}

/** `LeaseOptions.cpuTimes` in production: the `os.cpus()` counters, so no process is spawned. */
export function osCpuTicks(): CpuTicks {
  let idle = 0;
  let total = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return { idle, total };
}

export interface LeaseOptions {
  dir: string;
  level: PressureSampler;
  /**
   * The machine-wide headroom step. When set, heavy capacity is `headroomCapacity(step, policy)` and `level` is only a
   * view of it (`defaultLeaseOptions` builds both from one sampler); when absent, capacity comes from `level` alone
   * (`warning` → `policy.heavyWarning`), a path for tests and callers that inject `level`; production callers always have it.
   */
  headroom?: HeadroomSampler;
  policy: PressurePolicy;
  /** The machine-wide ceiling of implementer sessions (`CO_LEASE_SESSION_SLOTS`, default 6); steps below 4 are capped by it. */
  sessionSlots?: number;
  /** The percentage of the machine's memory the heavy class leaves unbudgeted (`CO_LEASE_RESERVE_PCT`, default 25). */
  reservePct?: number;
  /** Bytes a heavy command with no weight of its own is charged, capped at the usable bytes (`CO_LEASE_UNMATCHED_GB`, default 4 GiB). Absent or not a positive number takes the default. */
  unmatchedBytes?: number;
  isAlive?(pid: number): boolean;
  /**
   * Wall-clock epoch milliseconds (default `Date.now`). It dates heartbeats, which are compared with mtimes the kernel
   * sets on writes, so any other clock (monotonic, scripted, offset) makes live holders read as stale and reaped.
   */
  now?(): number;
  sleep?(ms: number): Promise<void>;
  pollMs?: number;
  /** Overrides of the control loops' timings (`ControlTimings`); absent fields take `SUSPEND_MIN_STOP_MS`, `RESUMED_MIN_RUN_MS`, `GATE_CPU_WINDOW_MS` and `GATE_SETTLE_MS`. */
  control?: Partial<ControlTimings>;
  /** Whether the CPU rules are in force (`cpuRulesFromEnv`, `CO_LEASE_CPU_RULES`); absent means on. */
  cpuRules?: boolean;
  /** Reads the CPU tick counters for the gated tickets' CPU gate; absent, or a throw or empty read, means the CPU is unknown and passes. */
  cpuTimes?(): CpuTicks;
  /** The `CO_LEASE_HOLDER` id this process inherited; a live one admits a nested acquire at once. */
  inheritedHolderId?: string;
  /** The command line of a process group's leader (`ps -o command=` by default); throws when it cannot be read. `attempt()` compares it with a suspension record's `leader` before continuing a dead owner's group; absent, none is continued. */
  processCommand?(pgid: number): string;
  /** The start of a child, recorded on its holder for a halt to check before it signals. */
  processStart?(pid: number): number | undefined;
  /** A throw is warned about once per callback and never changes what the lease does. */
  onEvent?(e: LeaseEvent): void;
  warn?(msg: string): void;
}

/** `"high"` puts a heavy-queue waiter ahead of every normal one; absent or `"normal"` is the first-come order. */
export type LeasePriority = "normal" | "high";

/**
 * What a holder file records about the request; `label` replaces `command` when given. `detached` records a holder
 * for a process that is not this one (hook mode): `id` is used as the holder id and must match `[A-Za-z0-9_-]{1,160}`,
 * `sessionPid` is the liveness PID and must be a positive integer, and `expiresAt` must be finite (acquiring throws a
 * `TypeError` otherwise); no heartbeat runs. `expiresAt` is read when the holder is written, so it may be a getter that
 * counts from admission. Acquiring an `id` whose holder is already live admits at once without a second holder or count:
 * two hook installs handling one call share one slot, and the borrowed handle's `release` does nothing.
 */
export interface HolderMeta {
  command: string;
  label?: string;
  /** The label the caller gave for the job, as `"<owner>: <what>"` by convention; the only label recorded on events and on the holder record (`label` is display text for `command`, which heavy-queue defaults to `"unlabelled"`). Heavy and simulator classes only; cut to 200 characters. Never filled from command text. */
  jobLabel?: string;
  cwd: string;
  detached?: { id: string; sessionPid: number; expiresAt: number };
  /** Admit only while heavy-queue's gates pass (the average CPU busy share under 0.90, nothing suspended, `GATE_SETTLE_MS` since the last gated start), or when nothing is live. Set only by the heavy-queue front end. */
  gated?: boolean;
  /** Marks a holder whose front end owns its process group and may suspend it under overload. Set only by the heavy-queue front end. */
  suspendable?: boolean;
  /** Heavy class only: `"high"` puts a waiter's ticket (`acquireLease`) ahead of every normal ticket whatever their `seq`, and tickets of one priority keep `seq` order. It changes who goes next, never how much runs at once. `tryAcquireLease` writes no ticket, so the field does not order it, but a holder it admits still records `priority: "high"`. Set only by the heavy-queue front end; absent or `"normal"` is the first-come order. */
  priority?: LeasePriority;
  /** Heavy class only: the bytes of memory the command is expected to use. Absent, or not a positive number, takes the unmatched weight (`LeaseOptions.unmatchedBytes`). Ignored while the machine's memory is unknown. */
  weight?: number;
  /**
   * `acquireLease` only: the command runs tests or apps on an iOS simulator, so it takes the simulator slot (one at a time, FIFO with the same priority
   * rule) and then its heavy slot, both under one holder id, with one wait budget across the two. Only `command`, `label`, `cwd`, `priority` and `detached`
   * reach the simulator class; `gated`, `suspendable` and `weight` belong to the heavy slot. `tryAcquireLease` ignores it.
   */
  simulator?: true;
}

interface HolderRecord {
  id: string;
  pid: number;
  childPid?: number;
  /** The command's own process group, when its front end started it in one (for the watchdog and the suspender). */
  pgid?: number;
  /** When `childPid` started (`processStart`), recorded with `pgid`. */
  childStart?: number;
  /** The front end may suspend this holder's group. */
  suspendable?: true;
  /** Written only for a high holder; absent reads as normal. */
  priority?: "high";
  /** Heavy and simulator holders: the cut job label, or `null` when the caller gave none. Absent on a record an older build wrote, and on a sessions holder. */
  label?: string | null;
  command: string;
  cwd: string;
  startedAt: number;
  /** Detached holders only: epoch ms after which the holder is expired. */
  expiresAt?: number;
  level: PressureLevel;
  override?: true;
  /** Set while the holder's group is stopped; a gated ticket is not admitted while any live holder has it. */
  suspended?: true;
  /** Epoch ms the governor last resumed this holder; its run time for `suspendNewest` counts from the later of this and `startedAt`. */
  resumedAt?: number;
  /** Epoch ms an acquire claimed this suspended holder's group to continue it, its front end being dead; others skip it for `DEAD_OWNER_CLAIM_MS`. */
  claimedAt?: number;
  /** Bytes; absent means the unmatched weight. */
  weight?: number;
  /** A simulator holder only: the heavy holder its command runs under (the inherited `CO_LEASE_HOLDER`), whose heavy slot a command under this holder's id borrows. */
  parent?: string;
}

/** A live holder as `leaseStatus` reports it. */
export interface HolderInfo extends HolderRecord {
  ageSec: number;
  /** Set when a holder with a heartbeat is live only by its child PID: its front end has stopped beating, so it cannot tick. */
  silent?: true;
}

/** Bytes the live holders weigh and the bytes the budget allows (free memory less the reserve plus the settled holders' weight with a free reading, the step's share of the usable bytes without one); reported only while holders are weighed. */
export interface Weights {
  used: number;
  budget: number;
  /** The free-memory inputs of `budget` (`FreeBudget`), present only when a free reading was used. */
  free?: FreeBudget;
}

export interface LeaseStatus {
  level: PressureLevel;
  capacity: number;
  /** The headroom step, 0 to 4; derived from `level` when no `headroom` sampler is set. */
  step: number;
  /** The kernel signals behind the step; `null` after a failed guarded read, and when no `headroom` sampler is set. */
  signals: MemorySignals | null;
  live: HolderInfo[];
  /** Set only in weight mode (class with a `budget`, machine memory known); count mode leaves it out. */
  weights?: Weights;
  /** Set by `leaseStatus` only: the session class's capacity at the same reading, and its live holders. */
  sessions?: { capacity: number; live: HolderInfo[] };
  /** Set by `leaseStatus` only, and only while a heavy ticket waits: the eligible tickets in admission order (high priority first, then `seq`). `ready` is absent on a ticket from a build that predates it, and `priority` on a normal one. */
  waiting?: WaitingTicket[];
  /** Set by `leaseStatus` only: the simulator slot's capacity at the same reading, its live holders, and (only while a simulator ticket waits) its eligible tickets in admission order. */
  simulator?: { capacity: number; live: HolderInfo[]; waiting?: WaitingTicket[] };
  /** Set only while the owner's halt is in force (by `leaseStatus`, and on the status a waiter's `onWait` gets). */
  halted?: HaltView;
}

/** A waiting ticket as `leaseStatus` reports it. */
export type WaitingTicket = {
  seq: number;
  label: string;
  gated: boolean;
  ready?: boolean;
  priority?: "high";
  /** Seconds the waiter has waited since its start: the wait its last refused poll recorded plus the ticket's age on the lease clock. Absent on a ticket from a build that records no `waitedMs`. */
  waitedSec?: number;
};

/**
 * A holder stays live only while this process's event loop runs its 30 s heartbeat, or while a child PID recorded
 * through `setChildPid` is alive. A caller that blocks the event loop for 90 s (`execSync`, `spawnSync`) without
 * recording a child is reaped while its command still runs, and stays out of the count until it releases.
 */
export interface LeaseHandle {
  /** `null` for an unleased (fail-open) handle. */
  id: string | null;
  leased: boolean;
  /**
   * `live` counts this holder. `weights` is set in weight mode: this holder's bytes, with `used` counting it. `simulator` is set when the command
   * also took the simulator slot: that class's live holders counting this one, and its capacity.
   */
  admission: { waitedMs: number; level: PressureLevel; live: number; capacity: number; override?: true; weights?: Weights & { weight: number }; simulator?: { live: number; capacity: number } };
  /** Env for the child command; the holder id is never put in `process.env`. */
  childEnv(): Record<string, string>;
  /**
   * Records the heavy command's PID right after an async spawn, so the holder stays live while that process runs,
   * even when this one is blocked or killed (up to the 2 h orphan bound). Ignored after release, for a value that is
   * not a positive integer, and once the holder has been reaped: a reaped holder's file is not recreated.
   */
  setChildPid(pid: number, pgid?: number): void;
  /** Sets or clears the holder's `suspended` mark, and records `resumedAt` when given (a resume); throws when the mark cannot be written or the holder is gone. Present on a holder this process owns. */
  setSuspended?(on: boolean, resumedAt?: number): void;
  release(outcome?: { exitCode?: number }): void;
}

export interface LeaseRefusal {
  refused: "max-wait" | "stopped" | "disk-full" | "halted";
  waitedMs: number;
  level: PressureLevel;
  /** The live holders of the class that refused. */
  live: number;
  /** `"simulator"` when the simulator slot refused (`live` counts its holders); absent when the heavy slot did. */
  slot?: "simulator";
  /** The out-of-space error code of a `disk-full` refusal. */
  code?: string;
  /** The owner's reason, on a `halted` refusal. */
  reason?: string;
}

/** What one reading of the machine step means for a holder class: the reading plus the capacity it allows that class. */
type Snapshot = HeadroomReading & { capacity: number };

/** A handle this module made: a holder it wrote also moves a detached holder's `expiresAt`, which `acquireLease` does for the simulator holder it takes first. */
interface HolderHandle extends LeaseHandle {
  /** Rewrites a detached holder's `expiresAt`; does nothing on a released or reaped holder, or one with a heartbeat. */
  setExpiresAt?(expiresAt: number): void;
  /** Set on a handle that borrows a holder this call did not write: its release frees nothing. */
  borrowed?: true;
}

type Attempt =
  | { kind: "admitted"; handle: HolderHandle; borrowed?: true }
  | ({ kind: "full" | "busy"; halted?: Halt } & Snapshot)
  | ({ kind: "error"; error: unknown } & Snapshot);

/**
 * A holder class: where its holders and FIFO tickets live under the lease directory, its capacity at a step given its
 * `ceiling`, and whether liveness is the heartbeat alone (`heartbeatOnly`) or also a detached holder's `expiresAt` and
 * a recorded child PID. A class with a `budget` (bytes at a step, given the usable bytes and, when known, the free-memory reading) admits by summed weight when
 * the machine's memory is known; one without counts holders. Everything that scans, queues and admits takes one, so the classes share one implementation.
 */
interface LeaseClass {
  /** Tags every event the class emits. */
  name: "heavy" | "sessions" | "simulator";
  holders: string;
  waiting: string;
  ceiling(opts: LeaseOptions): number;
  capacity(step: number, ceiling: number): number;
  budget?(step: number, usable: number, free?: FreeBudget): number;
  heartbeatOnly: boolean;
}

const HEAVY: LeaseClass = {
  name: "heavy",
  holders: "holders",
  waiting: "waiting",
  ceiling: (opts) => opts.policy.heavyCeiling,
  capacity: headroomCapacity,
  budget: heavyBudget,
  heartbeatOnly: false,
};

/** Engine implementer sessions: a stopped engine's `claude` children still answer `kill(pid, 0)`, so only the engine's heartbeat keeps a slot. */
const SESSIONS: LeaseClass = {
  name: "sessions",
  holders: "sessions",
  waiting: "sessions-waiting",
  ceiling: (opts) => opts.sessionSlots ?? DEFAULT_SESSION_SLOTS,
  capacity: sessionHeadroomCapacity,
  heartbeatOnly: true,
};

/** The iOS simulator slot: one holder at a time, none at step 0. Counted, never weighed; liveness is the heavy class's (a detached holder's `expiresAt`, a heartbeat, a recorded child PID). */
const SIMULATOR: LeaseClass = {
  name: "simulator",
  holders: "simulator",
  waiting: "simulator-waiting",
  ceiling: () => 1,
  capacity: simulatorCapacity,
  heartbeatOnly: false,
};

/** The machine step and its capacity for `cls`; with no `headroom` sampler, a step derived from the level (critical 0, warning `heavyWarning`, else 4). `fresh` bypasses every cache. */
function snapshot(opts: LeaseOptions, cls: LeaseClass, fresh = false): Snapshot {
  const ceiling = cls.ceiling(opts);
  if (opts.headroom) {
    const reading = fresh ? opts.headroom.fresh() : opts.headroom();
    return { ...reading, capacity: cls.capacity(reading.step, ceiling) };
  }
  const level = fresh ? opts.level.fresh() : opts.level();
  const step = level === "critical" ? 0 : level === "warning" ? Math.min(MAX_STEP, opts.policy.heavyWarning) : MAX_STEP;
  return { level, step, signals: null, capacity: cls.capacity(step, ceiling) };
}

/**
 * The single liveness rule. A detached holder (`expiresAt` set) is judged first and never by its heartbeat: it is
 * `expired` once `nowMs >= expiresAt` (so a forward clock step frees the slot early), or when `expiresAt` is more
 * than 660 s plus the 90 s heartbeat window ahead (so a backward step of up to 90 s never reaps a holder written
 * within the 660 s cap, and a larger one frees it early), else live while its
 * session PID (`pid`) is alive, and `dead-session` when not. Any other holder is live while its heartbeat is
 * fresh: `mtimeMs` within 90 s of `nowMs`, in either direction (the mutex's rule, so a small backward clock
 * step cannot reap a live holder, while a heartbeat dated further ahead is stale). Otherwise it is live only
 * while its child PID is alive and within the 2 h orphan bound, and else reaped as `stale-heartbeat`. The
 * wrapper PID is never consulted, so a recycled one cannot pin a slot. `null` is a file that is not a holder record.
 * A `heartbeatOnly` class (sessions) skips both the `expiresAt` branch and the child-PID fallback.
 */
function verdict(rec: HolderRecord | null, mtimeMs: number, nowMs: number, alive: (pid: number) => boolean, heartbeatOnly: boolean): "live" | ReapReason {
  if (!rec) return "corrupt";
  if (heartbeatOnly) return isWithinWindow(mtimeMs, nowMs, HEARTBEAT_STALE_MS) ? "live" : "stale-heartbeat";
  if (rec.expiresAt !== undefined) {
    if (nowMs >= rec.expiresAt || rec.expiresAt - nowMs > DETACHED_TTL_MAX_MS + HEARTBEAT_STALE_MS) return "expired";
    return alive(rec.pid) ? "live" : "dead-session";
  }
  if (isWithinWindow(mtimeMs, nowMs, HEARTBEAT_STALE_MS)) return "live";
  if (rec.childPid && alive(rec.childPid)) return Math.abs(nowMs - rec.startedAt) > ORPHAN_MAX_MS ? "orphan-bound" : "live";
  return "stale-heartbeat";
}

/** `read()`, or `undefined` when the path is gone. Any other error is an I/O error and throws. */
function unlessGone<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

const positive = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

function parseHolder(text: string): HolderRecord | null {
  try {
    const { priority, label, ...rec } = JSON.parse(text) ?? {};
    // A `priority` that is not the string "high" reads as absent, as on a ticket; a `label` that is neither a string nor null reads as absent, which is how an older build's record reads.
    return isPid(rec?.pid) && (rec.childPid === undefined || isPid(rec.childPid)) && typeof rec.startedAt === "number" && (rec.expiresAt === undefined || Number.isFinite(rec.expiresAt)) ? { ...rec, weight: positive(rec.weight), resumedAt: positive(rec.resumedAt), claimedAt: positive(rec.claimedAt), childStart: positive(rec.childStart), ...(priority === "high" && { priority }), ...((typeof label === "string" || label === null) && { label }), parent: typeof rec.parent === "string" ? rec.parent : undefined } : null;
  } catch {
    return null;
  }
}

/**
 * Throws on an I/O error; a file released since the `readdir` is skipped, and only an unparseable or malformed one is corrupt.
 * Each entry is read through `readOwnFile`, so one that is not a regular file this user owns (a symlink, FIFO, directory or
 * another user's file) is skipped, never followed, waited on or reaped.
 */
function scanHolders(opts: LeaseOptions, cls: LeaseClass): { live: HolderInfo[]; dead: { id: string; reason: ReapReason }[] } {
  const { isAlive = pidAlive, now = Date.now } = opts;
  const dir = join(opts.dir, cls.holders);
  const found = { live: [] as HolderInfo[], dead: [] as { id: string; reason: ReapReason }[] };
  const names = unlessGone(() => readdirSync(dir)) ?? [];
  const nowMs = now();
  for (const name of names.filter((n) => n.endsWith(".json"))) {
    const entry = unlessGone(() => readOwnFile(join(dir, name)));
    if (entry === undefined) continue;
    const rec = parseHolder(entry.text);
    const v = verdict(rec, entry.mtimeMs, nowMs, isAlive, cls.heartbeatOnly);
    if (v === "live") found.live.push({ ...rec!, ageSec: Math.round((nowMs - rec!.startedAt) / 1000), ...(rec!.expiresAt === undefined && !isWithinWindow(entry.mtimeMs, nowMs, HEARTBEAT_STALE_MS) && { silent: true as const }) });
    else found.dead.push({ id: name.slice(0, -".json".length), reason: v });
  }
  return found;
}

/**
 * A waiter's place in line. `capacity` is what its owner last computed and `ready` whether its gates passed then;
 * `ceiling` and `override` are the inputs of that capacity (the owner's class ceiling, and whether its step was the per-process
 * override's), so a reader re-evaluates it at the current machine step instead of trusting a number that went stale when the step rose.
 * A ticket whose owner could not be admitted does not hold up the line. A ticket from a build that predates `capacity` and
 * `ready` counts, and one that predates `ceiling` is read by its recorded `capacity`.
 */
interface Ticket {
  seq: number;
  id: string;
  pid: number;
  label: string;
  gated: boolean;
  capacity?: number;
  ready?: boolean;
  ceiling?: number;
  override?: boolean;
  /** Bytes, recorded only while the machine's memory is known; absent means the unmatched weight. */
  weight?: number;
  /** Written only by a high waiter; a ticket from a build that predates it, and one whose value is anything but `"high"`, is normal. */
  priority?: "high";
  /** A simulator ticket only: its owner already holds (or borrows) a heavy slot, so a simulator holder that is still waiting for heavy yields to it. */
  holdsHeavy?: true;
  /** Whether the owner's last refused poll fit the budget (`attempt()`'s `fits`): the owner's own answer, since the reserve it was judged against comes from the owner's environment. Logged and read only for `blocked` events. */
  fits?: boolean;
  /** How long the owner had waited at its last poll, on its own clock. */
  waitedMs?: number;
}

/** A simulator ticket whose owner holds heavy goes ahead of every other, whatever the priorities, so a holder that yielded to it can never queue ahead of it again; then a high ticket goes ahead of every normal one; within a rank the older `seq` goes first. */
const ticketRank = (t: Pick<Ticket, "priority" | "holdsHeavy">): number => (t.holdsHeavy ? 0 : t.priority === "high" ? 1 : 2);
const byAdmission = (a: Ticket, b: Ticket): number => ticketRank(a) - ticketRank(b) || a.seq - b.seq;

function parseTicket(text: string): Ticket | null {
  try {
    const t = JSON.parse(text);
    if (!(Number.isFinite(t?.seq) && typeof t.id === "string" && isPid(t.pid))) return null;
    // A field of the wrong type reads as absent, so such a ticket counts instead of comparing as a string.
    const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    return { ...t, capacity: num(t.capacity), ceiling: num(t.ceiling), ready: typeof t.ready === "boolean" ? t.ready : undefined, override: t.override === true, weight: positive(t.weight), priority: t.priority === "high" ? "high" : undefined, holdsHeavy: t.holdsHeavy === true ? true : undefined, fits: typeof t.fits === "boolean" ? t.fits : undefined, waitedMs: num(t.waitedMs) };
  } catch {
    return null;
  }
}

/**
 * Under the mutex: removes the tickets of dead processes and unparseable files, and returns the rest. A ticket is
 * `eligible` while its mtime is within 15 s of the clock; a stale one (its waiter was stopped) is passed over, not reaped,
 * and keeps its `seq` for when the waiter resumes. An entry that is not a regular file this user owns is skipped, as in `scanHolders`.
 */
function scanTickets(opts: LeaseOptions, cls: LeaseClass, reap = true): (Ticket & { eligible: boolean; mtimeMs: number })[] {
  const { isAlive = pidAlive, now = Date.now } = opts;
  const dir = join(opts.dir, cls.waiting);
  const nowMs = now();
  const found: (Ticket & { eligible: boolean; mtimeMs: number })[] = [];
  for (const name of (unlessGone(() => readdirSync(dir)) ?? []).filter((n) => n.endsWith(".json"))) {
    const entry = unlessGone(() => readOwnFile(join(dir, name)));
    if (entry === undefined) continue;
    const t = parseTicket(entry.text);
    if (!t || !isAlive(t.pid)) {
      if (reap) rmSync(join(dir, name), { force: true });
    } else found.push({ ...t, eligible: isWithinWindow(entry.mtimeMs, nowMs, TICKET_FRESH_MS), mtimeMs: entry.mtimeMs });
  }
  return found;
}

/** Writes or refreshes a ticket, dating it on the lease clock before the rename so a reader never sees it with another mtime. */
function writeTicket(opts: LeaseOptions, cls: LeaseClass, t: Ticket): void {
  const file = join(opts.dir, cls.waiting, `${t.id}.json`);
  writeFileAtomic(file, JSON.stringify(t), { mtimeMs: (opts.now ?? Date.now)() });
}

interface CpuSample {
  at: number;
  ticks: CpuTicks;
}

interface CpuReading extends CpuSample {
  busy: number | null;
  /** The gate's recent readings, oldest first, for its window average. Optional: a file an older build wrote, or one a build without the gate rewrote, has none, and the gate then reads the short reading as before. */
  samples?: CpuSample[];
}

const isTicks = (t: unknown): t is CpuTicks => Number.isFinite((t as CpuTicks | undefined)?.idle) && Number.isFinite((t as CpuTicks | undefined)?.total);

function parseCpuReading(text: string): CpuReading | null {
  try {
    const r = JSON.parse(text);
    if (!(Number.isFinite(r?.at) && isTicks(r.ticks) && (r.busy === null || Number.isFinite(r.busy)))) return null;
    // A malformed sample is dropped, not the reading: the short reading does not depend on them.
    const samples = Array.isArray(r.samples) ? r.samples.filter((x: CpuSample) => Number.isFinite(x?.at) && isTicks(x.ticks)) : undefined;
    return { at: r.at, ticks: r.ticks, busy: r.busy, ...(samples && { samples }) };
  } catch {
    return null;
  }
}

/** The most samples `cpu.json` keeps: the gate polls every few seconds, so a window of a minute never needs more. */
const CPU_SAMPLES_MAX = 40;

/**
 * The CPU busy share, under the mutex: 1 minus the idle share of the ticks since the reading in `cpu.json`. A reading
 * under 2 s old is returned as stored, one 2 to 10 s old is the base of a new delta (and is replaced), and an older,
 * future-dated or missing one is replaced and yields `null`, so the next poll has a delta. Unknown CPU reads as 0 (idle).
 */
export function cpuBusy(opts: LeaseOptions, nowMs: number): number | null {
  return cpuReadings(opts, nowMs).busy;
}

/**
 * `cpuBusy`, and with `windowMs` the gate's average too, under the mutex. The short reading is `cpuBusy`'s, unchanged. With a window, this poll's ticks join the
 * `samples` kept in `cpu.json` (one per `CPU_REUSE_MS` at most, none older than the window, at most `CPU_SAMPLES_MAX`), and `average` is the busy share between the oldest of them and now:
 * null while that is under half the window (so a gate with no history reads the short reading, as it did before the window), after a counter reset, and with the CPU unknown (which reads as idle, as `busy` does).
 * Without a window the samples are carried over as found, so the suspender's short reads never cut the gate's history; a future-dated one is dropped, like a future-dated reading.
 */
function cpuReadings(opts: LeaseOptions, nowMs: number, windowMs?: number): { busy: number | null; average: number | null } {
  let ticks: CpuTicks | undefined;
  try {
    ticks = opts.cpuTimes?.();
  } catch {
    return { busy: 0, average: 0 };
  }
  if (!ticks || !(ticks.total > 0)) return { busy: 0, average: 0 };
  const file = join(opts.dir, "cpu.json");
  const record = readLeaseRecord(opts.dir, "cpu.json");
  const prev = record && parseCpuReading(record.text);
  const age = prev ? nowMs - prev.at : -1;
  const kept = (prev?.samples ?? []).filter((x) => x.at <= nowMs && ticks.total >= x.ticks.total);
  const last = kept.at(-1);
  const samples = windowMs === undefined ? kept : [...kept.filter((x) => nowMs - x.at <= windowMs), ...(last && nowMs - last.at < CPU_REUSE_MS ? [] : [{ at: nowMs, ticks }])].slice(-CPU_SAMPLES_MAX);
  const base = windowMs === undefined ? undefined : samples[0];
  const average = base && windowMs !== undefined && nowMs - base.at >= windowMs / 2 && ticks.total > base.ticks.total ? 1 - (ticks.idle - base.ticks.idle) / (ticks.total - base.ticks.total) : null;
  const withSamples = (r: { at: number; ticks: CpuTicks; busy: number | null }): string => JSON.stringify({ ...r, ...(samples.length > 0 && { samples }) });
  if (prev && age >= 0 && age < CPU_REUSE_MS) {
    if (windowMs !== undefined) writeFileAtomic(file, withSamples({ at: prev.at, ticks: prev.ticks, busy: prev.busy }));
    return { busy: prev.busy, average };
  }
  const span = prev ? ticks.total - prev.ticks.total : 0;
  const busy = prev && age >= 0 && age <= CPU_DELTA_MAX_MS && span > 0 ? 1 - (ticks.idle - prev.ticks.idle) / span : null;
  writeFileAtomic(file, withSamples({ at: nowMs, ticks, busy }));
  return { busy, average };
}

/** Whether `ms` has passed since the mark `name` in the lease directory; a missing mark, or one from the future, reads as elapsed. */
export function markElapsed(dir: string, name: string, nowMs: number, ms: number): boolean {
  const markedAt = unlessGone(() => statSync(join(dir, name)).mtimeMs);
  return markedAt === undefined || markedAt > nowMs || nowMs - markedAt >= ms;
}

/** Stamps the mark `name` in the lease directory with `nowMs`. */
export function writeMark(dir: string, name: string, nowMs: number): void {
  writeFileAtomic(join(dir, name), "", { mtimeMs: nowMs });
}

/**
 * The gates of a gated ticket, each true when it failed; the ticket passes them when none did. Called only for a gated waiter, and `cpuBusy` always runs,
 * since each poll keeps `cpu.json`'s delta fresh; a `lastAdmit` mark from the future reads as elapsed, and an unknown CPU share fails.
 */
function gateFailures(opts: LeaseOptions, live: HolderInfo[], nowMs: number): GateFailures {
  const { cpuWindowMs, settleMs } = controlOf(opts);
  const { busy, average } = cpuReadings(opts, nowMs, cpuWindowMs);
  const spaced = markElapsed(opts.dir, "lastAdmit", nowMs, settleMs);
  const reading = average ?? busy;
  const rules = opts.cpuRules !== false;
  return { cpu: rules && !(reading !== null && reading < GATE_CPU_BUSY), spacing: !spaced, suspended: rules && live.some((h) => h.suspended) };
}

const byAge = (a: HolderInfo, b: HolderInfo): number => a.startedAt - b.startedAt || (a.id < b.id ? -1 : 1);

/** Writes the lease's record for `pgid`; false when the owner's record is there. A leftover with `by: "lease"` on a group that is running is replaced (the record is written before the signal, so a front end that died between the two leaves one). */
function recordSuspension(dir: string, record: SuspensionRecord): boolean {
  try {
    writeSuspension(dir, record);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    if (!removeLeaseSuspension(dir, record.pgid)) return false;
    writeSuspension(dir, record);
  }
  return true;
}

/**
 * One tick of a suspendable holder's front end: suspends `handle`'s own group, `pgid`, when `handle` is the newest suspendable running holder
 * and the machine is overloaded; true when `stop` ran and sent the signal. The signals are sampled before the mutex; under it the CPU
 * busy share (`cpuBusy`, null never triggers), the 15 s `lastSuspend` mark and the ranking are read, and the record (`by: "lease"`, written through
 * `suspensions.ts`), the holder mark and the mark are written in that order; `stop` (SIGSTOP of `pgid`) runs after the mutex is released.
 * A running group therefore always has a record and a mark by the time it stops. An owner's record on the group means no mark and no signal.
 * A failed write or a `stop` that returns false or throws takes the record and the mark back. Never the oldest running holder, never one
 * under 20 s old, never one resumed under `RESUMED_MIN_RUN_MS` ago, and more holders than the step allows is not a trigger. `leader` is the group leader's command, for the record.
 */
export function suspendNewest(opts: LeaseOptions, handle: LeaseHandle, pgid: number, leader: string | null, stop: (pgid: number) => boolean): boolean {
  // The owner's halt stops the jobs itself; a stop of the lease's during one would make a group the lease's.
  if (!handle.setSuspended || readHalt(opts.dir)) return false;
  // The owner's record is read before the mutex, beside the step snapshot: it settles the tick, and the lease never writes over it.
  const held = suspensionOf(opts.dir, pgid);
  if (held && !isLeaseRecord(held)) return false;
  const { step, signals } = snapshot(opts, HEAVY);
  const lock = tryLockOnce(join(opts.dir, ".mutex"), { staleAfterMs: MUTEX_STALE_MS, now: opts.now });
  if (!lock) return false;
  const undo = (): void => {
    try {
      handle.setSuspended!(false);
    } finally {
      removeSuspension(opts.dir, pgid);
    }
  };
  let go = false;
  let why = "";
  try {
    const nowMs = (opts.now ?? Date.now)();
    const busy = cpuBusy(opts, nowMs);
    const free = signals?.freePct;
    why = [
      step === 0 && "step 0",
      opts.cpuRules !== false && busy !== null && busy >= SUSPEND_CPU_BUSY && `CPU ${Math.round(busy * 100)}% busy`,
      free !== undefined && free <= SUSPEND_FREE_PCT && `${free}% memory free`,
    ].filter(Boolean).join(", ");
    if (why && markElapsed(opts.dir, "lastSuspend", nowMs, SUSPEND_SPACING_MS)) {
      // A group with any record is stopped, whoever stopped it, except this one's own (a leftover lease record is replaced).
      const stopped = new Set(readSuspensions(opts.dir).map((r) => r.pgid));
      const running = scanHolders(opts, HEAVY).live.filter((h) => !h.suspended && (h.id === handle.id || h.pgid === undefined || !stopped.has(h.pgid))).sort(byAge);
      const newest = running.slice(1).filter((h) => h.suspendable).at(-1);
      // A resumedAt after now is read as absent, like a future-dated mark in `markElapsed`: it must not hold the newest holder, and with it every suspension, until the clock catches up.
      const resumedAt = newest?.resumedAt !== undefined && newest.resumedAt <= nowMs ? newest.resumedAt : 0;
      // A holder that was resumed (by the lease, or by its owner) runs `resumedMinRunMs` before it can be stopped again; one never resumed, `SUSPEND_MIN_RUN_MS` from its start.
      if (newest?.id === handle.id && nowMs - newest.startedAt >= SUSPEND_MIN_RUN_MS && (resumedAt === 0 || nowMs - resumedAt >= controlOf(opts).resumedMinRunMs)) {
        const at = new Date(nowMs).toISOString();
        go = recordSuspension(opts.dir, { pgid, by: "lease", reason: why, at, remindAt: new Date(nowMs + SUSPEND_REMIND_MS).toISOString(), leader });
        if (go) {
          try {
            handle.setSuspended(true);
            writeMark(opts.dir, "lastSuspend", nowMs);
          } catch (err) {
            undo();
            throw err;
          }
        }
      }
    }
  } finally {
    lock.release();
  }
  if (!go) return false;
  let stopped = false;
  try {
    stopped = stop(pgid);
  } finally {
    if (!stopped) undo();
  }
  if (stopped) emit(opts, HEAVY, { type: "suspend", id: handle.id!, pgid, reason: why });
  return stopped;
}

/**
 * One tick of a suspended holder's front end: continues `handle`'s own group, `pgid`, when `handle` is the oldest suspended holder whose front end
 * can tick (alive and not `silent`; a dead owner's group is `attempt()`'s to continue, and a stopped front end's group stays stopped) and the machine
 * has recovered, and returns `"resumed"`. The signals are sampled before the mutex; under it the decision is made and `cont` (SIGCONT of `pgid`) runs
 * after it is released, then the holder's mark is cleared, then the record is removed, so a crash leaves a mark or a record on a running group and never
 * a stopped group without either. Recovered is the holder having been stopped for `SUSPEND_MIN_STOP_MS` (by the record's own `at`; one in the future reads as long enough; a stop whose reason names only memory or step 0 is not held for it, since it frees no CPU and a stopped job only gets paged out), CPU busy under 0.80 (`cpuBusy`; null means not yet), in count mode a free percentage above 20 (none
 * means not yet; in weight mode the room test below is stricter, since it cannot hold inside the reserve), a step of at least 1, and room: the weights
 * `weigh` gives the running holders plus this one fit its budget, with admission's slack. When no other holder is running, the minimum stop, the CPU test, step 0 and room do not
 * apply (the stopped holder would otherwise hold the whole line while load outside the lease keeps the CPU up), but memory still does: in weight mode free memory above the reserve (`weigh`'s `FreeBudget`), or without a free reading a budget above 0.
 * When the group has no record of the lease's (the owner resumed it, or replaced the record with their own) the mark is cleared at once, whatever the
 * load, with no signal and no mutex, and the result is `"cleared"`; the record is checked again right before `cont`, which narrows the window in which
 * an owner's suspend between the decision and the signal is undone. A `cont` that reports the group gone still clears the mark and the record.
 * Every exit that clears the mark, `"cleared"` included, stamps `resumedAt` with the same write, so an owner's resume gets the `RESUMED_MIN_RUN_MS` run time too. The stamp
 * is written after the `SIGCONT` (or, on `"cleared"`, with no signal) and outside the mutex, which is safe: only a holder's own front end suspends its group,
 * synchronously in the tick that is running this call, and the mark stays set until that one write clears it and stamps `resumedAt`.
 */
export function resumeOldest(opts: LeaseOptions, handle: LeaseHandle, pgid: number, cont: (pgid: number) => boolean): "resumed" | "cleared" | undefined {
  if (!handle.setSuspended) return undefined;
  const held = leaseSuspension(opts.dir, pgid);
  if (!held) {
    handle.setSuspended(false, (opts.now ?? Date.now)());
    return "cleared";
  }
  // During a halt the lease continues nothing.
  if (readHalt(opts.dir)) return undefined;
  const snap = snapshot(opts, HEAVY);
  const lock = tryLockOnce(join(opts.dir, ".mutex"), { staleAfterMs: MUTEX_STALE_MS, now: opts.now });
  if (!lock) return undefined;
  let why = "";
  try {
    const nowMs = (opts.now ?? Date.now)();
    const busy = cpuBusy(opts, nowMs);
    // The record's own `at` dates the stop (`parseSuspension` refuses one that is not a date); one in the future reads as long enough, like a future-dated mark in `markElapsed`.
    const stoppedAt = Date.parse(held.at);
    // The minimum stop is there to stop CPU flapping; a stop for memory or step 0 frees no CPU and only gives the pager time to push the job out, so it is not held for.
    const forCpu = /\bCPU\b/.test(held.reason) || !/memory free|step 0/.test(held.reason);
    const rules = opts.cpuRules !== false;
    const stoppedLongEnough = !rules || !forCpu || stoppedAt > nowMs || nowMs - stoppedAt >= controlOf(opts).minStopMs;
    const { live } = scanHolders(opts, HEAVY);
    // A suspended holder whose front end cannot tick does not hold the line: one whose front end is gone is `attempt()`'s to continue, and one that has stopped beating (a stopped shell) stays stopped, as its owner left it.
    // The caller's own holder can tick by definition, whatever its last beat says.
    const [oldest] = live.filter((h) => h.suspended && (h.id === handle.id || (!h.silent && (opts.isAlive ?? pidAlive)(h.pid)))).sort(byAge);
    const running = live.filter((h) => !h.suspended);
    // With nothing else running, stopping this holder relieves no leased load (the CPU reading is work outside the lease), and a stopped holder is live: gated tickets are not ready and the count refuses every acquire. So it resumes whatever the CPU and the minimum stop; the memory test below still holds.
    const alone = running.length === 0;
    if (oldest?.id === handle.id && (alone || (stoppedLongEnough && (!rules || (busy !== null && busy < RESUME_CPU_BUSY))))) {
      // Weighed over the holders summed below only: another suspended holder's weight would otherwise be added back to the free budget without being charged against it.
      const { usable, budget, of, free } = weigh(opts, HEAVY, snap, [...running, oldest]);
      const freePct = snap.signals?.freePct;
      const room = alone || running.reduce((sum, h) => sum + of(h), of(oldest)) <= budget * (1 + 1e-12);
      // In weight mode room is the memory test; alone, where room is waived, free memory must still clear the reserve.
      const memory = usable === undefined ? freePct !== undefined && freePct > RESUME_FREE_PCT : !alone || (free ? free.freeBytes > free.reserve : budget > 0);
      if (memory && room && (snap.step > 0 || alone)) why = `CPU ${busy === null ? "unknown" : `${Math.round(busy * 100)}%`} busy, step ${snap.step}`;
    }
  } finally {
    lock.release();
  }
  if (!why) return undefined;
  if (!leaseSuspension(opts.dir, pgid)) {
    handle.setSuspended(false, (opts.now ?? Date.now)());
    return "cleared";
  }
  if (cont(pgid)) emit(opts, HEAVY, { type: "resume", id: handle.id!, pgid, reason: why });
  handle.setSuspended(false, (opts.now ?? Date.now)());
  try {
    removeLeaseSuspension(opts.dir, pgid);
  } catch (err) {
    warn(opts, `lease: could not remove the suspension record for group ${pgid}: ${(err as Error).message}`);
  }
  return "resumed";
}

/** Under the mutex only: rewrites the holder file of `id` with `edit` applied, keeping its heartbeat mtime; a holder that is gone is left alone. */
function editHolder(opts: LeaseOptions, id: string, edit: (rec: HolderRecord) => void): void {
  const file = join(opts.dir, HEAVY.holders, `${id}.json`);
  const entry = unlessGone(() => readOwnFile(file));
  const rec = entry && parseHolder(entry.text);
  if (!entry || !rec) return;
  edit(rec);
  writeFileAtomic(file, JSON.stringify(rec), { mtimeMs: entry.mtimeMs });
}

/** A claim younger than `DEAD_OWNER_CLAIM_MS` holds; a future-dated one has expired. */
const claimHolds = (h: HolderRecord, nowMs: number): boolean => h.claimedAt !== undefined && h.claimedAt <= nowMs && nowMs - h.claimedAt < DEAD_OWNER_CLAIM_MS;

/**
 * Takes the mutex once and clears the `suspended` mark and the claim of a dead owner's holder under it. False when the mutex is busy or the write
 * fails: no holder file is written without the mutex, so the claim is left to expire and a later acquire takes the group again.
 */
function releaseClaim(opts: LeaseOptions, holder: HolderInfo): boolean {
  let lock: ReturnType<typeof tryLockOnce> = null;
  try {
    // Taking the mutex can itself fail (ENOSPC, EMFILE); that is one more way the claim is left to expire, never a throw out of attempt().
    lock = tryLockOnce(join(opts.dir, ".mutex"), { staleAfterMs: MUTEX_STALE_MS, now: opts.now });
    if (!lock) {
      warn(opts, `lease: could not clear the claim on group ${holder.pgid}: the lease mutex is busy; the claim expires in ${DEAD_OWNER_CLAIM_MS / 1000} s`);
      return false;
    }
    editHolder(opts, holder.id, (rec) => {
      delete rec.suspended;
      delete rec.claimedAt;
    });
    return true;
  } catch (err) {
    warn(opts, `lease: could not clear the claim on group ${holder.pgid}: ${(err as Error).message}`);
    return false;
  } finally {
    lock?.release();
  }
}

/**
 * After the mutex: continues the group of a suspended holder whose front end is gone. `attempt()` chose it and claimed it (`claimedAt`) under the
 * mutex, so no other acquire picks it while the claim holds. No resume gate applies, since only the owner's own tick could pass one. The group is
 * signalled only when the record's `leader` is the command `processCommand` now reads for the group; then the mark and the claim are cleared under
 * the mutex (`releaseClaim`) and the record is removed. A null leader, a missing or an owner's record, or a changed command means no signal: the
 * mark and the claim are cleared and the record stays for the watchdog. A lookup that throws means nothing more is done: the claim expires and a
 * later acquire tries again, and so does a `SIGCONT` that throws; at most one lookup runs per `attempt()`. When the clear fails the record is kept too, so the retake signals again. Never throws.
 */
function continueDeadOwner(opts: LeaseOptions, holder: HolderInfo): void {
  const pgid = holder.pgid!;
  let leader: string | null | undefined;
  let current: string | undefined;
  try {
    leader = leaseSuspension(opts.dir, pgid)?.leader;
    current = typeof leader === "string" ? opts.processCommand?.(pgid) : undefined;
  } catch (err) {
    warn(opts, `lease: could not read the leader of group ${pgid}: ${describeBoundedFailure(err, PROCESS_COMMAND_TIMEOUT_MS)}`);
    return;
  }
  const continued = current !== undefined && current === leader;
  if (continued) {
    try {
      if (signalGroup(pgid, "SIGCONT")) emit(opts, HEAVY, { type: "resume", id: holder.id, pgid, reason: "dead-owner" });
    } catch (err) {
      warn(opts, `lease: could not continue group ${pgid}: ${(err as Error).message}`);
      return;
    }
  }
  if (!releaseClaim(opts, holder) || !continued) return;
  try {
    removeLeaseSuspension(opts.dir, pgid);
  } catch (err) {
    warn(opts, `lease: could not continue group ${pgid}: ${(err as Error).message}`);
  }
}

const removeTicket = (opts: LeaseOptions, cls: LeaseClass, id: string): void => rmSync(join(opts.dir, cls.waiting, `${id}.json`), { force: true });

// Paste-safety for `status` output and the event log, not a security boundary: the lease does no shell parsing. Nothing
// after the first `=` or `://` is recorded, whatever the quoting, so `NAME=value` credentials and `user:token@` URLs are
// cut off. Secrets with neither marker before them (`-p pass`, `Authorization:` headers) are not; such callers pass a label.
const CUT = /=|:\/\//;

/** The one cut for a recorded label: the holder's `command` and the job label of the events and the record both go through it, so they cannot drift. */
const cutLabel = (text: string): string => text.slice(0, COMMAND_MAX);

/**
 * The fields that say whose job an event is about, for the heavy and simulator classes (never the sessions class, whose holders are not queue jobs):
 * `priority` always, and `label` exactly when the caller gave one. Command text never reaches an event: only a label the caller chose.
 */
function jobFields(cls: LeaseClass, { label, priority }: { label?: string | null; priority?: LeasePriority }): { priority?: LeasePriority; label?: string } {
  if (cls.name === "sessions") return {};
  return { priority: priority ?? "normal", ...(label != null && { label: cutLabel(label) }) };
}

/** `jobFields` from a holder record. A record without a `label` key was written by an older build (or is a sessions holder), so it gets no fields rather than reading as an unlabelled new job. */
const recordJobFields = (cls: LeaseClass, rec: Pick<HolderRecord, "label" | "priority">): { priority?: LeasePriority; label?: string } => (rec.label === undefined ? {} : jobFields(cls, rec));

/** The caller's label verbatim, else the command up to its first `=` or `://` plus `…`; then truncated. */
function recordedCommand({ command, label }: HolderMeta): string {
  if (label !== undefined) return cutLabel(label);
  const cut = CUT.exec(command);
  return (cut ? `${command.slice(0, cut.index + cut[0].length)}…` : command).slice(0, COMMAND_MAX);
}

function createHolder(opts: LeaseOptions, cls: LeaseClass, meta: HolderMeta, command: string, admission: LeaseHandle["admission"], holderId?: string, parent?: string): HolderHandle {
  const now = opts.now ?? Date.now;
  const { detached } = meta;
  const id = holderId ?? detached?.id ?? `${process.pid}-${randomBytes(4).toString("hex")}`;
  const file = join(opts.dir, cls.holders, `${id}.json`);
  const rec: HolderRecord = { id, pid: detached?.sessionPid ?? process.pid, command, cwd: meta.cwd, startedAt: now(), level: admission.level };
  if (detached) rec.expiresAt = detached.expiresAt;
  if (admission.override) rec.override = true;
  if (meta.suspendable) rec.suspendable = true;
  if (meta.priority === "high") rec.priority = "high";
  if (cls.name !== "sessions") rec.label = meta.jobLabel === undefined ? null : cutLabel(meta.jobLabel);
  if (parent !== undefined) rec.parent = parent;
  if (positive(meta.weight) !== undefined) rec.weight = meta.weight;
  const write = (): void => writeFileAtomic(file, JSON.stringify(rec));
  write();
  let released = false;
  // A detached holder gets no heartbeat: its session PID and `expiresAt` keep it live.
  // Unref'd, so it never keeps the process alive. A file found gone was reaped: its heartbeat went stale (this event
  // loop stalled past 90 s, or the wall clock jumped) with no live child recorded. Such a holder stays out of the count
  // for the rest of its run, so neither the beat (utimes never creates) nor setChildPid recreates the file.
  const beat = detached ? undefined : setInterval(() => {
    try {
      const at = now() / 1000;
      utimesSync(file, at, at);
    } catch {
      // Reaped, which is final, or unwritable for now, which the next beat retries.
    }
  }, HEARTBEAT_MS);
  beat?.unref();
  return {
    id,
    leased: true,
    admission,
    childEnv: () => ({ CO_LEASE_HOLDER: id }),
    setChildPid(pid, pgid) {
      if (released || !isPid(pid)) return;
      rec.childPid = pid;
      if (pgid !== undefined && isPid(pgid)) rec.pgid = pgid;
      delete rec.childStart;
      const rewrite = (): void => {
        try {
          // Only a file still there is replaced; a reap between this check and the rename is not detected.
          if (unlessGone(() => statSync(file))) write();
        } catch {
          // The previous record still names this holder.
        }
      };
      rewrite();
      if (pgid === undefined || !isPid(pgid)) return;
      // Reading the start can take seconds, so the child is on the holder first: a front end killed meanwhile keeps its slot.
      const childStart = positive(opts.processStart?.(pid));
      if (childStart === undefined) return;
      rec.childStart = childStart;
      rewrite();
    },
    setExpiresAt(expiresAt) {
      if (released || rec.expiresAt === undefined || !unlessGone(() => statSync(file))) return;
      rec.expiresAt = expiresAt;
      write();
    },
    setSuspended(on, resumedAt) {
      if (released || !unlessGone(() => statSync(file))) throw new Error(`holder ${id} is gone`);
      if (on) rec.suspended = true;
      else delete rec.suspended;
      if (resumedAt !== undefined) rec.resumedAt = resumedAt;
      write();
    },
    release(outcome) {
      if (released) return;
      released = true;
      clearInterval(beat);
      try {
        unlinkSync(file);
      } catch {
        // Already reaped.
      }
      emit(opts, cls, { type: "release", id, heldMs: now() - rec.startedAt, ...(outcome?.exitCode !== undefined && { exitCode: outcome.exitCode }), ...recordJobFields(cls, rec) });
    },
  };
}

function borrowedHandle(id: string, level: PressureLevel, capacity: number, live: number): HolderHandle {
  return { id, leased: true, borrowed: true, admission: { waitedMs: 0, level, live, capacity }, childEnv: () => ({ CO_LEASE_HOLDER: id }), setChildPid() {}, release() {} };
}

/**
 * The one weight rule: bytes when the class has a `budget` and the reading carries the machine's memory (a holder without a weight takes
 * the unmatched weight, a fixed `unmatchedBytes` capped at `usable`), else every weight is 1 and the budget is the capacity, which is the count rule. With a free reading too,
 * the budget is free memory less the reserve plus the weight of the `live` holders older than `RAMP_MS` (younger ones have not grown into their
 * memory, so they are charged in full); without one it is the step's share of `usable`. `report` is the used/budget pair for the given
 * holders (with the `FreeBudget` inputs when asked, which `status` does), or `undefined` in count mode.
 */
function weigh(opts: LeaseOptions, cls: LeaseClass, { step, capacity = 0, signals }: Pick<Snapshot, "step" | "signals"> & Partial<Pick<Snapshot, "capacity">>, live: { weight?: number; startedAt: number }[]) {
  const memsize = positive(signals?.memsizeBytes);
  const usable = cls.budget && memsize !== undefined ? usableBytes(memsize, opts.reservePct ?? DEFAULT_RESERVE_PCT) : undefined;
  const unmatched = usable === undefined ? 1 : Math.min(positive(opts.unmatchedBytes) ?? DEFAULT_UNMATCHED_GB * 2 ** 30, usable);
  const of = (x: { weight?: number }): number => (usable === undefined ? 1 : (x.weight ?? unmatched));
  const freeNow = signals ? freeBytes(signals) : undefined;
  const nowMs = (opts.now ?? Date.now)();
  const free: FreeBudget | undefined =
    freeNow === undefined || usable === undefined ? undefined : { freeBytes: freeNow, reserve: memsize! - usable, settled: live.filter((h) => nowMs - h.startedAt >= RAMP_MS).reduce((sum, h) => sum + of(h), 0) };
  const budget = usable === undefined ? capacity : cls.budget!(step, usable, free);
  const report = (holders: { weight?: number }[], withFree = false): Weights | undefined =>
    usable === undefined ? undefined : { used: holders.reduce((sum, x) => sum + of(x), 0), budget, ...(withFree && free && { free }) };
  return { usable, budget, of, report, free };
}

/**
 * The halt that holds a new admission in `cls`, or `undefined`. Sessions are not affected. Neither is a command that inherits a live heavy holder's id
 * (`LeaseOptions.inheritedHolderId`): a job left running during a halt would otherwise deadlock on its own nested command. A live detached id is
 * borrowed before this is asked. `heavy-queue run` never borrows an ancestor hook slot, so one nested in a foreground hook command is held.
 */
function haltFor(opts: LeaseOptions, cls: LeaseClass): Halt | undefined {
  const halt = cls === SESSIONS ? undefined : readHalt(opts.dir);
  return halt && !heavyHolderOf(opts, opts.inheritedHolderId) ? halt : undefined;
}

/**
 * One admission attempt for a holder class: sample the step, then weigh and write holders under the mutex. Weights are bytes when the class
 * has a `budget` and the reading carries the machine's memory (the unmatched weight, a fixed `unmatchedBytes` capped at `usable`, stands in for a missing one),
 * else every weight is 1 and the budget is the capacity, which is the count rule. Admission is FIFO: a waiter (`ticketId` set) is
 * admitted when the live weights, those of the tickets that count as ahead of its own, and its own fit the budget, or when nothing
 * is live or ahead and the step is above 0 (a command heavier than the budget runs alone, and a head-of-line waiter blocks
 * lighter ones behind it), and a refused one writes or refreshes its ticket. Without a `ticketId` (`tryAcquireLease`) it is admitted
 * only when it fits and no ticket counts as ahead, and writes none. Caller code (`warn`, `onEvent`) runs only after the mutex is released,
 * so a slow callback cannot outlive its staleness window. While `haltFor` returns a halt nothing is admitted, the no-wedge case included, and only a
 * borrow of a live holder passes; a refused waiter still writes its ticket. `from` carries what the two acquires of a simulator command share: the id of the holder written, its `parent`, and whether its ticket `holdsHeavy`.
 */
function attempt(opts: LeaseOptions, cls: LeaseClass, meta: HolderMeta, waitedMs: number, ticketId?: string, blocked?: BlockedTracker, from?: Continuation): Attempt {
  const snap = snapshot(opts, cls);
  const { level, capacity } = snap;
  const overridden = (opts.headroom ?? opts.level).overridden?.() === true;
  const command = recordedCommand(meta);
  const reaped: { id: string; reason: ReapReason }[] = [];
  let orphan: HolderInfo | undefined;
  let blockedEvent: BlockedDetail & { id: string } | undefined;
  let r: Attempt;
  try {
    ensureOwnSubdir(opts.dir, cls.holders);
    ensureOwnSubdir(opts.dir, cls.waiting);
    const scan = scanHolders(opts, cls);
    if (opts.inheritedHolderId && scan.live.some((h) => h.id === opts.inheritedHolderId)) {
      return { kind: "admitted", handle: borrowedHandle(opts.inheritedHolderId, level, capacity, scan.live.length) };
    }
    const lock = tryLockOnce(join(opts.dir, ".mutex"), { staleAfterMs: MUTEX_STALE_MS, now: opts.now });
    if (!lock) return { kind: "busy", ...snap };
    try {
      const { live, dead } = scanHolders(opts, cls);
      for (const d of dead) {
        rmSync(join(opts.dir, cls.holders, `${d.id}.json`), { force: true });
        reaped.push(d);
      }
      // A writer killed between its write and rename leaves a uniquely named temp file: remove those of dead writers in this class's directories and the root. Only here, under the mutex; the scanners and `leaseStatus` never delete.
      for (const d of [cls.holders, cls.waiting, ""]) sweepDeadTemps(join(opts.dir, d), opts.isAlive ?? pidAlive);
      // The oldest suspended holder whose front end is gone (ESRCH; a stopped one is alive and is left alone) and that no other acquire holds a claim on; its group is continued after the mutex.
      const claimMs = (opts.now ?? Date.now)();
      if (cls === HEAVY && !readHalt(opts.dir)) orphan = live.filter((h) => h.suspended && h.pgid !== undefined && !claimHolds(h, claimMs) && !(opts.isAlive ?? pidAlive)(h.pid)).sort(byAge)[0];
      // Claimed under the mutex, so a concurrent acquire does not pick the same group while the claim holds; the mark stays until the leader lookup gives an answer.
      if (orphan) {
        try {
          editHolder(opts, orphan.id, (rec) => {
            rec.claimedAt = claimMs;
          });
        } catch {
          orphan = undefined; // Unclaimed: left for a later acquire, and the admission is unchanged.
        }
      }
      const { usable, budget, of: weightOf, report } = weigh(opts, cls, snap, live);
      const myWeight = weightOf({ weight: positive(meta.weight) });
      const weights = report([...live, { weight: myWeight }]);
      const admission = { waitedMs, level, live: live.length + 1, capacity, ...(overridden && { override: true as const }), ...(weights && { weights: { ...weights, weight: myWeight } }) };
      // A second hook install for the same call acquires the id the first one holds: that call is already admitted.
      if (meta.detached && live.some((h) => h.id === meta.detached!.id)) r = { kind: "admitted", handle: borrowedHandle(meta.detached.id, level, capacity, live.length), borrowed: true };
      else {
        const line = scanTickets(opts, cls);
        const mine = line.find((t) => t.id === ticketId);
        const seq = mine?.seq ?? Math.max(0, ...line.map((t) => t.seq)) + 1;
        const nowMs = (opts.now ?? Date.now)();
        const gated = meta.gated === true;
        // A ticket counts as ahead only while its owner could be admitted and its gates passed at its last poll. By count that is a slot by its own
        // capacity; by weight it is any step above 0, since a ticket heavier than the budget runs alone and so is the head of the line, not a bystander.
        // Its capacity is re-evaluated at the machine step now (the raw step is 0 under this reader's override), with the override only when its owner has it.
        const machineStep = overridden ? 0 : snap.step;
        const ticketStep = (t: Ticket): number => (t.override && machineStep === 0 ? 1 : machineStep);
        const ticketCapacity = (t: Ticket): number => (t.ceiling === undefined ? (t.capacity ?? Infinity) : cls.capacity(ticketStep(t), t.ceiling));
        const hasSlot = (t: Ticket): boolean => ticketCapacity(t) > live.length;
        const counts = (t: Ticket): boolean => (usable === undefined ? hasSlot(t) : ticketStep(t) > 0);
        // Ahead means earlier in admission order: a higher priority, or the same priority and an older `seq`. Without a ticket every other ticket is ahead.
        const mineRank = ticketRank({ priority: meta.priority === "high" ? "high" : undefined, holdsHeavy: from?.holdsHeavy });
        const isAhead = (t: Ticket): boolean => ticketId === undefined || ticketRank(t) < mineRank || (ticketRank(t) === mineRank && t.seq < seq);
        const others = line.filter((t) => t.eligible && t.id !== ticketId && isAhead(t) && counts(t));
        const ahead = others.filter((t) => t.ready !== false);
        // The heavy class's count capacity holds in both modes, for every acquire. Every ticket that could take a slot is ahead for it, ready or not, so an ungated
        // acquire cannot pass a gated waiter whose gates are shut; the bytes (`ahead`, below) reserve memory only for tickets that are ready to start.
        // The other classes have no gates, so their count is `fits` over `ahead`, as before.
        const slotsAhead = others.filter(hasSlot);
        const slotsFree = cls !== HEAVY || live.length + slotsAhead.length < capacity;
        const taken = [...live, ...ahead].reduce((sum, x) => sum + weightOf(x), 0);
        if (blocked?.takeJoinPoll()) {
          // Logging only, so a throw here (the outer catch would read it as an I/O error and fail open) must never change the decision. Read-only, from the lists this poll already holds.
          try {
            blocked.setJoined(
              describeJoin({
                waiting: line.filter((t) => t.eligible && t.id !== ticketId).length,
                ahead: ahead.length,
                live: live.length,
                ...(usable !== undefined && { aheadWeight: ahead.reduce((sum, x) => sum + weightOf(x), 0), liveWeight: live.reduce((sum, x) => sum + weightOf(x), 0) }),
              }),
            );
          } catch {
            // The depth is not recorded; the decision stands.
          }
        }
        // A relative slack of 1e-12 absorbs the rounding of the step's share of `usable` and is far below a byte.
        const fits = taken + myWeight <= budget * (1 + 1e-12) || (usable !== undefined && live.length + ahead.length === 0 && snap.step > 0);
        // The gates are machine-wide, so a gated waiter waits for every older gated ticket that could be admitted, however many slots are free:
        // FIFO holds among gated tickets, and the next gated start's settle time goes to the highest priority, then the oldest.
        const behindGated = gated && others.some((t) => t.gated);
        // No-wedge: with nothing live, the oldest gated ticket is admitted past its gates, except at step 0 (capacity 0 already refuses there; the clause keeps the rule true if a policy ever gives step 0 a slot).
        const gate = gated ? gateFailures(opts, live, nowMs) : undefined;
        const halted = haltFor(opts, cls);
        const ready = gate === undefined || !(gate.cpu || gate.spacing || gate.suspended) || (live.length === 0 && snap.step > 0);
        if (!halted && ready && !behindGated && fits && slotsFree && (ticketId !== undefined || ahead.length === 0)) {
          if (gated) writeMark(opts.dir, "lastAdmit", nowMs);
          r = { kind: "admitted", handle: createHolder(opts, cls, meta, command, admission, from?.holderId, from?.parent) };
          try {
            if (mine) removeTicket(opts, cls, mine.id);
          } catch {
            // The holder exists, so the admission stands; a ticket that stays is removed when the waiter returns, or reaped once it exits.
          }
        } else {
          if (ticketId !== undefined) {
            writeTicket(opts, cls, { seq, id: ticketId, pid: process.pid, label: command, gated, capacity, ceiling: cls.ceiling(opts), ready: ready && !behindGated, fits, waitedMs, ...(from?.holdsHeavy && { holdsHeavy: true as const }), ...(meta.priority === "high" && { priority: "high" as const }), ...(overridden && { override: true }), ...(usable !== undefined && { weight: myWeight }) });
            if (blocked) {
              // Logging only, so a throw here (the outer catch would read it as an I/O error and fail open) must never change the refusal.
              try {
                // Read-only: nothing below feeds back into the admission above. `fits` with the tickets ahead removed, spelled as `fits` is (including its relative slack).
                const liveWeight = live.reduce((sum, x) => sum + weightOf(x), 0);
                const head = [...others].sort(byAdmission)[0];
                const detail = describeBlock({
                  halted: halted !== undefined,
                  fits,
                  slotsFree,
                  ready,
                  gate,
                  behindGated,
                  step: snap.step,
                  weighed: usable !== undefined,
                  budget,
                  taken,
                  wouldFitLiveOnly: (liveWeight + myWeight <= budget * (1 + 1e-12) || (usable !== undefined && live.length === 0 && snap.step > 0)) && live.length < capacity,
                  aheadCount: ahead.length,
                  heaviest: Math.max(0, ...[...live, ...ahead].map(weightOf)),
                  ...(head && { head: { seq: head.seq, ...(usable !== undefined && { weight: weightOf(head) }), ...(head.ready !== undefined && { ready: head.ready }), ...(head.fits !== undefined && { fits: head.fits }) } }),
                });
                if (blocked.record(waitedMs, detail)) blockedEvent = { id: ticketId, ...detail };
              } catch {
                // The poll's reasons are not recorded; its decision stands.
              }
            }
          }
          r = { kind: "full", ...snap, ...(halted && { halted }) };
        }
      }
    } finally {
      lock.release();
    }
  } catch (error) {
    r = { kind: "error", ...snap, error };
  }
  for (const { id, reason } of reaped) {
    if (reason === "orphan-bound") warn(opts, `lease: reaping holder ${id}: its child outlived the 2 h orphan bound`);
    emit(opts, cls, { type: "reap", id, reason });
  }
  if (blockedEvent) emit(opts, cls, { type: "blocked", waitedMs, level, step: snap.step, ...blockedEvent });
  if (r.kind === "admitted" && !r.borrowed) emit(opts, cls, { type: "acquire", id: r.handle.id!, ...r.handle.admission, step: snap.step, ...jobFields(cls, { label: meta.jobLabel, priority: meta.priority }), ...blocked?.summary(waitedMs), ...blocked?.joinedField() });
  if (orphan) continueDeadOwner(opts, orphan);
  return r;
}

/** The one default diagnostics writer, shared with the event sink. Messages carry their own `lease:` prefix. */
export function defaultWarn(msg: string): void {
  process.stderr.write(`${msg}\n`);
}

const failedCallbacks = new WeakSet<object>();

/** Runs a caller's `onEvent` or `warn`. A throw is warned about once per callback and never changes what the lease does. */
function guarded<T>(opts: LeaseOptions, callback: ((arg: T) => void) | undefined, arg: T): void {
  try {
    callback?.call(opts, arg);
  } catch (err) {
    if (!callback || failedCallbacks.has(callback)) return;
    failedCallbacks.add(callback);
    warn(opts, `lease: a callback threw and is ignored: ${String(err)}`);
  }
}

const warn = (opts: LeaseOptions, msg: string): void => guarded(opts, opts.warn ?? defaultWarn, msg);
const emit = (opts: LeaseOptions, cls: LeaseClass, e: LeaseEvent): void => guarded(opts, opts.onEvent, { ...e, class: cls.name });

/** An out-of-space error: the lease refuses instead of failing open, since unleased builds are the worst load on a full disk. Nothing is written to report it. */
const diskFullCode = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return code === "ENOSPC" || code === "EDQUOT" ? code : undefined;
};

function failOpen(opts: LeaseOptions, cls: LeaseClass, level: PressureLevel, capacity: number, waitedMs: number, reason: "mutex-busy" | "io-error", error?: unknown): LeaseHandle {
  warn(opts, `lease: unavailable (${reason}); running unleased`);
  const { code, message } = (error ?? {}) as { code?: string; message?: string };
  emit(opts, cls, { type: "fail-open", reason, waitedMs, ...(code !== undefined && { code }), ...(message !== undefined && { message }) });
  return { id: null, leased: false, admission: { waitedMs, level, live: 0, capacity }, childEnv: () => ({}), setChildPid() {}, release() {} };
}

/** Throws on a detached id, session PID or `expiresAt` that would write a holder the next scan reaps as corrupt: a caller's bug, not an I/O error to fail open on. */
function checkDetached(meta: HolderMeta): void {
  const d = meta.detached;
  if (!d) return;
  if (!HOLDER_ID.test(d.id)) throw new TypeError(`lease: detached holder id ${JSON.stringify(d.id)} is not 1 to 160 of [A-Za-z0-9_-]`);
  if (!isPid(d.sessionPid)) throw new TypeError(`lease: detached session PID ${String(d.sessionPid)} is not a positive integer below 2^31`);
  if (!Number.isFinite(d.expiresAt)) throw new TypeError(`lease: detached expiresAt ${String(d.expiresAt)} is not a finite number`);
}

/** A single non-blocking attempt: a handle, or `null` when not admitted this poll (a full disk included: it is never failed open, and emits a `timeout` event with `refused: "disk-full"`). Throws a `TypeError` on an invalid detached id, session PID or `expiresAt`. */
export function tryAcquireLease(opts: LeaseOptions, meta: HolderMeta): LeaseHandle | null {
  checkDetached(meta);
  const r = attempt(opts, HEAVY, meta, 0);
  if (r.kind === "admitted") return r.handle;
  const code = r.kind === "error" ? diskFullCode(r.error) : undefined;
  if (code !== undefined) {
    emit(opts, HEAVY, { type: "timeout", refused: "disk-full", waitedMs: 0, ...jobFields(HEAVY, { label: meta.jobLabel, priority: meta.priority }) });
    return null;
  }
  return r.kind === "error" && r.level !== "critical" && !haltFor(opts, HEAVY) ? failOpen(opts, HEAVY, r.level, r.capacity, 0, "io-error", r.error) : null;
}

/** Live holders of `cls`, or none when the directory cannot be read. */
function liveOf(opts: LeaseOptions, cls: LeaseClass): HolderInfo[] {
  try {
    return scanHolders(opts, cls).live;
  } catch {
    return [];
  }
}

/** The eligible tickets of `cls` in admission order (high priority first, then `seq`), read without the mutex and without removing any (status deletes nothing); an I/O error reads as none. */
function waitingOf(opts: LeaseOptions, cls: LeaseClass): Pick<LeaseStatus, "waiting"> {
  try {
    const nowMs = (opts.now ?? Date.now)();
    // `waitedMs` was measured on the lease clock just before the ticket was dated on it, so the age since that write is the time since the poll. Rounded to the millisecond first, so the clock's sub-millisecond noise never drops a second.
    const waitedSec = (t: { waitedMs?: number; mtimeMs: number }): number | undefined => (t.waitedMs === undefined ? undefined : Math.max(0, Math.floor(Math.round(t.waitedMs + (nowMs - t.mtimeMs)) / 1000)));
    const waiting = scanTickets(opts, cls, false).filter((t) => t.eligible).sort(byAdmission).map((t) => ({ seq: t.seq, label: t.label, gated: t.gated, ...(t.ready !== undefined && { ready: t.ready }), ...(t.priority && { priority: t.priority }), ...(waitedSec(t) !== undefined && { waitedSec: waitedSec(t)! }) }));
    return waiting.length > 0 ? { waiting } : {};
  } catch {
    return {};
  }
}

const statusOf = (opts: LeaseOptions, cls: LeaseClass, snap: Snapshot): LeaseStatus => {
  const { level, capacity, step, signals } = snap;
  const live = liveOf(opts, cls);
  const weights = weigh(opts, cls, snap, live).report(live, true);
  return { level, capacity, step, signals, live, ...(weights && { weights }) };
};

/**
 * Polls (3 s ± 1 s, never spinning) until admitted, in the order waiters arrived: each waits behind a ticket in
 * `<dir>/waiting/`, which it removes when it is admitted, when it gives up and when this returns or throws. `stopWhen` is checked on every poll, and a stop is confirmed with a
 * `level.fresh()` re-read before it is returned, so one stale cached sample cannot end a wave. `onWait` runs on each poll
 * that neither admits nor refuses, and also receives `waitedMs`: the wait so far, measured on `LeaseOptions.now` the
 * same way as an admission's or refusal's `waitedMs`, so a progress line can throttle on it without a clock of its own.
 */
export async function acquireLease(opts: LeaseOptions, meta: HolderMeta, wait: LeaseWait = {}): Promise<LeaseHandle | LeaseRefusal> {
  checkDetached(meta);
  return meta.simulator ? acquireWithSimulator(opts, meta, wait) : acquire(opts, HEAVY, meta, wait, meta.detached?.id);
}

/** What a session holder records; it is never detached, gated or suspendable. */
export type SessionMeta = Pick<HolderMeta, "command" | "label" | "cwd">;

/**
 * `acquireLease` for one implementer session of an engine, from the machine-wide pool of the session row (`sessions/`,
 * FIFO tickets in `sessions-waiting/`; 6, 4, 2, 1 and 0 sessions at steps 4 to 0, capped by `LeaseOptions.sessionSlots`).
 * The holder lives in the calling process and stays live only while that process's 30 s heartbeat runs: a stopped engine
 * frees its slots after 90 s, whatever its `claude` children are doing. The stop rule is `wait.stopWhen`, as for a heavy
 * acquire, and it sees the session holders and capacity. Interactive sessions take no slot.
 */
export function acquireSessionLease(opts: LeaseOptions, meta: SessionMeta, wait: LeaseWait = {}): Promise<LeaseHandle | LeaseRefusal> {
  // Rebuilt field by field, so a caller's `detached`, `gated` or `weight` can never reach the session class.
  return acquire(opts, SESSIONS, { command: meta.command, cwd: meta.cwd, ...(meta.label !== undefined && { label: meta.label }) }, wait);
}

/** How long past the longest wait a detached simulator holder stays live while it waits for its heavy slot: the 60 s grace of hook mode. */
const DETACHED_WAIT_GRACE_MS = 60_000;

/** The heavy holder a simulator command runs under: the inherited id when it is live in the heavy class, else the `parent` that a live simulator holder of that id records when that parent is live there. */
function heavyHolderOf(opts: LeaseOptions, inherited: string | undefined): string | undefined {
  if (!inherited) return undefined;
  const heavy = liveOf(opts, HEAVY);
  if (heavy.some((h) => h.id === inherited)) return inherited;
  const parent = liveOf(opts, SIMULATOR).find((h) => h.id === inherited)?.parent;
  return parent !== undefined && heavy.some((h) => h.id === parent) ? parent : undefined;
}

/**
 * A simulator command's acquire: the simulator slot first, then a heavy slot, one wait budget (`maxWaitMs` counts from the start across the
 * two). A command waiting for a heavy slot holds the simulator slot, so a second simulator command cannot pass it. A refusal from the
 * simulator slot carries `slot: "simulator"`; one from the heavy slot gives the simulator slot back and names none.
 *
 * Ids. A simulator holder always has an id of its own: the detached id, else a fresh one, except that a command whose inherited id is
 * already a live simulator holder borrows it. A command that inherits a heavy holder's id (its parent holds heavy only) therefore waits
 * for the slot like any other, writes `simulator/<fresh>.json` with `parent` set to the heavy holder, borrows the parent's heavy slot, and
 * hands the fresh id to its children, which borrow both slots (heavy through `parent`). Siblings that inherit only the parent's id do not
 * share a record, so one finishing cannot free the slot under another.
 *
 * Deadlock. The classes are not a total order for a command that already holds heavy (a nested call): it takes simulator after heavy,
 * while an unrelated command takes simulator before heavy and may hold the slot while it waits for the heavy slot the parent fills. So
 * the unrelated command, which has not started its command, yields: a simulator ticket marked `holdsHeavy` makes a simulator holder that
 * is still waiting for heavy release the simulator slot and queue again (wound-wait), and the holder of heavy goes first.
 *
 * A detached simulator holder is written to outlive the heavy wait and its expiry moves to the command's own once the heavy slot is
 * taken. A simulator class that fails open (an I/O error in its directory) does not skip the heavy slot. `wait.signal` aborting gives the
 * simulator slot back at once. The simulator holder is not gated, suspendable or weighed: those belong to the heavy slot.
 */
async function acquireWithSimulator(opts: LeaseOptions, meta: HolderMeta, wait: LeaseWait): Promise<LeaseHandle | LeaseRefusal> {
  const now = opts.now ?? Date.now;
  const startMs = now();
  const { simulator: _simulator, ...heavyMeta } = meta;
  const { detached } = meta;
  const inherited = opts.inheritedHolderId;
  // What this command holds in heavy when it starts; its simulator ticket says so. It is read again once the simulator slot is taken, since the parent can end while the command waits.
  const heavyFrom = heavyHolderOf(opts, inherited);
  const borrowsSimulator = inherited !== undefined && liveOf(opts, SIMULATOR).some((h) => h.id === inherited);
  const holderId = detached?.id ?? (borrowsSimulator ? inherited : `${process.pid}-${randomBytes(4).toString("hex")}`);
  const deadline = (): number => Math.min(startMs + (wait.maxWaitMs ?? Infinity) + DETACHED_WAIT_GRACE_MS, now() + DETACHED_TTL_MAX_MS);
  const simMeta: HolderMeta = {
    command: meta.command,
    cwd: meta.cwd,
    ...(meta.label !== undefined && { label: meta.label }),
    ...(meta.jobLabel !== undefined && { jobLabel: meta.jobLabel }),
    ...(meta.priority !== undefined && { priority: meta.priority }),
    ...(detached && { detached: { id: detached.id, sessionPid: detached.sessionPid, get expiresAt() { return deadline(); } } }),
  };
  const onSimulatorWait = wait.onWait && ((s: LeaseStatus & { waitedMs: number }) => wait.onWait!({ ...s, slot: "simulator" }));
  let held: HolderHandle | undefined;
  const onAbort = (): void => held?.release();
  wait.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      const simulatorLine = new BlockedTracker();
      const simulator = await acquire(opts, SIMULATOR, simMeta, { ...wait, onWait: onSimulatorWait }, detached?.id, { startMs, holderId, tracker: simulatorLine, ...(heavyFrom !== undefined && { parent: heavyFrom, holdsHeavy: true as const }) });
      if (!("leased" in simulator)) return { ...simulator, slot: "simulator" };
      // The simulator class failed open: the command still takes its heavy slot.
      const heavyNow = heavyHolderOf(opts, inherited);
      const heavyOpts: LeaseOptions = { ...opts, inheritedHolderId: heavyNow };
      if (!simulator.leased) return await acquire(heavyOpts, HEAVY, heavyMeta, wait, detached?.id, { startMs, holderId });
      held = simulator;
      let yielded = false;
      // Only a holder this call wrote has a slot to give back, and only one that holds no heavy slot of its own waits on one.
      const yieldWhen = heavyNow !== undefined || simulator.borrowed ? undefined : (): boolean => (yielded = simulatorWaiterHoldsHeavy(opts));
      let heavy: HolderHandle | LeaseRefusal | undefined;
      try {
        heavy = await acquire(heavyOpts, HEAVY, heavyMeta, wait, detached?.id, { startMs, holderId, yieldWhen });
      } finally {
        if (!heavy || !("leased" in heavy)) simulator.release();
      }
      if (!("leased" in heavy)) {
        if (!yielded) return heavy;
        // Yielded: the budget ends it, and the next try waits one poll so the waiter it yielded to is admitted first.
        const waitedMs = now() - startMs;
        if (wait.maxWaitMs !== undefined && waitedMs >= wait.maxWaitMs) {
          const { level } = snapshot(opts, SIMULATOR);
          emit(opts, SIMULATOR, { type: "timeout", refused: "max-wait", waitedMs, level, ...jobFields(SIMULATOR, { label: meta.jobLabel, priority: meta.priority }), ...simulatorLine.joinedField() });
          return { refused: "max-wait", waitedMs, level, live: liveOf(opts, SIMULATOR).length, slot: "simulator" };
        }
        const pollMs = opts.pollMs ?? POLL_MS;
        await (opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))))(wait.maxWaitMs === undefined ? pollMs : Math.min(pollMs, wait.maxWaitMs - waitedMs));
        continue;
      }
      if (detached) simulator.setExpiresAt?.(detached.expiresAt);
      let released = false;
      return {
        id: simulator.id,
        leased: true,
        admission: { ...heavy.admission, simulator: { live: simulator.admission.live, capacity: simulator.admission.capacity } },
        childEnv: () => simulator.childEnv(),
        setChildPid(pid, pgid) {
          simulator.setChildPid(pid);
          heavy.setChildPid(pid, pgid);
        },
        ...(heavy.setSuspended && { setSuspended: (on: boolean, resumedAt?: number) => heavy.setSuspended!(on, resumedAt) }),
        release(outcome) {
          if (released) return;
          released = true;
          try {
            heavy.release(outcome);
          } finally {
            simulator.release(outcome);
          }
        },
      };
    }
  } finally {
    wait.signal?.removeEventListener("abort", onAbort);
  }
}

/** Whether an eligible simulator ticket belongs to a command that already holds heavy; an I/O error reads as none. */
function simulatorWaiterHoldsHeavy(opts: LeaseOptions): boolean {
  try {
    return scanTickets(opts, SIMULATOR, false).some((t) => t.eligible && t.holdsHeavy);
  } catch {
    return false;
  }
}

/** What the two acquires of a simulator command share: where the clock starts, the id and `parent` its simulator holder is written with, whether its ticket `holdsHeavy`, and a test (`yieldWhen`) that ends a refused wait early with a `stopped` refusal and no event. */
interface Continuation {
  startMs?: number;
  holderId?: string;
  parent?: string;
  holdsHeavy?: true;
  yieldWhen?: () => boolean;
  /** The waiter's record of its polls, when the caller reads it after the wait (the simulator command's refusal after a yield carries its `joined`). */
  tracker?: BlockedTracker;
}

async function acquire(opts: LeaseOptions, cls: LeaseClass, meta: HolderMeta, wait: LeaseWait, id?: string, from: Continuation = {}): Promise<HolderHandle | LeaseRefusal> {
  const ticketId = id ?? `${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    return await pollForLease(opts, cls, meta, wait, ticketId, from);
  } finally {
    try {
      removeTicket(opts, cls, ticketId);
    } catch {
      // A ticket that stays is reaped once this process exits.
    }
  }
}

/** `onWait`'s `slot` is `"simulator"` while the command waits for the simulator slot, and absent while it waits for a heavy one; `status` is then that class's. */
type LeaseWait = {
  maxWaitMs?: number;
  onWait?(s: LeaseStatus & { waitedMs: number; slot?: "simulator" }): void;
  stopWhen?(s: LeaseStatus): boolean;
  /** Aborting it ends the wait with a `stopped` refusal at the next poll, and gives back, at once and synchronously, the simulator slot a simulator command holds while it waits for its heavy slot. */
  signal?: AbortSignal;
  /** Ends the wait with a `halted` refusal at the first poll that finds the owner's halt, for a caller that cannot sit it out (the hook). Absent, the wait goes on through a halt. */
  stopOnHalt?: boolean;
};

async function pollForLease(opts: LeaseOptions, cls: LeaseClass, meta: HolderMeta, wait: LeaseWait, ticketId: string, from: Continuation): Promise<HolderHandle | LeaseRefusal> {
  const { now = Date.now, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)), pollMs = POLL_MS } = opts;
  const start = from.startMs ?? now();
  let busySince: number | undefined;
  const blocked = from.tracker ?? new BlockedTracker();
  const job = jobFields(cls, { label: meta.jobLabel, priority: meta.priority });
  for (;;) {
    const waitedMs = now() - start;
    if (wait.signal?.aborted) {
      const { level } = snapshot(opts, cls);
      emit(opts, cls, { type: "timeout", refused: "stopped", waitedMs, level, ...job, ...blocked.joinedField() });
      return { refused: "stopped", waitedMs, level, live: 0 };
    }
    const r = attempt(opts, cls, meta, waitedMs, ticketId, blocked, from);
    if (r.kind === "admitted") return r.handle;
    if (r.kind === "full" && from.yieldWhen?.()) return { refused: "stopped", waitedMs, level: r.level, live: 0 };
    // A busy poll says nothing about the halt for this waiter (it may borrow a holder), so it never ends the wait; it never fails open during a halt either.
    const halted = r.kind === "full" ? r.halted : haltFor(opts, cls);
    if (halted && wait.stopOnHalt && r.kind !== "busy") {
      emit(opts, cls, { type: "timeout", refused: "halted", waitedMs, ...job, ...blocked.summary(waitedMs), ...blocked.joinedField() });
      return { refused: "halted", waitedMs, level: r.level, live: 0, reason: halted.reason };
    }
    busySince = r.kind === "busy" ? (busySince ?? now()) : undefined;
    const code = r.kind === "error" ? diskFullCode(r.error) : undefined;
    if (code !== undefined) {
      emit(opts, cls, { type: "timeout", refused: "disk-full", waitedMs, ...job, ...blocked.summary(waitedMs), ...blocked.joinedField() });
      return { refused: "disk-full", waitedMs, level: r.level, live: 0, code };
    }
    if (r.level !== "critical" && !halted) {
      if (r.kind === "error") return failOpen(opts, cls, r.level, r.capacity, waitedMs, "io-error", r.error);
      if (busySince !== undefined && now() - busySince >= FAIL_OPEN_MS) return failOpen(opts, cls, r.level, r.capacity, waitedMs, "mutex-busy");
    }
    const status = { ...(r.kind === "error" ? { level: r.level, capacity: r.capacity, step: r.step, signals: r.signals, live: [] } : statusOf(opts, cls, r)), ...(halted && { halted: haltView(halted, now()) }) };
    const refuse = (refused: LeaseRefusal["refused"], level: PressureLevel, live: number): LeaseRefusal => {
      emit(opts, cls, { type: "timeout", refused, waitedMs, ...(refused === "stopped" && { level }), ...job, ...blocked.summary(waitedMs), ...blocked.joinedField() });
      return { refused, waitedMs, level, live };
    };
    if (wait.stopWhen?.(status)) {
      const confirmed = snapshot(opts, cls, true);
      if (wait.stopWhen({ ...status, ...confirmed })) return refuse("stopped", confirmed.level, status.live.length);
    }
    if (wait.maxWaitMs !== undefined && waitedMs >= wait.maxWaitMs) return refuse("max-wait", r.level, status.live.length);
    wait.onWait?.({ ...status, waitedMs });
    const jittered = Math.round(pollMs * (2 / 3 + Math.random() * (2 / 3)));
    await sleep(wait.maxWaitMs === undefined ? jittered : Math.min(jittered, wait.maxWaitMs - waitedMs));
  }
}

/**
 * Releases a detached holder by id from any process; idempotent. Returns whether a holder file was removed, and emits
 * one `release` event with `heldMs` for each class it removed one from (heavy, then simulator, the reverse of the order a simulator command takes
 * them). It removes only a valid detached record (one with `expiresAt`): a
 * wrapper's own holder and a corrupt file are left to their owner and the reaper. An id that is not 1 to 160 of
 * `[A-Za-z0-9_-]` names no holder, and a holders or lease directory that breaks the directory rule (a symlink, or
 * another user's) is not read, so neither can reach a file outside `holders/` or `simulator/`.
 */
export function releaseHolder(opts: LeaseOptions, id: string): boolean {
  if (!HOLDER_ID.test(id)) return false;
  const ownDir = (d: string): boolean => {
    const st = unlessGone(() => lstatSync(d));
    return st !== undefined && isOwnDir(st);
  };
  const remove = (cls: LeaseClass): boolean => {
    const dir = join(opts.dir, cls.holders);
    if (!ownDir(opts.dir) || !ownDir(dir)) return false;
    const file = join(dir, `${id}.json`);
    const text = unlessGone(() => readOwnFile(file))?.text;
    const rec = text === undefined ? null : parseHolder(text);
    if (rec?.expiresAt === undefined || unlessGone(() => (unlinkSync(file), true)) === undefined) return false;
    emit(opts, cls, { type: "release", id, heldMs: (opts.now ?? Date.now)() - rec.startedAt, ...recordJobFields(cls, rec) });
    return true;
  };
  return [HEAVY, SIMULATOR].map(remove).some(Boolean);
}

/** How often, and how many times at most, `haltQueue` tries the lease mutex: 5 s in all, under the 10 s after which a mutex is stale. */
const HALT_BARRIER_MS = 50;
const HALT_BARRIER_TRIES = 100;

/**
 * Halts the heavy queue until `resumeQueue`. A second halt keeps the first record (`already`) and emits nothing. The record is written first and
 * the lease mutex then taken once, so that an admission that had not seen the record has finished when this returns: a caller that lists
 * the live holders afterwards misses none. A mutex that stays busy or cannot be taken does not fail the halt. Throws when the record cannot be written.
 */
export async function haltQueue(opts: LeaseOptions, reason: string): Promise<{ halt: Halt; already: boolean }> {
  const { now = Date.now, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } = opts;
  const written = writeHalt(opts.dir, reason, now());
  if (!written.already) guarded(opts, opts.onEvent, { type: "halt", reason: written.halt.reason });
  try {
    for (let i = 0; i < HALT_BARRIER_TRIES; i++) {
      const lock = tryLockOnce(join(opts.dir, ".mutex"), { staleAfterMs: MUTEX_STALE_MS, now: opts.now });
      if (lock) {
        lock.release();
        break;
      }
      await sleep(HALT_BARRIER_MS);
    }
  } catch {
    // The halt is written; only the wait for an admission in flight is skipped.
  }
  return written;
}

/** Lifts the halt and returns it, or `undefined` when there was none. Throws when the record cannot be removed. */
export function resumeQueue(opts: LeaseOptions): Halt | undefined {
  const halt = removeHalt(opts.dir);
  if (halt) guarded(opts, opts.onEvent, { type: "halt-resume", haltedMs: Math.max(0, (opts.now ?? Date.now)() - Date.parse(halt.at)) });
  return halt;
}

/** Read-only: creates nothing, reaps nothing. Reports no live holders when the directory cannot be read. */
export function leaseStatus(opts: LeaseOptions): LeaseStatus {
  const snap = snapshot(opts, HEAVY);
  const halt = readHalt(opts.dir);
  return {
    ...(halt && { halted: haltView(halt, (opts.now ?? Date.now)()) }),
    ...statusOf(opts, HEAVY, snap),
    ...waitingOf(opts, HEAVY),
    sessions: { capacity: SESSIONS.capacity(snap.step, SESSIONS.ceiling(opts)), live: liveOf(opts, SESSIONS) },
    simulator: { capacity: SIMULATOR.capacity(snap.step, SIMULATOR.ceiling(opts)), live: liveOf(opts, SIMULATOR), ...waitingOf(opts, SIMULATOR) },
  };
}

/**
 * Production wiring: the real lease directory, the engine's own sampler and policy, and the `events.jsonl` sink. Creates nothing on disk.
 * `overrides.level` replaces the sampler (none is built, so the lease sizes capacity from that level alone: warning gives `heavyWarning`, 1, not the default step table's 3 or 2; a test-only path, and every production caller passes no `level`), and `overrides.warn` is the one writer for the lease, the sink,
 * the policy and the sampler it builds; without it each keeps its stderr default.
 * The writer is wrapped once so it cannot change what the lease does: a writer that throws is silenced (the line is dropped and nothing reports it), so pass a bound function,
 * and the returned `warn` is that wrapper, not the caller's function.
 */
/**
 * `CO_LEASE_CPU_RULES`: `off` (trimmed, any case) turns the CPU rules off, `on` or absent keeps them; anything else keeps them and is reported.
 * Off, a gated ticket waits on neither the CPU busy share nor a suspended holder, no holder is stopped for CPU, and a holder stopped for CPU resumes without the minimum stop or the CPU test; memory and step 0 keep their rules, and the CPU is still sampled.
 */
export function cpuRulesFromEnv(env: NodeJS.ProcessEnv = process.env, warn: (msg: string) => void = () => {}): boolean {
  const raw = env.CO_LEASE_CPU_RULES;
  if (raw === undefined) return true;
  const v = raw.trim().toLowerCase();
  if (v === "off") return false;
  if (v !== "on") warn(`ignoring invalid CO_LEASE_CPU_RULES=${JSON.stringify(raw)}; keeping on`);
  return true;
}

export function defaultLeaseOptions(
  env: NodeJS.ProcessEnv = process.env,
  overrides: { level?: PressureSampler; warn?: (msg: string) => void } = {},
): LeaseOptions {
  // One non-throwing writer for every consumer; policy and sampler lines get a `memory-pressure:` tag since the writer is not stderr's tagged default.
  const inject = overrides.warn;
  const safe = (msg: string): void => {
    try {
      inject?.(msg);
    } catch {
      // A diagnostics writer must never change what the lease does.
    }
  };
  const warn = inject && safe;
  const tagged = warn && ((msg: string): void => warn(`memory-pressure: ${msg}`));
  const dir = leaseDirectory(env);
  // One sampler is the source of truth: `level` (and `level.fresh`) is a view over it, unless the caller supplies its own level.
  let opts: LeaseOptions;
  const headroom = overrides.level ? undefined : defaultHeadroomSampler(env, {
        log: tagged,
        heavy: (step, signals) => {
          const { live } = scanHolders(opts, HEAVY);
          return { live: live.length, weights: weigh(opts, HEAVY, { step, signals }, live).report(live) };
        },
      });
  const level = overrides.level ?? levelView(headroom!);
  return (opts = {
    dir,
    level,
    ...(headroom && { headroom }),
    policy: pressurePolicyFromEnv(env, tagged),
    sessionSlots: sessionSlotsFromEnv(env, tagged),
    reservePct: reservePctFromEnv(env, tagged),
    unmatchedBytes: unmatchedBytesFromEnv(env, tagged),
    cpuRules: cpuRulesFromEnv(env, warn),
    inheritedHolderId: env.CO_LEASE_HOLDER || undefined,
    cpuTimes: osCpuTicks,
    processCommand: (pgid) => psField(pgid, "command", { timeoutMs: PROCESS_COMMAND_TIMEOUT_MS }),
    processStart,
    onEvent: leaseEventSink(dir, { warn }),
    warn,
  });
}
