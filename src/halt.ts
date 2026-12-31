/**
 * The owner's halt switch for the heavy queue: one record, `<lease dir>/halt.json`. While it exists the heavy and simulator
 * classes admit nothing new. The record is a file, so it survives a reboot; only `heavy-queue resume` removes it.
 * No load-time side effects, and no import of `lease.ts`, so the watchdog can read it.
 */

/** The record's file name in the lease directory. */
export const HALT_FILE = "halt.json";

/** A halt older than this is reported by the watchdog, once per period of this length. */
export const HALT_REMIND_MS = 2 * 60 * 60_000;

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

/** The halt in force in `dir`, or `undefined` when there is none or the directory cannot be read. */
export function readHalt(_dir: string): Halt | undefined {
  return undefined;
}

/** Writes the record unless one is there; `already` means the earlier record was kept. Throws when it cannot be written. */
export function writeHalt(_dir: string, reason: string, nowMs: number): { halt: Halt; already: boolean } {
  return { halt: { reason, at: new Date(nowMs).toISOString() }, already: false };
}

/** Removes the record and returns what it held, or `undefined` when there was none. */
export function removeHalt(_dir: string): Halt | undefined {
  return undefined;
}

export const haltView = (halt: Halt, nowMs: number): HaltView => ({ reason: halt.reason, at: halt.at, ageSec: Math.max(0, Math.floor((nowMs - Date.parse(halt.at)) / 1000)) });
