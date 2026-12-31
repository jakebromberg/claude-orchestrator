import { type FileLock } from "./file-lock.js";
import type { HolderInfo } from "./lease.js";
/** How many scans a freeze makes at most while groups are still changing, and how long it goes on for, before it reports what is left. */
export declare const FREEZE_MAX_PASSES = 20;
export declare const FREEZE_MAX_MS = 30000;
/** How far apart two readings of one process's start time may be. */
export declare const START_TOLERANCE_MS = 2000;
/** The `by` of every record a halt writes. */
export declare const HALT_BY = "halt";
/** The lock's file name in the lease directory, and how old an abandoned one must be to be taken over. */
export declare const HALT_LOCK = ".halt.lock";
export declare const HALT_LOCK_STALE_MS = 5000;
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
    /** The halt was lifted while this ran; what it had stopped was continued. */
    lifted?: true;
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
/**
 * Takes the lock that serializes halt and resume, waiting while another run holds it. A holder that died is taken over
 * after `HALT_LOCK_STALE_MS`. Throws when the lock cannot be made, or stays held.
 */
export declare function acquireHaltLock(dir: string, { sleep, now }: Pick<HaltProcessDeps, "sleep" | "now">): Promise<FileLock>;
/** Runs `fn` while holding the halt lock. */
export declare function withHaltLock<T>(dir: string, deps: Pick<HaltProcessDeps, "sleep" | "now">, fn: (lock: FileLock) => T): Promise<T>;
/**
 * Freezes every running heavy-queue job while the halt record stands. Each pass takes the halt lock, reads the holders and
 * the process table afresh, then records and stops every group of each job's tree, parents first, until a pass finds nothing
 * left to stop or the bound is reached. A job `leftRunning` names is left running, and what was already frozen of it is
 * continued; one only fetching over ssh is waited for, and frozen when the fetch ends or at the time bound. A group with a
 * suspension record that is not the halt's is left to its owner. If the halt is lifted part way, what this run stopped is
 * continued. Throws when this command's ancestry or the table cannot be read.
 */
export declare function freezeJobs(input: HaltJobsInput): Promise<FreezeReport>;
/** Whether a resume has anything to continue. */
export declare function hasHaltRecords(dir: string): boolean;
/**
 * Continues what the halt froze (`release`) and says what became of each job. Never removes the halt record. The caller
 * holds the halt lock (`withHaltLock`) from before this until the halt is lifted.
 */
export declare function resumeJobs(input: HaltJobsInput): ResumeReport;
