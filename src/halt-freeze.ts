/**
 * What `heavy-queue halt` freezes and `heavy-queue resume` continues: the process groups of the running heavy-queue jobs and of
 * all their descendants. Every frozen group has a suspension record (`by: "halt"`) written before its signal, carrying the
 * members' pids and start times, so a reused pid is never signaled. `ps`, signals, sleep and the clock are injected.
 * No load-time side effects.
 */
import type { HolderInfo } from "./lease.js";
import type { StartRow } from "./ps.js";

/** How many scans a freeze makes at most, and how long it goes on for, before it reports what is left. */
export const FREEZE_MAX_PASSES = 20;
export const FREEZE_MAX_MS = 30_000;
/** How far apart two readings of one process's start time may be. */
export const START_TOLERANCE_MS = 2_000;

/** The process side of a freeze or a resume, all of it injected. */
export interface HaltProcessDeps {
  /** The output of `ps PS_START_ARGS` under `PS_START_ENV`; throws when it cannot be had. */
  ps: () => string;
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
}

export interface ResumeReport {
  continued: { label: string; groups: number; frozenSec: number }[];
  /** Jobs whose recorded processes no longer exist. */
  gone: { label: string; groups: number }[];
  /** Groups that could not be continued; their records are kept. */
  failed: { label: string; pgid: number; why: string }[];
  /** Stopped groups without a record, under a continued job, that were continued too. */
  strays: number[];
}

/** Freezes every running heavy-queue job while the halt record stands. Throws when this command's ancestry or the process table cannot be read. */
export async function freezeJobs(_input: HaltJobsInput): Promise<FreezeReport> {
  throw new Error("not implemented");
}

/** Whether a resume has anything to continue. */
export function hasHaltRecords(_dir: string): boolean {
  throw new Error("not implemented");
}

/** Continues what the halt froze, children before parents. Never removes the halt record. */
export function resumeJobs(_input: HaltJobsInput): ResumeReport {
  throw new Error("not implemented");
}

export type { StartRow };
