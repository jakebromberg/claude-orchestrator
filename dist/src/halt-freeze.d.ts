import { tryLockOnce, type FileLock } from "./file-lock.js";
import type { HaltRules } from "./halt-rules.js";
import type { HolderInfo } from "./lease.js";
/** How many scans a freeze makes at most while groups are still changing, and how long it goes on for, before it reports what is left. */
export declare const FREEZE_MAX_PASSES = 20;
export declare const FREEZE_MAX_MS = 30000;
/** How far apart two readings of one process's start time may be. */
export declare const START_TOLERANCE_MS = 2000;
/** The lock's file name in the lease directory. */
export declare const HALT_LOCK = ".halt.lock";
/** How long a lock whose owner is alive must go without a refresh to be taken over; a dead owner's is taken at once. */
export declare const HALT_LOCK_STALE_MS = 60000;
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
    frozen: {
        label: string;
        job?: string;
        ageSec: number;
        groups: number;
    }[];
    /** Jobs left running. `cancel` marks one whose work also runs in a service outside its tree. */
    left: {
        label: string;
        ageSec: number;
        pid: number;
        why: string;
        cancel: boolean;
    }[];
    /** Groups that should have been frozen and were not. */
    unfrozen: {
        label: string;
        pgid: number;
        why: string;
    }[];
    /** Groups already stopped under a record that is not the halt's. */
    suspended: {
        label: string;
        pgid: number;
        by: string;
    }[];
    /** Freeze patterns ignored for matching too much. */
    problems?: string[];
    /** The halt was lifted while this ran; what it had stopped was continued. */
    lifted?: true;
    /** After a lifted halt, the groups that could not be continued. */
    stuck?: ResumeReport["failed"];
}
export interface ResumeReport {
    continued: {
        label: string;
        groups: number;
        frozenSec: number;
    }[];
    /** Jobs whose recorded processes no longer exist. */
    gone: {
        label: string;
        groups: number;
    }[];
    /** Groups that could not be continued; their records are kept and the halt stays. */
    failed: {
        label: string;
        pgid: number;
        why: string;
    }[];
    /** Stopped groups without a record, under a continued job, that were continued too. */
    strays: number[];
    /** Groups with stopped members that no longer match their record: not signaled, and their records kept. */
    unverified: {
        label: string;
        pgid: number;
    }[];
}
/** What the halt lock needs; without `ps` an owner's start time is neither written nor checked. */
export type HaltLockDeps = Pick<HaltProcessDeps, "sleep" | "now"> & Partial<Pick<HaltProcessDeps, "ps" | "pid" | "stableStart" | "alive" | "tryLock">>;
/**
 * Takes the lock that serializes halt and resume, waiting while another run holds it. A dead owner's lock is taken over at
 * once, a live one's after `HALT_LOCK_STALE_MS` without a refresh. `undefined` when the lock cannot be made at all (a full
 * disk, say), which `notes.unlocked` is told: the caller goes on without it, since refusing would leave jobs stopped.
 * Throws when another run keeps holding it.
 */
export declare function acquireHaltLock(dir: string, deps: HaltLockDeps, notes?: HaltLockNotes): Promise<FileLock | undefined>;
/** Runs `fn` while holding the halt lock, or with none when it cannot be made (`acquireHaltLock`). */
export declare function withHaltLock<T>(dir: string, deps: HaltLockDeps, fn: (lock: FileLock | undefined) => T, notes?: HaltLockNotes): Promise<T>;
/**
 * Freezes every running heavy-queue job while the halt record stands. Each pass takes the halt lock, reads the holders and
 * the process table afresh, then records and stops every group of each job's tree, parents first, until a pass finds nothing
 * left to stop or the bound is reached. A job `leftRunning` names is left running, and what was already frozen of it is
 * continued; one only fetching over ssh is waited for, and frozen when the fetch ends or at the time bound. A group with a
 * suspension record that is not the halt's is left to its owner. The owner's `leave` rules leave a job running the same way,
 * and a `freeze` rule's process has its group frozen unless `ruleRefusal` names something in it that must not be. If the halt is lifted part way, what this run stopped is continued. Throws when this command's ancestry or the table cannot be read.
 */
export declare function freezeJobs(input: HaltJobsInput): Promise<FreezeReport>;
/** Whether a resume has anything to continue. */
export declare function hasHaltRecords(dir: string): boolean;
/**
 * Continues what the halt froze (`release`) and says what became of each job. Never removes the halt record. The caller
 * holds the halt lock (`withHaltLock`) from before this until the halt is lifted.
 */
export declare function resumeJobs(input: HaltJobsInput): ResumeReport;
