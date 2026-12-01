/**
 * Why a waiting ticket was refused, as the lease logs it. Logging only: nothing here is read by an admission decision,
 * which `attempt()` (`lease.ts`) takes from the values it computes; this module names the conditions among them that held
 * a poll back, and keeps the per-ticket bookkeeping that turns polls into events. Imports only types from `lease.ts`.
 */
/** The conditions that can hold a ticketed waiter's poll back, in the fixed order a reason list is written. */
export const BLOCKED_REASONS = ["memory", "cpu", "spacing", "suspended", "behindGated", "ahead", "exclusive", "step0"];
/**
 * The reasons for one refused poll. A gate counts only when it held the poll: a gated waiter admitted past failed gates by
 * the no-wedge clause (`ready`) has none. `ahead` describes the line and is never the only reason of a refused poll.
 */
export function describeBlock(i) {
    const held = {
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
/**
 * One ticket's record of its refused polls. `record` returns whether the poll's reason set differs from the last one's, which
 * is when an event is written (up to `MAX_BLOCKED_EVENTS`); each interval between two recorded polls is credited to the earlier
 * poll's reasons, so a poll that found the mutex busy, which records nothing, stays inside the interval it fell in. Times are the
 * `waitedMs` `attempt()` is given, on the lease's own clock.
 */
export class BlockedTracker {
    last;
    ms = {};
    fitMs = 0;
    written = 0;
    credit(waitedMs) {
        if (!this.last)
            return;
        const span = Math.max(0, waitedMs - this.last.at);
        for (const r of this.last.reasons)
            this.ms[r] = (this.ms[r] ?? 0) + span;
        if (this.last.fitsLiveOnly)
            this.fitMs += span;
        this.last.at = waitedMs;
    }
    record(waitedMs, detail) {
        this.credit(waitedMs);
        const key = detail.reasons.join(",");
        const changed = this.last?.key !== key;
        this.last = { at: waitedMs, key, reasons: detail.reasons, fitsLiveOnly: detail.wouldFitLiveOnly };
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
        return { blockedMs: { ...this.ms }, wouldFitLiveOnlyMs: this.fitMs };
    }
}
//# sourceMappingURL=lease-blocked.js.map