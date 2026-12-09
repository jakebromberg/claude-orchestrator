import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, type HolderMeta, type LeaseHandle, type LeaseOptions } from "../src/lease.js";
import type { HeadroomReading } from "../src/headroom-sampler.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantCpu, plantHolder, plantTicket, scriptedLease } from "./helpers/lease.js";

const GB = 2 ** 30;
const MEMSIZE = 16 * GB;

/**
 * A recording of the lease's admission decisions: each row is one attempt of a ticketed waiter against a planted machine, and its answer
 * is 1 (admitted) or 0 (refused). The string below was recorded on the commit before any blocked-reason logging; it pins that the
 * logging reads the decision and never changes it. It is a characterization pin: it is green before and after that change, and a changed
 * gate, order or weight rule turns it red (see the mutation table of the PR that added it).
 */
const RECORDED_GRID = [
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "11111101111111110101111111011111111101011100010001001100",
  "01001111110111111111010111111111111111111111111111111111",
  "11110000001111110000001111110000001111110000001111110000",
  "00111111000000111111000000111111100000100000100000100000",
  "10000010000000000010000000000010000000000010000000000010",
  "00000000001000000000001000000000001000001000001000000000",
  "00000000000000100000000000000000000000100000000000000000",
  "00000010000000000000000000000010000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
].join("");
/** Recorded on 7590f75 like the weight-mode grid, with one slot at step 4 so a single live holder fills it. One row has changed since: an ungated waiter of normal priority at step 4 with nothing live no longer passes a gated ticket ahead that failed its gates, which holds the one slot (the count rule now counts a ticket whatever its `ready`). */
const RECORDED_COUNT = [
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "11010101010000000000000000000000000000001111111111110000",
  "00111111000000111111000000111111000000111111000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
  "00000000000000000000000000000000000000000000000000000000",
].join("");
const RECORDED_QUEUE = "gated-a@18000 gated-b@9000 plain-c@0";

type Row = {
  step: number;
  gated: boolean;
  high: boolean;
  weight: number;
  live: "none" | "small" | "big" | "suspended";
  ahead: "none" | "ungated-4gb" | "gated-ready" | "gated-notready" | "exclusive";
  /** `null`: no CPU reading, which a gated waiter reads as busy until the next poll has a delta. */
  busy: number | null;
  spaced: boolean;
};

/** Weight mode carries the machine's memory; count mode (no `memsizeBytes`, as for a machine whose memory is unknown) admits by holder count. */
const reading = (step: number, weighed = true): HeadroomReading => ({
  level: step === 0 ? "critical" : "normal",
  step,
  signals: { level: step === 0 ? "critical" : "normal", ...(weighed && { memsizeBytes: MEMSIZE, freePct: 62.5 }) },
});

/** Every combination, with the CPU and spacing axes only where a gate reads them. */
function grid(weighed: boolean): Row[] {
  const rows: Row[] = [];
  for (const step of [0, 4])
    for (const gated of [false, true])
      for (const live of ["none", "small", "big", "suspended"] as const)
        for (const ahead of ["none", "ungated-4gb", "gated-ready", "gated-notready", "exclusive"] as const)
          for (const weight of weighed ? [GB, 4 * GB] : [GB])
            for (const high of [false, true])
              for (const busy of gated ? [0.1, 0.9, null] : [0.1])
                for (const spaced of gated ? [true, false] : [true]) rows.push({ step, gated, high, weight, live, ahead, busy, spaced });
  return rows;
}

describe("the lease's admission decisions, recorded", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-record-"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * 1 admitted, 0 refused, E a refusal that came from an error poll. An error poll at critical does not fail open and `maxWaitMs: 0` refuses it, so
   * it reads as 0 too; `stopWhen` sees the status an error poll builds (no weights in weight mode, no live holders) and tells it apart.
   */
  const decide = async (row: Row, n: number, weighed: boolean): Promise<"0" | "1" | "E"> => {
    const lease = scriptedLease(join(tmp, `lease-${n}`), { policy: { heavyCeiling: weighed ? 4 : 1, heavyWarning: 1 }, alive: [process.pid, 4242] });
    const ticks = { idle: 10_000, total: 20_000 };
    const opts: LeaseOptions = lease.opts({ headroom: scriptedHeadroomSampler(reading(row.step, weighed)), cpuTimes: () => ticks });
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    if (row.busy !== null) plantCpu(lease, row.busy, { idle: ticks.idle - Math.round((1 - row.busy) * 1_000), total: ticks.total - 1_000 }, { ageMs: 5_000 });
    if (!row.spaced) {
      writeFileSync(join(lease.dir, "lastAdmit"), "");
      utimesSync(join(lease.dir, "lastAdmit"), (lease.clock.ms - 1_000) / 1000, (lease.clock.ms - 1_000) / 1000);
    }
    if (row.live !== "none") plantHolder(lease, "4242-live", { weight: row.live === "big" ? 5 * GB : GB, ...(row.live === "suspended" && { suspended: true }) });
    if (row.ahead === "ungated-4gb") plantTicket(lease, "a", 1, { capacity: 4, ceiling: 4, ready: true, weight: 4 * GB });
    if (row.ahead === "gated-ready") plantTicket(lease, "a", 1, { gated: true, capacity: 4, ceiling: 4, ready: true, weight: GB });
    if (row.ahead === "gated-notready") plantTicket(lease, "a", 1, { gated: true, capacity: 4, ceiling: 4, ready: false, weight: GB });
    if (row.ahead === "exclusive") plantTicket(lease, "a", 1, { capacity: 4, ceiling: 4, ready: true, weight: 1000 * GB });
    const meta: HolderMeta = { command: "npm test", cwd: "/w", weight: row.weight, gated: row.gated, ...(row.high && { priority: "high" as const }) };
    let errored = false;
    const r = await acquireLease(opts, meta, {
      maxWaitMs: 0,
      stopWhen: (status) => {
        errored = weighed ? status.weights === undefined : row.live !== "none" && status.live.length === 0;
        return false;
      },
    });
    if ("leased" in r) {
      (r as LeaseHandle).release();
      return "1";
    }
    return errored ? "E" : "0";
  };

  it("keeps every admit and refuse of a grid of single attempts", async () => {
    const rows = grid(true);
    let out = "";
    for (const [n, row] of rows.entries()) out += await decide(row, n, true);
    expect(rows.length).toBe(1120);
    expect(out).toBe(RECORDED_GRID);
  }, 120_000); // 1,120 temp directories take seconds, and far longer under the load of a full run, so the default 5 s would fail it for time alone.

  it("keeps every admit and refuse of the same grid in count mode, one holder filling the capacity", async () => {
    const rows = grid(false);
    let out = "";
    for (const [n, row] of rows.entries()) out += await decide(row, n, false);
    expect(rows.length).toBe(560);
    expect(out).toBe(RECORDED_COUNT);
  }, 120_000);

  it("keeps the order and the wait of three waiters admitted one at a time behind a holder", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const lease = scriptedLease(join(tmp, "lease-queue"), { policy: { heavyCeiling: 1, heavyWarning: 1 }, alive: [process.pid, 4242] });
    const ticks = { idle: 10_000, total: 20_000 };
    const opts = (): LeaseOptions => lease.opts({ headroom: scriptedHeadroomSampler(reading(4)), cpuTimes: () => ticks, pollMs: 3_000 });
    mkdirSync(lease.dir, { recursive: true, mode: 0o700 });
    plantCpu(lease, 0.1, { idle: 9_900, total: 19_000 }, { ageMs: 5_000 });
    plantHolder(lease, "4242-live", { weight: 5 * GB });
    // The live holder is released on the fifth sleep and each admitted waiter releases at its admission, so the line drains in its own order.
    lease.clock.onSleep = () => {
      if (lease.clock.sleeps.length === 5) rmSync(join(lease.dir, "holders", "4242-live.json"), { force: true });
    };
    const order: string[] = [];
    const waiter = async (name: string, meta: HolderMeta, yields: number): Promise<void> => {
      for (let i = 0; i < yields; i++) await new Promise((r) => setImmediate(r));
      const r = await acquireLease(opts(), meta, { maxWaitMs: 120_000 });
      if ("leased" in r) {
        order.push(`${name}@${(r as LeaseHandle).admission.waitedMs}`);
        (r as LeaseHandle).release();
      } else order.push(`${name}:${r.refused}`);
    };
    await Promise.all([
      waiter("gated-a", { command: "a", cwd: "/w", weight: 3 * GB, gated: true }, 0),
      waiter("gated-b", { command: "b", cwd: "/w", weight: 3 * GB, gated: true }, 2),
      waiter("plain-c", { command: "c", cwd: "/w", weight: GB }, 4),
    ]);
    expect(order.join(" ")).toBe(RECORDED_QUEUE);
  });
});
