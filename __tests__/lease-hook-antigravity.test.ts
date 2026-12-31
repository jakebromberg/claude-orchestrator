import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityEntries, hookEntryScript, runHook } from "../src/lease-hook.js";

const CLI = "/opt/co/dist/src/cli-lease.js";

let home: string;
let heavyQueue: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "agy hook-"));
  heavyQueue = join(home, "heavy queue");
  writeFileSync(heavyQueue, '#!/bin/sh\n# stands in for cli-heavy-queue.js\nfor a in "$@"; do printf "[%s]" "$a"; done\n', { mode: 0o755 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const call = (command: unknown, over: Record<string, unknown> = {}): string =>
  JSON.stringify({ hookEventName: "PreToolUse", cwd: home, stepIdx: 2, toolCall: { id: "call_1", name: "run_command", args: { CommandLine: command } }, ...over });

/** What the hook prints for `stdin`; its exit code must be 0 whatever it reads. */
async function answer(stdin: string, env: NodeJS.ProcessEnv = {}, queue = heavyQueue): Promise<string> {
  let text = "";
  const code = await runHook(["--antigravity"], {
    env: { HOME: home, CO_LEASE_DIR: join(home, "lease"), CO_LEASE_HOOK: "on", ...env },
    readStdin: async () => stdin,
    out: (t) => void (text += t),
    heavyQueuePath: queue,
  });
  expect(code).toBe(0);
  return text;
}

describe("the Antigravity hook (#388)", () => {
  it.each([
    "swift build",
    "npm test",
    "cd app && npm test",
    `bash -c 'npm test'`,
    `npm test -- -t "it's $HOME"`,
    "echo one\nnpm test",
  ])("denies %j with a queue command that runs it unchanged", async (command) => {
    const { decision, reason, ...rest } = JSON.parse(await answer(call(command)));
    expect(decision).toBe("deny");
    // Antigravity parses the answer strictly: an unknown key makes it ignore the hook.
    expect(rest).toEqual({});
    const suggested = reason.slice(reason.indexOf("\n") + 1);
    const ran = execFileSync("/bin/sh", ["-c", suggested], { encoding: "utf8" });
    expect(ran.startsWith("[run][--label][antigravity: ")).toBe(true);
    expect(ran.endsWith(`[--shell][${command}]`)).toBe(true);
  });

  it("does not deny the command it suggests", async () => {
    const { reason } = JSON.parse(await answer(call("npm test")));
    expect(await answer(call(reason.slice(reason.indexOf("\n") + 1)))).toBe("");
  });

  it.each([
    ["a light command", call("git status")],
    ["another tool", call("npm test", { toolCall: { name: "view_file", args: { CommandLine: "npm test" } } })],
    ["another event", call("npm test", { hookEventName: "PostToolUse" })],
    ["a command that is not text", call(7)],
    ["no tool call", "{}"],
    ["null", "null"],
    ["text that is not JSON", "npm test"],
  ])("prints nothing for %s, so Antigravity's own permission rules decide", async (_name, stdin) => {
    expect(await answer(stdin)).toBe("");
  });

  it("prints nothing with the hook switched off", async () => {
    expect(await answer(call("npm test"), { CO_LEASE_HOOK: undefined })).toBe("");
  });

  it("prints nothing when heavy-queue is not installed, since there is nowhere to send the command", async () => {
    expect(await answer(call("npm test"), {}, join(home, "missing"))).toBe("");
  });

  it("applies the machine's light rules and extra patterns", async () => {
    mkdirSync(join(home, "lease"), { mode: 0o700 });
    writeFileSync(join(home, "lease", "light.json"), JSON.stringify([{ pattern: "npm run test:unit" }]));
    const patterns = join(home, "patterns.json");
    writeFileSync(patterns, JSON.stringify(["scripts/gate\\.sh"]));
    expect(await answer(call("npm run test:unit"))).toBe("");
    expect(await answer(call("scripts/gate.sh"))).toBe("");
    expect(JSON.parse(await answer(call("scripts/gate.sh"), { CO_LEASE_PATTERNS_FILE: patterns })).decision).toBe("deny");
  });

  it("takes no slot", async () => {
    await answer(call("npm test"));
    expect(readdirSync(home)).toEqual(["heavy queue"]);
  });
});

describe("the Antigravity settings entry (#388)", () => {
  it("prints one hooks.json entry for run_command that turns the gate on for itself", async () => {
    let text = "";
    await runHook(["--antigravity", "--print-settings-entry"], { env: {}, readStdin: async () => "", out: (t) => void (text += t) });
    const entries = JSON.parse(text);
    expect(entries).toEqual(antigravityEntries());
    expect(Object.keys(entries)).toEqual(["heavy-queue"]);
    expect(entries["heavy-queue"].PreToolUse[0].matcher).toBe("run_command");
    expect(entries["heavy-queue"].PreToolUse[0].hooks[0].command).toContain("CO_LEASE_HOOK=on");
  });

  it.each([
    ["npm test", "hook --antigravity|"],
    ["git status", ""],
  ])("runs the CLI in Antigravity mode only for a command the pre-filter keeps: %s", (command, expected) => {
    const dir = join(home, "co's dist");
    mkdirSync(dir);
    writeFileSync(join(dir, "cli-lease.js"), 'process.stdout.write(process.argv.slice(2).join(" ") + "|");');
    writeFileSync(join(dir, "lease-hook-entry.sh"), hookEntryScript());
    const hook = antigravityEntries(join(dir, "cli-lease.js"))["heavy-queue"].PreToolUse[0].hooks[0];
    const run = spawnSync("/bin/sh", ["-c", hook.command], { input: call(command), encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } });
    expect(run.stderr).toBe("");
    expect(run.status).toBe(0);
    expect(run.stdout).toBe(expected);
  });

  it("lets the call through, with a message, when the build is missing", () => {
    const hook = antigravityEntries(CLI)["heavy-queue"].PreToolUse[0].hooks[0];
    const run = spawnSync("/bin/sh", ["-c", hook.command], { input: call("npm test"), encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr).toContain("lease-hook-entry.sh is missing");
  });
});
