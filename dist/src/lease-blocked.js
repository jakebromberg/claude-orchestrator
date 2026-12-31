/**
 * Why a waiting ticket was refused, as the lease logs it. Logging only: nothing here is read by an admission decision,
 * which `attempt()` (`lease.ts`) takes from the values it computes; this module names the conditions among them that held
 * a poll back, and keeps the per-ticket bookkeeping that turns polls into events. Imports only types from `lease.ts`.
 */
/** The conditions that can hold a ticketed waiter's poll back, in the fixed order a reason list is written. */
export const BLOCKED_REASONS = ["memory", "slots", "cpu", "spacing", "suspended", "behindGated", "ahead", "exclusive", "step0", "halted"];
/**
 * The reasons for one refused poll. A gate counts only when it held the poll: a gated waiter admitted past failed gates by
 * the no-wedge clause (`ready`) has none. `ahead` describes the line and is never the only reason of a refused poll.
 */
export function describeBlock(i) {
    const held = {
        memory: !i.fits,
        // Step 0 has no slots, which `step0` already says. In count mode `fits` is the count rule over the tickets that are ready, so a refusal it already names is not named twice.
        slots: !i.slotsFree && i.step > 0 && (i.weighed || i.fits),
        cpu: !i.ready && i.gate?.cpu === true,
        spacing: !i.ready && i.gate?.spacing === true,
        suspended: !i.ready && i.gate?.suspended === true,
        behindGated: i.behindGated,
        ahead: i.aheadCount > 0,
        // Step 0 zeroes the budget, so every holder would read as exclusive there; `step0` already says why.
        exclusive: i.weighed && i.step > 0 && i.heaviest > i.budget,
        step0: i.step === 0,
        halted: i.halted === true,
    };
    return {
        reasons: BLOCKED_REASONS.filter((r) => held[r]),
        aheadCount: i.aheadCount,
        wouldFitLiveOnly: i.wouldFitLiveOnly,
        ...(i.head && { head: i.head }),
        ...(i.weighed && { taken: i.taken, budget: i.budget }),
    };
}
/** The `joined` field of an `acquire` or `timeout` event: the counts of `i`, with the byte figures only when the poll weighed. */
export function describeJoin(i) {
    return {
        waiting: i.waiting,
        ahead: i.ahead,
        live: i.live,
        ...(i.aheadWeight !== undefined && i.liveWeight !== undefined && { aheadWeight: i.aheadWeight, liveWeight: i.liveWeight }),
    };
}
/** At most this many `blocked` events per ticket; the `acquire` summary still counts every interval. */
export const MAX_BLOCKED_EVENTS = 20;
/** The reasons a backfill that skipped the tickets ahead would still wait on: a gate (a backfilled start passes the same gates), the older gated tickets, critical pressure and the owner's halt. */
const HOLDS_BACKFILL = ["cpu", "spacing", "suspended", "behindGated", "step0", "halted"];
/** Whether a backfill would have admitted a waiter at a poll: it fit against the live holders alone and none of `HOLDS_BACKFILL` held the poll. */
export const backfillable = (detail) => detail.wouldFitLiveOnly && !detail.reasons.some((r) => HOLDS_BACKFILL.includes(r));
/**
 * One ticket's record of its refused polls. `record` returns whether the poll's reason set or its `wouldFitLiveOnly` differs from the last
 * one's, which is when an event is written (up to `MAX_BLOCKED_EVENTS`); each interval between two recorded polls is credited to the earlier
 * poll's reasons, so a poll that found the mutex busy, which records nothing, stays inside the interval it fell in. Times are the
 * `waitedMs` `attempt()` is given, on the lease's own clock.
 */
export class BlockedTracker {
    last;
    ms = {};
    backfillMs = 0;
    written = 0;
    joinPolled = false;
    depth;
    /** Whether this is the waiter's first poll past the mutex: true once, so a measurement that throws is not retried at a later poll, which would report a later line as the join. */
    takeJoinPoll() {
        const first = !this.joinPolled;
        this.joinPolled = true;
        return first;
    }
    /** Keeps the depth the first poll measured. */
    setJoined(depth) {
        this.depth = depth;
    }
    /** The `joined` field to spread into an `acquire` or `timeout` event, or `undefined` when no poll of this waiter measured one. */
    joinedField() {
        return this.depth && { joined: this.depth };
    }
    credit(waitedMs) {
        if (!this.last)
            return;
        const span = Math.max(0, waitedMs - this.last.at);
        for (const r of this.last.reasons)
            this.ms[r] = (this.ms[r] ?? 0) + span;
        if (this.last.backfill)
            this.backfillMs += span;
        this.last.at = waitedMs;
    }
    record(waitedMs, detail) {
        this.credit(waitedMs);
        const key = `${detail.reasons.join(",")}|${detail.wouldFitLiveOnly}`;
        const changed = this.last?.key !== key;
        this.last = { at: waitedMs, key, reasons: detail.reasons, backfill: backfillable(detail) };
        if (!changed || this.written >= MAX_BLOCKED_EVENTS)
            return false;
        this.written++;
        return true;
    }
    /** The summary up to the admission at `waitedMs`, or `undefined` for a ticket that was never refused. */
    summary(waitedMs) {
        if (!this.last)
            return undefined;
        this.credit(waitedMs);
        return { blockedMs: { ...this.ms }, backfillMs: this.backfillMs };
    }
}
//# sourceMappingURL=lease-blocked.js.map