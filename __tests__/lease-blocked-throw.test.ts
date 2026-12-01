import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLease, type LeaseHandle } from "../src/lease.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantHolder, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

// The logging code is the only caller of `describeBlock`, so a throw from it stands for any throw in that block.
vi.mock("../src/lease-blocked.js", async (original) => ({ ...(await original<typeof import("../src/lease-blocked.js")>()), describeBlock: () => { throw new Error("logging failed"); } }));

const GB = 2 ** 30;

describe("a throw in the blocked-reason logging", () => {
  let tmp: string;
  let lease: ScriptedLease;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-blocked-throw-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 4, heavyWarning: 1 }, alive: [process.pid, 4242] });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const at = (step: number) =>
    lease.opts({ headroom: scriptedHeadroomSampler({ level: step === 0 ? "critical" : "normal", step, signals: { level: step === 0 ? "critical" : "normal", memsizeBytes: 16 * GB, freePct: 62.5 } }) });

  it("leaves a refusal a refusal: not an error, not a fail-open that runs the command unleased", async () => {
    plantHolder(lease, "4242-live", { weight: 5 * GB });
    const r = await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB }, { maxWaitMs: 4_000 });
    expect(r).toMatchObject({ refused: "max-wait" });
    expect(lease.events.map((e) => e.type)).toEqual(["timeout"]);
    expect(lease.warnings).toEqual([]);
  });

  it("leaves an admission an admission", async () => {
    const r = (await acquireLease(at(4), { command: "npm test", cwd: "/w", weight: 3 * GB }, { maxWaitMs: 0 })) as LeaseHandle;
    expect(r.leased).toBe(true);
    r.release();
    expect(lease.events.map((e) => e.type)).toEqual(["acquire", "release"]);
  });
});
