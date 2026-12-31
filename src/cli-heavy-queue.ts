#!/usr/bin/env node
/**
 * The front end for heavy-queue's syntax, backed by the machine-wide lease (heavy-queue's second line folded into the first):
 *
 *   heavy-queue run --label "<session>: <what>" [--priority normal|high] [--no-suspend] -- <cmd> [args...]
 *   heavy-queue run --label "<session>: <what>" [--priority normal|high] [--no-suspend] --shell '<command line>'
 *   heavy-queue status
 *   heavy-queue halt --reason <why>
 *   heavy-queue resume
 *   heavy-queue watch [--interval <sec>]
 *   heavy-queue stats [--since <duration>] [--json]
 *
 * Installed as `claude-orchestrator-heavy-queue`, and behind a two-line `sh` shim at heavy-queue's old path (README, "Heavy-command lease").
 * A run waits with no cap (no `--max-wait`, `CO_LEASE_MAX_WAIT` ignored, never exit 75), in its own gated, background, suspendable
 * holder with no ancestor borrow, and returns the command's exit code (`--priority high`: first in line, the same `nice -n 10` as a normal run, never suspendable, every limit kept); a usage error exits 2, disk full 74, a bad lease directory 78.
 * `halt` stops all new admissions, whoever asks, until `resume`; both are the owner's, and both exit 0 when there is nothing to change.
 * `status` is the lease's own (`runStatus`); `watch` redraws the same view as tables every interval (2 s by default) until Ctrl-C (`heavy-queue-watch.ts`). The run function lives in `lease-run.ts`; this file never imports `cli-lease.ts`, which runs a startup check at load.
 */

import { cliLeaseDeps, runLeased, runStatus, statusView, type LeaseArgs, type LeaseCliDeps } from "./lease-run.js";
import { age, oneLine, MAX_WATCH_INTERVAL_SEC, MIN_WATCH_INTERVAL_SEC, runWatch, type WatchArgs, type WatchDeps } from "./heavy-queue-watch.js";
import { haltQueue, resumeQueue, type HolderInfo, type LeaseOptions } from "./lease.js";
import { haltView, readHalt, type Halt } from "./halt.js";
import { backupRunning, sampleLoad, SETTLE_SEC, type LoadReport } from "./halt-load.js";
import { readHaltRules } from "./halt-rules.js";
import { acquireHaltLock, freezeJobs, hasHaltRecords, resumeJobs, withHaltLock, type HaltLockNotes, type FreezeReport, type HaltJobsInput, type ResumeReport } from "./halt-freeze.js";
import { computeQueueStats, currentQueue, formatQueueStats, readEventWindow } from "./lease-stats.js";
import { isEntryPoint } from "./entry-point.js";

const EX_USAGE = 2;
const USAGE = `usage: heavy-queue run --label "<session>: <what>" [--priority normal|high] [--no-suspend] (-- <cmd> [args...] | --shell '<command line>')
       heavy-queue status
       heavy-queue halt --reason <why> [--settle <seconds>] [--json]
       heavy-queue resume
       heavy-queue watch [--interval <sec>]
       heavy-queue stats [--since <duration>] [--json]`;
const EX_CONFIG = 78;
const DEFAULT_WATCH_INTERVAL_SEC = 2;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const DURATION_UNITS: Record<string, number> = { m: MINUTE_MS, h: 60 * MINUTE_MS, d: DAY_MS };
const MIN_STATS_SINCE_MS = MINUTE_MS;
const MAX_STATS_SINCE_MS = 90 * DAY_MS;

/** What `heavy-queue stats` was asked for: how far back to look and whether to print JSON. */
export interface StatsArgs {
  kind: "stats";
  sinceMs: number;
  json: boolean;
}

/** `halt --reason <why> [--settle <seconds>] [--json]` or `resume`. */
export type HaltArgs = { kind: "halt"; reason: string; settleSec?: number; json?: true } | { kind: "resume" };

const MAX_SETTLE_SEC = 3600;

/** `halt`'s options, each at most once and in any order. */
function parseHaltArgs(rest: string[]): HaltArgs | undefined {
  let reason: string | undefined;
  let settleSec: number | undefined;
  let json = false;
  for (let i = 0; i < rest.length; ) {
    const [flag, value] = [rest[i], rest[i + 1]];
    if (flag === "--json" && !json) [json, i] = [true, i + 1];
    else if (flag === "--reason" && reason === undefined && value !== undefined && value.trim() !== "") [reason, i] = [value, i + 2];
    else if (flag === "--settle" && settleSec === undefined && value !== undefined && /^\d+$/.test(value) && Number(value) <= MAX_SETTLE_SEC) [settleSec, i] = [Number(value), i + 2];
    else return undefined;
  }
  return reason === undefined ? undefined : { kind: "halt", reason, ...(settleSec !== undefined && { settleSec }), ...(json && { json: true as const }) };
}

/** `<n>m`, `<n>h` or `<n>d` (whole, unsigned) as milliseconds, from 1 minute to 90 days; `undefined` for anything else. */
function parseDuration(text: string): number | undefined {
  const m = /^(\d+)([mhd])$/.exec(text);
  const ms = m ? Number(m[1]) * DURATION_UNITS[m[2]!]! : NaN;
  return ms >= MIN_STATS_SINCE_MS && ms <= MAX_STATS_SINCE_MS ? ms : undefined;
}

/** `stats [--since <duration>] [--json]`, each flag at most once and in either order. */
function parseStatsArgs(rest: string[]): StatsArgs | undefined {
  const args: StatsArgs = { kind: "stats", sinceMs: DAY_MS, json: false };
  let sinceGiven = false;
  for (let i = 0; i < rest.length; ) {
    if (rest[i] === "--json" && !args.json) {
      args.json = true;
      i += 1;
    } else if (rest[i] === "--since" && !sinceGiven && i + 1 < rest.length) {
      const ms = parseDuration(rest[i + 1]!);
      if (ms === undefined) return undefined;
      [args.sinceMs, sinceGiven, i] = [ms, true, i + 2];
    } else return undefined;
  }
  return args;
}

/**
 * Parses heavy-queue's arguments (`run [--label L] [--priority normal|high] [--no-suspend] (--shell C | -- argv...)`, `status`, `halt --reason R [--settle S] [--json]`, `resume`, `watch [--interval S]`); `undefined` is a usage error.
 * The options come in any order before the command, each at most once. `--priority normal` parses to the same result as no `--priority`.
 */
export function parseHeavyQueueArgs(argv: string[]): LeaseArgs | WatchArgs | StatsArgs | HaltArgs | undefined {
  if (argv[0] === "status") return { kind: "status" };
  if (argv[0] === "halt") return parseHaltArgs(argv.slice(1));
  if (argv[0] === "resume") return argv.length === 1 ? { kind: "resume" } : undefined;
  if (argv[0] === "stats") return parseStatsArgs(argv.slice(1));
  if (argv[0] === "watch") {
    if (argv.length === 1) return { kind: "watch", intervalSec: DEFAULT_WATCH_INTERVAL_SEC };
    const sec = Number(argv[2]);
    return argv.length === 3 && argv[1] === "--interval" && argv[2]!.trim() !== "" && sec >= MIN_WATCH_INTERVAL_SEC && sec <= MAX_WATCH_INTERVAL_SEC ? { kind: "watch", intervalSec: sec } : undefined;
  }
  if (argv[0] !== "run") return undefined;
  let rest = argv.slice(1);
  let label: string | undefined;
  let priority: string | undefined;
  let noSuspend = false;
  for (;;) {
    if (rest[0] === "--label" && rest.length >= 2 && label === undefined) [label, ...rest] = rest.slice(1);
    else if (rest[0] === "--priority" && rest.length >= 2 && priority === undefined) [priority, ...rest] = rest.slice(1);
    else if (rest[0] === "--no-suspend" && !noSuspend) [noSuspend, rest] = [true, rest.slice(1)];
    else break;
  }
  if (priority !== undefined && priority !== "normal" && priority !== "high") return undefined;
  const high = priority === "high";
  const command = rest[0] === "--shell" && rest.length === 2 ? { shell: rest[1] } : rest[0] === "--" && rest.length >= 2 ? { argv: rest.slice(1) } : undefined;
  return command && { kind: "run", label: label ?? "unlabelled", ...(label !== undefined && { jobLabel: label }), ...command, ...(noSuspend && { noSuspend }), ...(high && { priority: "high" as const }), gated: true, background: true, suspendable: true, uncapped: true };
}

/** `watch`'s process side: the lease read through `d` with options built once, the terminal and signals through `process`. */
export function processWatchDeps(d: LeaseCliDeps, opts: LeaseOptions, notes: () => readonly string[]): WatchDeps {
  return {
    status: () => statusView(d, opts),
    now: () => new Date(),
    every: (fn, ms) => {
      const t = setInterval(fn, ms);
      return () => clearInterval(t);
    },
    write: (t) => void process.stdout.write(t),
    isTTY: process.stdout.isTTY === true,
    columns: () => process.stdout.columns || 80,
    rows: () => process.stdout.rows || 24,
    notes,
    // A closed pipe (`watch | head`) reports EPIPE as an 'error' event, which would otherwise crash the process.
    onStop: (fn) => {
      process.once("SIGINT", fn);
      process.once("SIGTERM", fn);
      process.stdout.once("error", fn);
      return () => {
        process.off("SIGINT", fn);
        process.off("SIGTERM", fn);
        process.stdout.off("error", fn);
      };
    },
  };
}

/** Builds the lease options once, sending their warnings into a list the watch draws, so stderr never writes over the screen; 78 on a misconfigured lease, as `status` does. */
async function watch(args: WatchArgs, d: LeaseCliDeps, watchDeps: WatchDepsFactory): Promise<number> {
  const notes: string[] = [];
  const note = (line: string): void => void (notes.includes(line) || notes.push(line));
  let opts: LeaseOptions;
  try {
    opts = d.leaseOptions(note);
  } catch (err) {
    d.err(`lease: ${(err as Error).message}`);
    return EX_CONFIG;
  }
  return runWatch(args, watchDeps(d, opts, () => notes));
}

/** Prints the queue's figures over the last `args.sinceMs` (read-only: the event log and the lease's own status); 78 on a misconfigured lease. */
function runStats(args: StatsArgs, d: LeaseCliDeps): number {
  let opts: LeaseOptions;
  try {
    opts = d.leaseOptions();
  } catch (err) {
    d.err(`lease: ${(err as Error).message}`);
    return EX_CONFIG;
  }
  const nowMs = opts.now?.() ?? Date.now();
  const sinceMs = nowMs - args.sinceMs;
  const window = readEventWindow(opts.dir, sinceMs);
  const stats = computeQueueStats(window.events, currentQueue(d.leaseStatus(opts)), sinceMs, nowMs, window);
  d.out(args.json ? `${JSON.stringify(stats, null, 2)}\n` : `${formatQueueStats(stats)}\n`);
  return 0;
}

const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
/** One report line; a label or message never adds a line or writes raw bytes. */
const line = (text: string): string => `lease: ${oneLine(text)}\n`;

const freezeLines = ({ frozen, left, unfrozen, suspended, lifted, stuck = [] }: FreezeReport): string[] => [
  ...frozen.map((f) => line(`frozen: ${f.label} (running ${age(f.ageSec)}, ${count(f.groups, "process group")})`)),
  ...left.map((l) => line(`left running: ${l.label} (${l.why}, running ${age(l.ageSec)}, front end pid ${l.pid})${l.cancel ? "; cancel it if it must not run" : ""}`)),
  ...unfrozen.map((u) => line(`not frozen: ${u.label}, process group ${u.pgid}: ${u.why}`)),
  ...suspended.map((s) => line(`already suspended: ${s.label}, process group ${s.pgid}, by ${s.by}`)),
  ...stuck.map((s) => line(`still stopped: ${s.label}, process group ${s.pgid}: ${s.why}`)),
  ...(lifted ? [line(`the halt was lifted while freezing; ${stuck.length === 0 ? "what had been stopped was continued" : "not all that had been stopped could be continued: run `heavy-queue resume`"}`)] : frozen.length + left.length + unfrozen.length + suspended.length === 0 ? [line("no running job to freeze")] : []),
];

const resumeLines = ({ continued, gone, strays }: ResumeReport): string[] => [
  ...continued.map((c) => line(`continued: ${c.label} (frozen ${age(c.frozenSec)})`)),
  ...gone.map((g) => line(`gone: ${g.label} (${count(g.groups, "process group")} no longer running)`)),
  ...strays.map((pgid) => line(`also continued stopped process group ${pgid}, which had no record`)),
];

/** The clock and sleep of `opts`, as the halt lock takes them. */
const timers = (opts: LeaseOptions): { now: () => number; sleep: (ms: number) => Promise<void> } => ({ now: opts.now ?? Date.now, sleep: opts.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))) });

/** What `halt` and `resume` say about their lock, each once per command. */
function lockNotes(d: LeaseCliDeps): HaltLockNotes {
  let waiting = false;
  let unlocked = false;
  return {
    waiting: () => {
      if (!waiting) d.err("lease: waiting for another halt or resume to finish");
      waiting = true;
    },
    unlocked: (why) => {
      if (!unlocked) d.err(`lease: cannot make the halt lock (${why}); going on without it`);
      unlocked = true;
    },
  };
}

/** What a freeze or a resume works on, or `undefined` without the process side. */
function jobsInput(d: LeaseCliDeps, opts: LeaseOptions, notes: HaltLockNotes): HaltJobsInput | undefined {
  const others = (): HolderInfo[] => {
    const { simulator, sessions } = d.leaseStatus(opts);
    return [...(simulator?.live ?? []), ...(sessions?.live ?? [])];
  };
  return d.processes && { dir: opts.dir, notes, holders: () => d.leaseStatus(opts).live, others, deps: { ...d.processes, ...timers(opts) } };
}

const loadLines = ({ sampleSec, idlePct, top }: LoadReport): string[] => [
  line(`${idlePct === undefined ? "" : `${idlePct}% CPU idle; `}busiest over ${sampleSec} s:${top.length === 0 ? " nothing" : ""}`),
  ...top.map((p) => line(`  ${p.cpuPct}% ${p.command} (pid ${p.pid})`)),
];

/** Whether a Time Machine backup is running; any failure to ask reads as no. */
function backup(d: LeaseCliDeps): boolean {
  try {
    return backupRunning(d.processes?.tmutil?.() ?? "");
  } catch {
    return false;
  }
}

/** Waits `settleSec`, then measures the load; `undefined` at 0, without the means to measure, or when the measuring fails. */
async function settledLoad(d: LeaseCliDeps, opts: LeaseOptions, input: HaltJobsInput, settleSec: number, say: (text: string) => void): Promise<LoadReport | undefined> {
  const cpu = d.processes?.cpu;
  if (settleSec === 0 || !cpu) return undefined;
  say(line(`waiting ${settleSec} s for the load to settle (--settle 0 skips this)`));
  await input.deps.sleep(settleSec * 1000);
  try {
    return await sampleLoad({ cpu, cpuTimes: opts.cpuTimes, sleep: input.deps.sleep, pid: input.deps.pid });
  } catch (err) {
    d.err(`lease: could not measure the load: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * Halts the queue, freezes the running jobs and says what it did, then what still uses the machine once the load has settled. With
 * `--json` it prints one document at the end. 1 when the record cannot be written or something that should be frozen is not.
 */
async function halt(args: Extract<HaltArgs, { kind: "halt" }>, d: LeaseCliDeps, opts: LeaseOptions): Promise<number> {
  // Under the halt lock, so that a resume in progress finishes first and does not lift this halt. Without the lock the halt is still written.
  const notes = lockNotes(d);
  const lock = await acquireHaltLock(opts.dir, { ...d.processes, ...timers(opts) }, notes).catch(() => undefined);
  let written: Awaited<ReturnType<typeof haltQueue>>;
  try {
    written = await haltQueue(opts, args.reason);
  } finally {
    lock?.release();
  }
  const { halt, already } = written;
  const say = args.json ? () => {} : d.out;
  say(haltedLine(halt, already, opts));
  const input = jobsInput(d, opts, notes);
  const rules = readHaltRules(opts.dir);
  let report: FreezeReport = { frozen: [], left: [], unfrozen: [], suspended: [] };
  let error: string | undefined;
  if (input) {
    try {
      report = await freezeJobs({ ...input, rules });
      for (const l of [...freezeLines(report), ...[...rules.problems, ...(report.problems ?? [])].map(line)]) say(l);
    } catch (err) {
      error = (err as Error).message;
      d.err(`lease: halted, but could not freeze the running jobs: ${error}`);
    }
  }
  const load = input && (await settledLoad(d, opts, input, args.settleSec ?? SETTLE_SEC, say));
  if (load) for (const l of loadLines(load)) say(l);
  const timeMachine = backup(d);
  if (timeMachine) say(line("a Time Machine backup is running"));
  if (args.json) d.out(`${JSON.stringify({ halted: { reason: halt.reason, at: halt.at, already }, ...report, problems: [...rules.problems, ...(report.problems ?? [])], ...(error !== undefined && { error }), timeMachine, ...(load && { load }) }, null, 2)}\n`);
  return error !== undefined || report.unfrozen.length > 0 || report.stuck ? 1 : 0;
}

const haltedLine = (halt: Halt, already: boolean, opts: LeaseOptions): string =>
  already
    ? `lease: already halted ${age(haltView(halt, (opts.now ?? Date.now)()).ageSec)} ago; keeping that halt (${halt.reason})\n`
    : `lease: halted (${halt.reason}); no heavy or simulator job starts until \`heavy-queue resume\`\n`;

/**
 * Continues what the halt froze, then lifts it, all under the halt lock. 1 when something could not be continued, which
 * leaves the halt in place, or when a group no longer matches its record, which does not: only its owner can say what it is.
 */
async function resume(d: LeaseCliDeps, opts: LeaseOptions): Promise<number> {
  const notes = lockNotes(d);
  return withHaltLock(opts.dir, { ...d.processes, ...timers(opts) }, (lock) => {
    const input = jobsInput(d, opts, notes);
    const report = input !== undefined && hasHaltRecords(opts.dir) ? resumeJobs({ ...input, lock }) : undefined;
    if (report) for (const l of resumeLines(report)) d.out(l);
    for (const u of report?.unverified ?? []) {
      d.err(`lease: not continued: ${oneLine(u.label)}, process group ${u.pgid} has stopped processes that do not match its record; check it with \`ps -g ${u.pgid}\`, then \`claude-orchestrator-lease resume ${u.pgid}\``);
    }
    if (report && report.failed.length > 0) {
      for (const f of report.failed) d.err(`lease: could not continue ${oneLine(f.label)}, process group ${f.pgid}: ${f.why}`);
      d.err(readHalt(opts.dir) ? "lease: still halted; run `heavy-queue resume` again" : "lease: run `heavy-queue resume` again");
      return 1;
    }
    if (lock && !lock.refresh()) {
      d.err("lease: another halt or resume took over; still halted if it halted again; run `heavy-queue resume` again");
      return 1;
    }
    const halt = resumeQueue(opts);
    if (halt) d.out(`lease: resumed; the queue admits again (was halted ${age(haltView(halt, (opts.now ?? Date.now)()).ageSec)}: ${halt.reason})\n`);
    else if (!report) d.out("lease: not halted; nothing to resume\n");
    if (halt || report) d.out(line(`${d.leaseStatus(opts).waiting?.length ?? 0} waiting in the queue`));
    if (report && report.continued.length > 0) {
      d.out(line("a build, gate or test among them may fail because clocks ran on while it was frozen; rerun it before suspecting the code"));
      d.out(line("a fetch among them may have lost its connection while frozen; run it again"));
    }
    return report && report.unverified.length > 0 ? 1 : 0;
  }, notes);
}

/** `halt` and `resume`; 0 when there is nothing to change, 78 on a misconfigured lease, 1 when the command could not finish. */
async function runHalt(args: HaltArgs, d: LeaseCliDeps): Promise<number> {
  let opts: LeaseOptions;
  try {
    opts = d.leaseOptions();
  } catch (err) {
    d.err(`lease: ${(err as Error).message}`);
    return EX_CONFIG;
  }
  try {
    return args.kind === "halt" ? await halt(args, d, opts) : await resume(d, opts);
  } catch (err) {
    d.err(`lease: could not ${args.kind}: ${(err as Error).message}`);
    return 1;
  }
}

type WatchDepsFactory = (d: LeaseCliDeps, opts: LeaseOptions, notes: () => readonly string[]) => WatchDeps;

export async function runHeavyQueue(argv: string[], d: LeaseCliDeps, watchDeps: WatchDepsFactory = processWatchDeps): Promise<number> {
  const args = parseHeavyQueueArgs(argv);
  if (!args) {
    d.err(USAGE);
    return EX_USAGE;
  }
  if (args.kind === "watch") return watch(args, d, watchDeps);
  if (args.kind === "stats") return runStats(args, d);
  if (args.kind === "halt" || args.kind === "resume") return runHalt(args, d);
  return args.kind === "status" ? runStatus(d) : runLeased(args, d);
}

if (isEntryPoint(import.meta.url, import.meta.main)) {
  runHeavyQueue(process.argv.slice(2), cliLeaseDeps((line) => void process.stderr.write(`${line}\n`))).then(
    (code) => {
      process.exitCode = code;
    },
    (err) => {
      process.stderr.write(`heavy-queue: ${(err as Error).message}\n`);
      process.exitCode = 1;
    },
  );
}
