import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeHalt } from "../src/halt.js";
import { hookEntryScript, runHook } from "../src/lease-hook.js";
import { plantHolder, scriptedLease, type ScriptedLease } from "./helpers/lease.js";

/** Both hooks during a halt (#389). */
let tmp: string;
let dir: string;
let queue: string;
let lease: ScriptedLease;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "halt-hook-"));
  dir = join(tmp, "lease");
  queue = join(tmp, "heavy-queue");
  writeFileSync(queue, '#!/bin/sh\nexec node "$HOME/x/dist/src/cli-heavy-queue.js" "$@"\n', { mode: 0o755 });
  lease = scriptedLease(dir);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, "light.json"), JSON.stringify([{ pattern: "npm run test:unit" }]));
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({ HOME: tmp, CO_LEASE_DIR: dir, CO_LEASE_HOOK: "on", CO_LEASE_SESSION_PID: String(process.pid), ...extra });
const halt = (): void => void writeHalt(dir, "video call", lease.clock.ms);
const holders = (sub = "holders"): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)) : []);

async function hook(args: string[], stdin: string, extra: NodeJS.ProcessEnv = {}, heavyQueuePath = queue): Promise<string> {
  let text = "";
  expect(await runHook(args, { env: env(extra), readStdin: async () => stdin, out: (t) => void (text += t), lease: lease.opts(), heavyQueuePath })).toBe(0);
  return text;
}
const claude = async (command: string, input: Record<string, unknown> = {}, extra: NodeJS.ProcessEnv = {}, heavyQueuePath = queue) => {
  const text = await hook([], JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", cwd: tmp, tool_input: { command, ...input } }), extra, heavyQueuePath);
  return text === "" ? undefined : JSON.parse(text).hookSpecificOutput;
};

describe("the Claude Code hook during a halt", () => {
  // [name, command, extra tool input]
  it.each<[string, string, Record<string, unknown>]>([
    ["a heavy command", "npm test", {}],
    ["a command a light rule covers", "npm run test:unit", {}],
    ["a background heavy command", "npm test", { run_in_background: true }],
    ["a background light command", "npm run test:unit", { run_in_background: true }],
    ["a simulator command", "xcrun simctl boot x", {}],
  ])("reroutes %s to the queue at once", async (_name, command, input) => {
    halt();
    const got = await claude(command, input);
    expect(got).toMatchObject({ permissionDecision: "allow", updatedInput: { run_in_background: true } });
    expect(got.updatedInput.command).toContain(`run --label "lease-hook: `);
    expect(got.updatedInput.command.endsWith(`--shell '${command}'`)).toBe(true);
    for (const text of [got.permissionDecisionReason, got.additionalContext]) {
      expect(text).toContain("the owner has halted heavy work");
      expect(text).toContain("video call");
      expect(text).toContain("waits in the queue until they resume");
      expect(text).toContain("Do not resume or bypass");
    }
    expect(lease.clock.sleeps).toEqual([]);
    expect(holders()).toEqual([]);
    expect(holders("simulator")).toEqual([]);
  });

  it("reroutes a call that was already waiting when the halt began", async () => {
    plantHolder(lease, "hook-other", { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });
    lease.clock.onSleep = () => {
      if (lease.clock.sleeps.length === 3) halt();
    };
    expect((await claude("npm test")).permissionDecisionReason).toContain("the owner has halted heavy work");
    expect(lease.clock.sleeps).toHaveLength(3);
  });

  it("leaves a light command alone with no halt", async () => {
    expect(await claude("npm run test:unit")).toBeUndefined();
  });

  it("leaves a command that is not heavy alone", async () => {
    halt();
    expect(await claude("git status")).toBeUndefined();
    expect(await claude("claude-orchestrator-heavy-queue status")).toBeUndefined();
  });

  it("admits a call that runs inside a live holder", async () => {
    plantHolder(lease, "hook-outer", { pid: process.pid, expiresAt: lease.clock.ms + 600_000 });
    halt();
    // The options a session inside a queue job gets from `CO_LEASE_HOLDER`.
    lease = { ...lease, opts: (over) => scriptedLease(dir).opts({ inheritedHolderId: "hook-outer", ...over }) };
    expect(await claude("npm test")).toMatchObject({ additionalContext: expect.stringMatching(/^lease: admitted/) });
  });

  it("denies, saying why, when there is no heavy-queue to send the command to", async () => {
    halt();
    const got = await claude("npm test", {}, {}, join(tmp, "missing"));
    expect(got).toMatchObject({ permissionDecision: "deny" });
    expect(got.permissionDecisionReason).toContain("the owner has halted heavy work");
  });
});

describe("the Antigravity hook during a halt", () => {
  const agy = async (command: string, heavyQueuePath = queue) => {
    const text = await hook(["--antigravity"], JSON.stringify({ hookEventName: "PreToolUse", cwd: tmp, toolCall: { name: "run_command", args: { CommandLine: command } } }), {}, heavyQueuePath);
    return text === "" ? undefined : JSON.parse(text);
  };

  it.each(["npm test", "npm run test:unit"])("denies %j, naming the halt and the queue command", async (command) => {
    halt();
    const got = await agy(command);
    expect(got.decision).toBe("deny");
    expect(got.reason).toContain("the owner has halted heavy work");
    expect(got.reason).toContain("Do not resume or bypass");
    expect(got.reason.split("\n").at(-1)).toContain(`--shell '${command}'`);
  });

  it("denies when there is no heavy-queue, rather than letting the command run", async () => {
    halt();
    const got = await agy("npm test", join(tmp, "missing"));
    expect(got).toMatchObject({ decision: "deny", reason: expect.stringContaining("the owner has halted heavy work") });
  });

  it("stays quiet on a light command with no halt", async () => {
    expect(await agy("npm run test:unit")).toBeUndefined();
  });
});

describe("the shell pre-filter", () => {
  it.each(["npm run test:unit", "npx vitest run a.test.ts"])("lets a command a light rule may cover reach node: %s", (command) => {
    writeFileSync(join(tmp, "cli-lease.js"), 'process.stdout.write("node");');
    writeFileSync(join(tmp, "entry.sh"), hookEntryScript(join(tmp, "cli-lease.js")));
    const ran = spawnSync("/bin/sh", [join(tmp, "entry.sh")], { input: JSON.stringify({ tool_input: { command } }), encoding: "utf8", env: { PATH: process.env.PATH, CO_LEASE_HOOK: "on" } });
    expect(ran.stdout).toBe("node");
  });
});
