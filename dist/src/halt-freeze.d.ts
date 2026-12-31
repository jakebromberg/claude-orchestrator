import type { HolderInfo } from "./lease.js";
/** How many scans a freeze makes at most, and how long it goes on for, before it reports what is left. */
export declare const FREEZE_MAX_PASSES = 20;
export declare const FREEZE_MAX_MS = 30000;
/** How far apart two readings of one process's start time may be. */
export declare const START_TOLERANCE_MS = 2000;
/** The `by` of every record a halt writes. */
export declare const HALT_BY = "halt";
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
    frozen: {
        label: string;
        job: string;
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
    /** Groups that could not be continued; their records are kept. */
    failed: {
        label: string;
        pgid: number;
        why: string;
    }[];
    /** Stopped groups without a record, under a continued job, that were continued too. */
    strays: number[];
}
/**
 * Freezes every running heavy-queue job while the halt record stands. Each pass reads the holders and the process table afresh, then
 * records and stops every group of each job's tree, parents first, until a pass finds nothing left to stop or the bound is reached.
 * A job that runs one of `LEFT_TOOLS` anywhere in its tree is left running, and what was already frozen of it is continued. A group
 * with a suspension record that is not the halt's is left to its owner. Throws when this command's ancestry or the table cannot be read.
 */
export declare function freezeJobs({ dir, holders, deps }: HaltJobsInput): Promise<FreezeReport>;
/** Whether a resume has anything to continue. */
export declare function hasHaltRecords(dir: string): boolean;
/**
 * Continues what the halt froze, children before parents, and removes each record after its signal; a group is signaled only while a
 * recorded process is still there. Then continues any stopped group without a record under a continued job, which a `SIGSTOP` can
 * leave behind when a child changes group. Never removes the halt record. Throws when the process table cannot be read.
 */
export declare function resumeJobs({ dir, holders, deps }: HaltJobsInput): ResumeReport;
