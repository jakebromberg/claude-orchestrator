/**
 * The owner's halt switch for the heavy queue: one record, `<lease dir>/halt.json`. While it exists the heavy and simulator
 * classes admit nothing new. The record is a file, so it survives a reboot; only `heavy-queue resume` removes it.
 * No load-time side effects, and no import of `lease.ts`, so the watchdog can read it.
 */
import { lstatSync, mkdirSync, rmSync, type Stats } from "node:fs";
import { join } from "node:path";
import { isOwnDir, readOwnFile, writeLeaseRecord } from "./lease-dir.js";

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

const UNREADABLE = "the halt record cannot be read; `heavy-queue resume` clears it";

/** The stats of `path`, or `undefined` when they cannot be had for any reason. */
function statsOf(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function parseHalt(text: string): Halt | undefined {
  try {
    const rec = JSON.parse(text);
    return typeof rec?.reason === "string" && typeof rec.at === "string" && !Number.isNaN(Date.parse(rec.at)) ? rec : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The halt in force in `dir`, or `undefined` when there is none. An entry at the record's path that is not a record this
 * user can parse (damaged, a symlink, a directory, unreadable) still halts, since the owner asked for quiet. A lease
 * directory that cannot be read, or breaks the lease's directory rule, reads as no halt, as the lease fails open there.
 */
export function readHalt(dir: string): Halt | undefined {
  const at = statsOf(dir);
  if (!at || !isOwnDir(at)) return undefined;
  const file = join(dir, HALT_FILE);
  let text: string | undefined;
  try {
    text = readOwnFile(file)?.text;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
  }
  const halt = text === undefined ? undefined : parseHalt(text);
  if (halt) return halt;
  const entry = statsOf(file);
  return entry && { reason: UNREADABLE, at: new Date(entry.mtimeMs).toISOString(), unreadable: true };
}

/**
 * Writes the record atomically unless one is there, creating the lease directory if needed; `already` means the earlier
 * record was kept. Throws when the record cannot be written.
 */
export function writeHalt(dir: string, reason: string, nowMs: number): { halt: Halt; already: boolean } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const halt: Halt = { reason, at: new Date(nowMs).toISOString() };
  try {
    if (!writeLeaseRecord(dir, HALT_FILE, JSON.stringify(halt), { exclusive: true })) throw new Error(`${dir} is not a directory this user owns`);
    return { halt, already: false };
  } catch (err) {
    const kept = (err as NodeJS.ErrnoException).code === "EEXIST" ? readHalt(dir) : undefined;
    if (!kept) throw err;
    return { halt: kept, already: true };
  }
}

/** Removes the record, whatever is at its path, and returns what it held; `undefined` when there was none. Throws when it cannot be removed. */
export function removeHalt(dir: string): Halt | undefined {
  const halt = readHalt(dir);
  if (halt) rmSync(join(dir, HALT_FILE), { recursive: true, force: true });
  return halt;
}

/** `halt` with its age at `nowMs`. */
export const haltView = (halt: Halt, nowMs: number): HaltView => ({ reason: halt.reason, at: halt.at, ageSec: Math.max(0, Math.floor((nowMs - Date.parse(halt.at)) / 1000)) });
