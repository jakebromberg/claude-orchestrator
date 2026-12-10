import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LeaseOptions, LeaseStatus } from "../src/lease.js";
import { statusView } from "../src/lease-run.js";
import { readEventWindow, summarizeQueue } from "../src/lease-stats.js";

const T0 = Date.UTC(2026, 11, 9, 12, 0, 0);
const iso = (ms: number): string => new Date(ms).toISOString();
/** One `events.jsonl` line, `ts` first as the sink writes it. */
const line = (ms: number, id = "a"): string => JSON.stringify({ ts: iso(ms), type: "acquire", id, waitedMs: 0, level: "normal", step: 4, live: 0, capacity: 1 });
const ids = (events: { id?: string }[]): (string | undefined)[] => events.map((e) => e.id);

describe("readEventWindow", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-stats-read-"));
    mkdirSync(join(dir, "lease"), { mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const lease = (): string => join(dir, "lease");
  const write = (name: string, lines: string[]): void => writeFileSync(join(lease(), name), lines.map((l) => `${l}\n`).join(""));

  it("reads the rotated generation first, then the current file, and reports where the log starts", () => {
    write("events.jsonl.1", [line(T0, "old1"), line(T0 + 1000, "old2")]);
    write("events.jsonl", [line(T0 + 2000, "new1")]);
    const w = readEventWindow(lease(), T0);
    expect(ids(w.events as never)).toEqual(["old1", "old2", "new1"]);
    expect(w.logFrom).toBe(iso(T0));
    expect(w.skippedLines).toBe(0);
  });

  it("keeps a line at since and drops one before it, reporting the log's start from the whole file", () => {
    write("events.jsonl", [line(T0 - 1, "before"), line(T0, "at"), line(T0 + 1, "after")]);
    const w = readEventWindow(lease(), T0);
    expect(ids(w.events as never)).toEqual(["at", "after"]);
    expect(w.logFrom).toBe(iso(T0 - 1));
  });

  it("skips and counts a line that does not parse or has no timestamp prefix, only inside the window", () => {
    write("events.jsonl", ["{not json", `{"ts":"garbage-garbage-garbage!!"}`, line(T0 + 5, "ok"), `${line(T0 + 6, "cut").slice(0, 40)}`, `{"ts":"${iso(T0 - 1000)}","type":"acq`]);
    const w = readEventWindow(lease(), T0);
    expect(ids(w.events as never)).toEqual(["ok"]);
    expect(w.skippedLines).toBe(3);
  });

  it("keeps the rotated text when both names report one file, so each event is counted once", () => {
    const calls: string[] = [];
    const w = readEventWindow(lease(), T0, {
      readOwnFile: (path) => {
        calls.push(path.slice(path.lastIndexOf("/") + 1));
        return path.endsWith(".1") ? { text: [line(T0, "a"), line(T0 + 1, "b"), line(T0 + 2, "c")].map((l) => `${l}\n`).join(""), mtimeMs: 0, ino: 7 } : { text: `${line(T0, "a")}\n`, mtimeMs: 0, ino: 7 };
      },
    });
    expect(calls.sort()).toEqual(["events.jsonl", "events.jsonl.1"]);
    expect(ids(w.events as never)).toEqual(["a", "b", "c"]);
  });

  it("reads two different files whole", () => {
    const w = readEventWindow(lease(), T0, {
      readOwnFile: (path) => ({ text: `${line(T0, path.endsWith(".1") ? "rotated" : "current")}\n`, mtimeMs: 0, ino: path.endsWith(".1") ? 1 : 2 }),
    });
    expect(ids(w.events as never)).toEqual(["rotated", "current"]);
  });

  it("reads a file the reader refuses (a foreign one) as absent", () => {
    const w = readEventWindow(lease(), T0, { readOwnFile: (path) => (path.endsWith(".1") ? undefined : { text: `${line(T0, "mine")}\n`, mtimeMs: 0, ino: 1 }) });
    expect(ids(w.events as never)).toEqual(["mine"]);
  });

  it("reads a symlink at either name as absent", () => {
    writeFileSync(join(dir, "target.jsonl"), `${line(T0, "linked")}\n`);
    symlinkSync(join(dir, "target.jsonl"), join(lease(), "events.jsonl"));
    symlinkSync(join(dir, "target.jsonl"), join(lease(), "events.jsonl.1"));
    expect(readEventWindow(lease(), T0)).toEqual({ events: [], logFrom: null, skippedLines: 0 });
  });

  it("gives no events for a missing directory, a missing file, an empty file, and a symlinked directory", () => {
    expect(readEventWindow(join(dir, "nowhere"), T0).events).toEqual([]);
    expect(readEventWindow(lease(), T0)).toEqual({ events: [], logFrom: null, skippedLines: 0 });
    write("events.jsonl", []);
    expect(readEventWindow(lease(), T0).events).toEqual([]);
    write("events.jsonl", [line(T0, "x")]);
    symlinkSync(lease(), join(dir, "linked"));
    expect(readEventWindow(join(dir, "linked"), T0)).toEqual({ events: [], logFrom: null, skippedLines: 0 });
  });
});

describe("summarizeQueue's log read (issue #359)", () => {
  const NOW = T0 + 3_600_000;
  const STATUS = { level: "normal", capacity: 1, step: 4, signals: null, live: [] } as unknown as LeaseStatus;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-stats-summary-"));
    mkdirSync(join(dir, "lease"), { mode: 0o700 });
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const lease = (): string => join(dir, "lease");
  const write = (name: string, lines: string[]): void => writeFileSync(join(lease(), name), lines.map((l) => `${l}\n`).join(""));
  const asRoot = process.getuid?.() === 0;

  it("reads a missing directory, missing files and an empty file as an idle window, not as unreadable", () => {
    expect(summarizeQueue(join(dir, "nowhere"), STATUS, NOW).started).toBe(0);
    expect(summarizeQueue(lease(), STATUS, NOW).started).toBe(0);
    write("events.jsonl", []);
    expect(summarizeQueue(lease(), STATUS, NOW).started).toBe(0);
    write("events.jsonl", [line(T0, "a")]);
    expect(summarizeQueue(lease(), STATUS, NOW).started).toBe(1);
  });

  it.skipIf(asRoot)("throws for a log file it cannot open, which status shows as statsError and not as 0 started", () => {
    write("events.jsonl", [line(T0, "a")]);
    chmodSync(join(lease(), "events.jsonl"), 0o000);
    expect(() => summarizeQueue(lease(), STATUS, NOW)).toThrow();
    const view = statusView({ leaseStatus: () => STATUS, queueSummary: (_opts, status) => summarizeQueue(lease(), status, NOW) }, {} as LeaseOptions);
    expect(view.statsError).toBe(true);
    expect(view).not.toHaveProperty("stats");
  });

  it("throws for a log file the reader refuses: a symlink at either name, or a file it will not read (foreign)", () => {
    writeFileSync(join(dir, "target.jsonl"), `${line(T0, "linked")}\n`);
    symlinkSync(join(dir, "target.jsonl"), join(lease(), "events.jsonl.1"));
    expect(() => summarizeQueue(lease(), STATUS, NOW)).toThrow();
    rmSync(join(lease(), "events.jsonl.1"));
    symlinkSync(join(dir, "target.jsonl"), join(lease(), "events.jsonl"));
    expect(() => summarizeQueue(lease(), STATUS, NOW)).toThrow();
    const refused = (path: string) => (path.endsWith(".1") ? undefined : { text: `${line(T0, "mine")}\n`, mtimeMs: 0, ino: 1 });
    expect(() => summarizeQueue(lease(), STATUS, NOW, { readOwnFile: refused })).toThrow();
  });

  it("throws when a read fails with an I/O error other than a missing file", () => {
    const eio = (): never => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    };
    expect(() => summarizeQueue(lease(), STATUS, NOW, { readOwnFile: eio })).toThrow("EIO");
    const missing = (): never => {
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    };
    expect(summarizeQueue(lease(), STATUS, NOW, { readOwnFile: missing }).started).toBe(0);
  });

  it("throws for a lease directory that is a symlink", () => {
    write("events.jsonl", [line(T0, "a")]);
    symlinkSync(lease(), join(dir, "linked"));
    expect(() => summarizeQueue(join(dir, "linked"), STATUS, NOW)).toThrow();
  });

  it("leaves the stats reader's contract alone: without strict, an unreadable file still reads as empty", () => {
    write("events.jsonl", [line(T0, "a")]);
    expect(readEventWindow(lease(), T0, { readOwnFile: () => undefined }).events).toEqual([]);
  });
});
