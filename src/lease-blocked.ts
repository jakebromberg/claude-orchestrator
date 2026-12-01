/**
 * Why a waiting ticket was refused, as the lease logs it. Logging only: nothing here is read by an admission decision,
 * which `attempt()` (`lease.ts`) takes from the values it computes; this module names the conditions among them that held
 * a poll back, and keeps the per-ticket bookkeeping that turns polls into events. Imports only types from `lease.ts`.
 */

/** The conditions that can hold a ticketed waiter's poll back, in the fixed order a reason list is written. */
export const BLOCKED_REASONS = ["memory", "cpu", "spacing", "suspended", "behindGated", "ahead", "exclusive", "step0"] as const;
export type BlockedReason = (typeof BLOCKED_REASONS)[number];

/** Which of a gated ticket's gates failed at one poll. */
export interface GateFailures {
  /** The CPU busy share is at or over the limit, or unknown (no reading yet). */
  cpu: boolean;
  /** The last gated start was under 20 s ago. */
  spacing: boolean;
  /** A live holder is suspended. */
  suspended: boolean;
}

/** The first ticket ahead of a waiter in admission order, as that ticket's owner last recorded itself; `weight` is bytes, in weight mode only. */
export interface BlockedHead {
  seq: number;
  weight?: number;
  ready?: boolean;
  fits?: boolean;
}

/** What `attempt()` knew at a refused poll; every field is a value it already computes. */
export interface BlockInputs {
  /** `attempt()`'s `fits`: the live weights, those of the tickets ahead, and the waiter's own fit the budget (or it runs alone). */
  fits: boolean;
  /** `attempt()`'s `ready`: not gated, gates passed, or admitted past them because nothing is live. */
  ready: boolean;
  /** Set only for a gated waiter. */
  gate?: GateFailures;
  behindGated: boolean;
  step: number;
  /** Weight mode: the figures below are bytes, and `exclusive` applies. Count mode leaves the byte fields out of the event. */
  weighed: boolean;
  budget: number;
  /** The weight of the live holders and the tickets ahead. */
  taken: number;
  /** The `fits` test with the tickets ahead removed: would the waiter have been admitted had it been first in line. */
  wouldFitLiveOnly: boolean;
  aheadCount: number;
  /** The heaviest weight among the live holders and the tickets ahead; 0 with none. */
  heaviest: number;
  head?: BlockedHead;
}

/** The detail a `blocked` event carries beyond its id, time and machine state. */
export interface BlockedDetail {
  reasons: BlockedReason[];
  aheadCount: number;
  /** A backfill that ignored the tickets ahead would have admitted this waiter. */
  wouldFitLiveOnly: boolean;
  head?: BlockedHead;
  /** Bytes; weight mode only. */
  taken?: number;
  budget?: number;
}

/**
 * The reasons for one refused poll. A gate counts only when it held the poll: a gated waiter admitted past failed gates by
 * the no-wedge clause (`ready`) has none. `ahead` describes the line and is never the only reason of a refused poll.
 */
export function describeBlock(i: BlockInputs): BlockedDetail {
  const held: Record<BlockedReason, boolean> = {
    memory: !i.fits,
    cpu: !i.ready && i.gate?.cpu === true,
    spacing: !i.ready && i.gate?.spacing === true,
    suspended: !i.ready && i.gate?.suspended === true,
    behindGated: i.behindGated,
    ahead: i.aheadCount > 0,
    exclusive: i.weighed && i.heaviest > i.budget,
    step0: i.step === 0,
  };
  return {
    reasons: BLOCKED_REASONS.filter((r) => held[r]),
    aheadCount: i.aheadCount,
    wouldFitLiveOnly: i.wouldFitLiveOnly,
    ...(i.head && { head: i.head }),
    ...(i.weighed && { taken: i.taken, budget: i.budget }),
  };
}

/** At most this many `blocked` events per ticket; the `acquire` summary still counts every interval. */
export const MAX_BLOCKED_EVENTS = 20;

/** The `acquire` event's summary of a wait: milliseconds held per reason, and how many of them a backfill would have admitted the waiter. */
export interface BlockedSummary {
  blockedMs: Partial<Record<BlockedReason, number>>;
  wouldFitLiveOnlyMs: number;
}

/**
 * One ticket's record of its refused polls. `record` returns whether the poll's reason set differs from the last one's, which
 * is when an event is written (up to `MAX_BLOCKED_EVENTS`); each interval between two recorded polls is credited to the earlier
 * poll's reasons, so a poll that found the mutex busy, which records nothing, stays inside the interval it fell in. Times are the
 * `waitedMs` `attempt()` is given, on the lease's own clock.
 */
export class BlockedTracker {
  private last: { at: number; key: string; reasons: BlockedReason[]; fitsLiveOnly: boolean } | undefined;
  private readonly ms: Partial<Record<BlockedReason, number>> = {};
  private fitMs = 0;
  private written = 0;

  private credit(waitedMs: number): void {
    if (!this.last) return;
    const span = Math.max(0, waitedMs - this.last.at);
    for (const r of this.last.reasons) this.ms[r] = (this.ms[r] ?? 0) + span;
    if (this.last.fitsLiveOnly) this.fitMs += span;
    this.last.at = waitedMs;
  }

  record(waitedMs: number, detail: Pick<BlockedDetail, "reasons" | "wouldFitLiveOnly">): boolean {
    this.credit(waitedMs);
    const key = detail.reasons.join(",");
    const changed = this.last?.key !== key;
    this.last = { at: waitedMs, key, reasons: detail.reasons, fitsLiveOnly: detail.wouldFitLiveOnly };
    if (!changed || this.written >= MAX_BLOCKED_EVENTS) return false;
    this.written++;
    return true;
  }

  /** The summary up to the admission at `waitedMs`, or `undefined` for a ticket that was never refused. */
  summary(waitedMs: number): BlockedSummary | undefined {
    if (!this.last) return undefined;
    this.credit(waitedMs);
    return { blockedMs: { ...this.ms }, wouldFitLiveOnlyMs: this.fitMs };
  }
}
