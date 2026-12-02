import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gatherCollisionInputs, gatherCollisionInputsAsync } from "../src/collision-check.js";
import { DEAD_OWNER_CLAIM_MS, defaultLeaseOptions } from "../src/lease.js";
import { weightForCommands, type GitLookup } from "../src/lease-weights.js";
import { psField } from "../src/ps.js";
import {
  BLOCKING_BUDGET_MS,
  GIT_TIMEOUT_MS,
  MAX_PR_CANDIDATES_VERIFIED,
  PROCESS_COMMAND_TIMEOUT_MS,
  SYNC_CALL_TIMEOUT_MS,
  WEIGHT_GIT_TIMEOUT_MS,
} from "../src/sync-budget.js";

// `psField` is spied on, still calling the real one, so the default `processCommand`'s bound can be read from its call.
vi.mock("../src/ps.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/ps.js")>();
  return { ...real, psField: vi.fn(real.psField) };
});

// A session holder is reaped 90 s after its last 30 s beat, and a blocking stretch can begin right after a beat.
describe("synchronous call budgets", () => {
  // The post-check's weight lookup: several commands, one cwd, so memoizedGit answers each fact once.
  const weightLookupCalls = (): number => {
    let calls = 0;
    const git: GitLookup = {
      toplevel: () => (calls++, "/work"),
      origin: () => (calls++, "git@github.com:o/r.git"),
    };
    const dir = mkdtempSync(join(tmpdir(), "co-budget-"));
    try {
      // A rule per git fact: `owner/repo` asks for the origin, an absolute path for the toplevel.
      writeFileSync(join(dir, "weights.json"), JSON.stringify([
        { pattern: "^npm", repo: "o/r", gb: 1 },
        { pattern: "^pytest", repo: "/work", gb: 2 },
      ]));
      weightForCommands(["npm test", "npm run typecheck", "pytest -q", "ruff check ."], "/work", { CO_LEASE_DIR: dir }, () => {}, git);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    return calls;
  };

  it.each([
    { name: "PR verification plus the commit count", stretch: (MAX_PR_CANDIDATES_VERIFIED + 1) * SYNC_CALL_TIMEOUT_MS },
    { name: "setUpWorktree's four git calls", stretch: 4 * GIT_TIMEOUT_MS },
    { name: "the post-check weight lookup's git calls", stretch: weightLookupCalls() * WEIGHT_GIT_TIMEOUT_MS },
    // `attempt()` continues at most one dead owner's group, so one `processCommand` (a bounded `ps`) runs per acquire.
    { name: "the dead-owner check's one leader lookup", stretch: PROCESS_COMMAND_TIMEOUT_MS },
  ])("keeps $name within the heartbeat window", ({ stretch }) => {
    expect(stretch).toBeLessThanOrEqual(BLOCKING_BUDGET_MS);
  });

  it("lets a dead owner's claim outlast its leader lookup many times over, so a claim expires only after its claimant is done", () => {
    expect(DEAD_OWNER_CLAIM_MS).toBeGreaterThanOrEqual(10 * PROCESS_COMMAND_TIMEOUT_MS);
  });

  it("bounds the default processCommand's ps call by PROCESS_COMMAND_TIMEOUT_MS", () => {
    const dir = mkdtempSync(join(tmpdir(), "budget-ps-"));
    try {
      defaultLeaseOptions({ CO_LEASE_DIR: dir }, { warn: () => {} }).processCommand!(process.pid);
      expect(psField).toHaveBeenCalledWith(process.pid, "command", { timeoutMs: PROCESS_COMMAND_TIMEOUT_MS });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("makes at most two git calls for the weight lookup, whatever the number of commands", () => {
    expect(weightLookupCalls()).toBeLessThanOrEqual(2);
  });

  // `setStatus` yields to the timers phase before `onStatusChange`, and `createLabelSyncHandler` yields between
  // remove and add, so PR verification / commit-count and label-sync calls run in separate event-loop turns.
  it("keeps label sync's verification and `failed` label within the heartbeat window (separate turns)", () => {
    const verificationStretch = MAX_PR_CANDIDATES_VERIFIED * SYNC_CALL_TIMEOUT_MS;
    const labelCallStretch = SYNC_CALL_TIMEOUT_MS;
    expect(Math.max(verificationStretch, labelCallStretch)).toBeLessThanOrEqual(BLOCKING_BUDGET_MS);
  });

  it("keeps label sync's verification, commit count and `succeeded` label within the heartbeat window (separate turns)", () => {
    const verificationAndCommitStretch = (MAX_PR_CANDIDATES_VERIFIED + 1) * SYNC_CALL_TIMEOUT_MS;
    const labelCallStretch = SYNC_CALL_TIMEOUT_MS;
    expect(Math.max(verificationAndCommitStretch, labelCallStretch)).toBeLessThanOrEqual(BLOCKING_BUDGET_MS);
  });

  // Every git call gatherCollisionInputs makes with one sequential entry and `peers` peer worktrees.
  const gitCalls = (peers: number): number => {
    let total = 0;
    gatherCollisionInputs({
      runCommand: () => (total++, "abc\n"),
      existsSync: () => true,
      currentWorktree: "/wt",
      peers: Array.from({ length: peers }, (_, i) => ({ slug: `p${i}`, worktreePath: `/peer${i}` })),
      entries: [{ dir: "migrations", pattern: "(\\d{4})_.*\\.sql" }],
      baseBranch: "main",
    });
    return total;
  };

  it("counts the fetch, the current worktree's merge-base and two diffs per entry, and a merge-base and one diff per entry per peer", () => {
    expect(gitCalls(0)).toBe(4);
    expect(gitCalls(3) - gitCalls(2)).toBe(2);
  });

  it("keeps the async collision check with many peers within the heartbeat window by yielding per peer", async () => {
    const peers = 10;
    let inTurn = 0;
    let maxInTurn = 0;
    await gatherCollisionInputsAsync({
      runCommand: () => {
        inTurn++;
        maxInTurn = Math.max(maxInTurn, inTurn);
        return "abc\n";
      },
      yieldTurn: async () => {
        inTurn = 0;
      },
      existsSync: () => true,
      currentWorktree: "/wt",
      peers: Array.from({ length: peers }, (_, i) => ({ slug: `p${i}`, worktreePath: `/peer${i}` })),
      entries: [{ dir: "migrations", pattern: "(\\d{4})_.*\\.sql" }],
      baseBranch: "main",
    });
    expect(maxInTurn).toBe(4);
    expect(maxInTurn * SYNC_CALL_TIMEOUT_MS).toBeLessThanOrEqual(BLOCKING_BUDGET_MS);
  });
});
