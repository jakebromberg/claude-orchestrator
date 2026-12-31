/**
 * The text of the lease's two user-facing lines, shared by the CLI and hook mode so they cannot drift apart. ship-dag's
 * give-up rule matches the `lease: no slot after` prefix. Does no work at load, so the library barrel can import it.
 */
import type { LeaseHandle, LeaseRefusal, LeaseStatus } from "./lease.js";
export declare const seconds: (ms: number) => number;
/** The least time between two progress lines of one wait for a lease slot (the post-check's and the engine's session wait). */
export declare const WAIT_LOG_INTERVAL_MS = 60000;
/**
 * A wait's `onWait` that calls `write` on the first poll and then at most once per {@link WAIT_LOG_INTERVAL_MS} of
 * `waitedMs`; with `skipFirst` the first line waits for the first interval instead (the CLI's rule). A throwing `write` is swallowed, so a progress line never changes what the wait does.
 */
export declare function throttledProgress<S extends {
    waitedMs: number;
}>(write: (s: S) => void, { skipFirst }?: {
    skipFirst?: boolean | undefined;
}): (s: S) => void;
/** The admitted line, with the simulator slot's share when the command took one; the hook prints the same text as `additionalContext`. */
export declare function formatAdmitted(a: LeaseHandle["admission"]): string;
/** The words every surface uses for a halt; `reason` is a record's, already one printable line (`halt.ts`). */
export declare const formatHalted: (reason: string) => string;
/**
 * The no-slot line; the hook denies with it as the reason. A refusal from the simulator slot (`slot: "simulator"`) names it and counts
 * that slot's capacity and holders, from `status.simulator`; any other counts the heavy slot's.
 */
export declare function formatNoSlot(refusal: LeaseRefusal, status: LeaseStatus): string;
/** The disk-full line; the hook denies with it and the CLI prints it. Unlike `formatNoSlot` it says not to rerun. */
export declare function formatDiskFull(refusal: LeaseRefusal): string;
/** The one text of any refusal: the disk-full line for `disk-full`, else the no-slot line. */
export declare const formatRefusal: (refusal: LeaseRefusal, status: LeaseStatus) => string;
/** The post-check's summary for a refusal. Its memory-critical stop is terminal, so unlike `formatNoSlot` it has no `lease: no slot after` prefix and does not say to rerun. */
export declare const formatPostCheckStop: (refusal: LeaseRefusal) => string;
/** Why a refusal stops work: `disk-full` for a full disk, else `memory-critical`. */
export declare const refusalStopReason: (refusal: LeaseRefusal) => "memory-critical" | "disk-full";
/** The CLI's exit code for a refusal: 74 for a full disk, else 75 (no slot). */
export declare const refusalExitCode: (refusal: LeaseRefusal) => number;
