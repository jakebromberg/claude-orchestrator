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
import { type LeaseArgs, type LeaseCliDeps } from "./lease-run.js";
import { type WatchArgs, type WatchDeps } from "./heavy-queue-watch.js";
import { type LeaseOptions } from "./lease.js";
/** What `heavy-queue stats` was asked for: how far back to look and whether to print JSON. */
export interface StatsArgs {
    kind: "stats";
    sinceMs: number;
    json: boolean;
}
/** `halt --reason <why> [--settle <seconds>] [--json]` or `resume`. */
export type HaltArgs = {
    kind: "halt";
    reason: string;
    settleSec?: number;
    json?: true;
} | {
    kind: "resume";
};
/**
 * Parses heavy-queue's arguments (`run [--label L] [--priority normal|high] [--no-suspend] (--shell C | -- argv...)`, `status`, `halt --reason R [--settle S] [--json]`, `resume`, `watch [--interval S]`); `undefined` is a usage error.
 * The options come in any order before the command, each at most once. `--priority normal` parses to the same result as no `--priority`.
 */
export declare function parseHeavyQueueArgs(argv: string[]): LeaseArgs | WatchArgs | StatsArgs | HaltArgs | undefined;
/** `watch`'s process side: the lease read through `d` with options built once, the terminal and signals through `process`. */
export declare function processWatchDeps(d: LeaseCliDeps, opts: LeaseOptions, notes: () => readonly string[]): WatchDeps;
type WatchDepsFactory = (d: LeaseCliDeps, opts: LeaseOptions, notes: () => readonly string[]) => WatchDeps;
export declare function runHeavyQueue(argv: string[], d: LeaseCliDeps, watchDeps?: WatchDepsFactory): Promise<number>;
export {};
