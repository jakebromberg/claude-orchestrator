import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireLease, type LeaseHandle } from "../src/lease.js";
import { scriptedHeadroomSampler } from "../src/testing.js";
import { plantHolder, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

// The logging code is the only caller of `describeJoin`, so a throw from it stands for any throw while the depth is measured. The spy shows the measuring ran.
const describeJoin = vi.hoisted(() => vi.fn((): never => { throw new Error("measuring failed"); }));
vi.mock("../src/lease-blocked.js", async (original) => ({ ...(await original<typeof import("../src/lease-blocked.js")>()), describeJoin }));

describe("a throw while the queue depth at the join is measured", () => {
  let tmp: string;
  let lease: ScriptedLease;
  beforeEach(() => {
    describeJoin.mockClear();
    tmp = mkdtempSync(join(tmpdir(), "lease-joined-throw-"));
    lease = scriptedLease(join(tmp, "lease"), { policy: { heavyCeiling: 1, heavyWarning: 1 }, alive: [process.pid, 4242] });
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  const opts = () => lease.opts({ headroom: scriptedHeadroomSampler({ level: "normal", step: 4, signals: null }) });

  it("leaves a refusal a refusal: not an error, not a fail-open that runs the command unleased, and no joined", async () => {
    plantHolder(lease, "4242-live");
    const r = await acquireLease(opts(), { command: "npm test", cwd: "/w" }, { maxWaitMs: 0 });
    expect(r).toMatchObject({ refused: "max-wait" });
    expect(describeJoin).toHaveBeenCalledTimes(1);
    expect(lease.events.map((e) => e.type)).toEqual(["blocked", "timeout"]);
    expect(lease.events.at(-1)).not.toHaveProperty("joined");
    expect(lease.warnings).toEqual([]);
  });

  it("leaves an admission an admission, with no joined", async () => {
    const h = (await acquireLease(opts(), { command: "npm test", cwd: "/w" }, { maxWaitMs: 0 })) as LeaseHandle;
    expect(h.leased).toBe(true);
    expect(describeJoin).toHaveBeenCalledTimes(1);
    h.release();
    expect(lease.events.map((e) => e.type)).toEqual(["acquire", "release"]);
    expect(lease.events[0]).not.toHaveProperty("joined");
    expect(lease.warnings).toEqual([]);
  });

  it("does not measure again at a later poll: only the first poll is the join", async () => {
    plantHolder(lease, "4242-live");
    describeJoin.mockImplementationOnce(() => {
      throw new Error("measuring failed");
    });
    describeJoin.mockImplementation((() => ({ waiting: 9, ahead: 9, live: 9 })) as never);
    lease.clock.onSleep = () => rmSync(join(lease.dir, "holders", "4242-live.json"), { force: true });
    const h = (await acquireLease(opts(), { command: "npm test", cwd: "/w" })) as LeaseHandle;
    expect(h.leased).toBe(true);
    expect(describeJoin).toHaveBeenCalledTimes(1);
    expect(lease.events.find((e) => e.type === "acquire")).not.toHaveProperty("joined");
  });
});
