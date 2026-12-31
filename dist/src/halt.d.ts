/** The record's file name in the lease directory. */
export declare const HALT_FILE = "halt.json";
/** A halt older than this is reported by the watchdog, once per period of this length. */
export declare const HALT_REMIND_MS: number;
/** A halt in force. `at` is the ISO time it began. */
export interface Halt {
    reason: string;
    at: string;
    /** The record is there but cannot be parsed: it still halts, and `reason` says how to clear it. */
    unreadable?: true;
}
/** A halt as `status` prints it. */
export interface HaltView {
    reason: string;
    at: string;
    ageSec: number;
}
/**
 * The halt in force in `dir`, or `undefined` when there is none. An entry at the record's path that is not a record this
 * user can parse (damaged, a symlink, a directory, unreadable) still halts, since the owner asked for quiet. A lease
 * directory that cannot be read, or breaks the lease's directory rule, reads as no halt, as the lease fails open there.
 */
export declare function readHalt(dir: string): Halt | undefined;
/**
 * Writes the record atomically unless one is there, creating the lease directory if needed; `already` means the earlier
 * record was kept. Throws when the record cannot be written.
 */
export declare function writeHalt(dir: string, reason: string, nowMs: number): {
    halt: Halt;
    already: boolean;
};
/** Removes the record, whatever is at its path, and returns what it held; `undefined` when there was none. Throws when it cannot be removed. */
export declare function removeHalt(dir: string): Halt | undefined;
/** `halt` with its age at `nowMs`. */
export declare const haltView: (halt: Halt, nowMs: number) => HaltView;
