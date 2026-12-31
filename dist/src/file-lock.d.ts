export interface TryLockOptions {
    /** A lock file whose mtime is more than this far from `now()`, before or after, is stale, whatever its contents. */
    staleAfterMs: number;
    /**
     * Wall-clock epoch milliseconds, comparable to file mtimes (default `Date.now`).
     * Any other clock (monotonic, scripted, offset) disables mutual exclusion,
     * because live locks then read as stale.
     */
    now?: () => number;
    /** The start of the new lock's token, for a caller that records its owner (default this process's pid). */
    tag?: string;
    /** Whether the owner a lock's token names is gone, which makes the lock stale however fresh it is. */
    ownerGone?: (token: string) => boolean;
}
export interface FileLock {
    /** Whether the file still carries this lock's token; if so it is dated now, so it stays fresh. */
    refresh(): boolean;
    /** Removes the lock file while it still carries this lock's token; otherwise does nothing. */
    release(): void;
}
/**
 * One `O_EXCL` create; on `EEXIST`, reaps a stale lock and retries once. Returns
 * `null` while another holder has it. Throws on any other I/O error.
 */
export declare function tryLockOnce(lockFile: string, { staleAfterMs, now, tag, ownerGone }: TryLockOptions): FileLock | null;
/** The mutex's freshness rule: `mtimeMs` (floored to whole milliseconds) is within `windowMs` of `now`, before or after. */
export declare const isWithinWindow: (mtimeMs: number, now: number, windowMs: number) => boolean;
