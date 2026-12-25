import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { isHeavyHookCall, runHook } from "../src/lease-hook.js";
import { loadLightRules } from "../src/lease-weights.js";
import { isolatedLeaseEnv, scriptedLease } from "./helpers/lease.js";

/** `light.json` lets named commands run without a lease; whatever a rule does not plainly cover stays leased. */
describe("light rules", () => {
  let root: string;
  let web: string;
  let other: string;
  let dir: string;
  let env: NodeJS.ProcessEnv;

  const initRepo = (name: string): string => {
    const repo = join(root, name);
    mkdirSync(join(repo, "sub"), { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", `git@github.com:acme/${name}.git`]);
    return repo;
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "lease-light-"));
    web = initRepo("web");
    other = initRepo("other");
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  beforeEach(() => {
    dir = mkdtempSync(join(root, "lease-"));
    env = isolatedLeaseEnv(dir, { CO_LEASE_HOOK: "on" });
  });

  const RULES = [
    { pattern: "npm run test:unit(?: .*)?", repo: "acme/web" },
    { pattern: "(?:npx )?vitest run(?: .*)?", repo: "ACME/Web" },
    { pattern: "xcodebuild .*", repo: "acme/web" },
  ];
  const install = (rules: unknown): void => writeFileSync(join(dir, "light.json"), JSON.stringify(rules));
  const heavy = (command: string, cwd: string): boolean =>
    isHeavyHookCall(JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", cwd, tool_input: { command } }), env);

  it.each<[string, () => string, () => string, boolean]>([
    ["a covered command", () => "npm run test:unit", () => web, false],
    ["a covered command with arguments", () => "npm run test:unit -- tests/a.test.ts", () => web, false],
    ["a subdirectory of the repo", () => "npm run test:unit", () => join(web, "sub"), false],
    ["a repo compared case-insensitively", () => "npx vitest run a", () => web, false],
    ["a command reached by its path", () => "./node_modules/.bin/vitest run a", () => web, false],
    ["assignments, wrappers and a pipe", () => "CI=1 timeout 60 npm run test:unit 2>&1 | tail -5", () => web, false],
    ["two covered commands", () => "npm run test:unit && npx vitest run", () => web, false],
    ["sh -c", () => "bash -c 'npm run test:unit'", () => web, false],
    ["a leading cd into the repo", () => `cd ${web} && npm run test:unit`, () => other, false],
    ["another repo", () => "npm run test:unit", () => other, true],
    ["a directory that is no repo", () => "npm run test:unit", () => root, true],
    ["a leading cd out of the repo", () => `cd ${other} && npm run test:unit`, () => web, true],
    ["a later cd", () => `echo hi; cd ${other} && npm run test:unit`, () => web, true],
    ["a second cd", () => `cd ${web} && cd ${other} && npm run test:unit`, () => web, true],
    ["a cd inside sh -c", () => `bash -c 'cd ${other} && npm run test:unit'`, () => web, true],
    ["a pushd", () => `pushd ${other}; npm run test:unit`, () => web, true],
    ["an uncovered command beside a covered one", () => "npm run test:unit && npm run build", () => web, true],
    ["a pattern that covers only the start", () => "npm run test:unit:coverage", () => web, true],
    ["a pattern that covers only the end", () => "npm --prefix ../other run test:unit", () => web, true],
    ["a simulator run", () => "xcodebuild test -destination 'platform=iOS Simulator,name=iPhone'", () => web, true],
  ])("%s", (_name, command, cwd, expected) => {
    install(RULES);
    expect(heavy(command(), cwd())).toBe(expected);
  });

  it("applies a rule with no repo everywhere, whatever cd the command holds", () => {
    install([{ pattern: "npx vitest run" }]);
    expect(heavy(`echo hi; cd ${other} && npx vitest run`, root)).toBe(false);
  });

  it("covers a command that only CO_LEASE_PATTERNS_FILE makes heavy", () => {
    const patterns = join(dir, "patterns.json");
    writeFileSync(patterns, JSON.stringify(["buck2 test"]));
    env = { ...env, CO_LEASE_PATTERNS_FILE: patterns };
    expect(heavy("buck2 test //a", web)).toBe(true);
    install([{ pattern: "buck2 test //a" }]);
    expect(heavy("buck2 test //a", web)).toBe(false);
  });

  it("keeps every command leased with no file", () => {
    expect(heavy("npm run test:unit", web)).toBe(true);
  });

  it("reads CO_LEASE_LIGHT_FILE in place of the lease directory's file", () => {
    install([{ pattern: "npm run test:unit" }]);
    const file = join(dir, "elsewhere.json");
    writeFileSync(file, "[]");
    env = { ...env, CO_LEASE_LIGHT_FILE: file };
    expect(heavy("npm run test:unit", web)).toBe(true);
  });

  describe("runHook", () => {
    const SESSION = 7001;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const run = async (command: string, background: boolean): Promise<string> => {
      const { dir: _dir, policy: _policy, warn: _warn, ...lease } = scriptedLease(dir, { alive: [SESSION] }).opts();
      let out = "";
      await runHook([], {
        env: { ...env, CO_LEASE_SESSION_PID: String(SESSION) },
        readStdin: async () => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", cwd: web, tool_input: { command, run_in_background: background } }),
        out: (t) => void (out += t),
        lease,
      });
      return out;
    };
    const holders = (): string[] => (existsSync(join(dir, "holders")) ? readdirSync(join(dir, "holders")) : []);

    it.each([false, true])("takes no slot and prints nothing for a light command (background %s)", async (background) => {
      install(RULES);
      expect(await run("npm run test:unit", background)).toBe("");
      expect(holders()).toEqual([]);
    });

    it("takes a slot for an uncovered command", async () => {
      install(RULES);
      expect(await run("npm run build", false)).toContain("lease: admitted");
      expect(holders()).toEqual(["hook-toolu_1.json"]);
    });
  });

  describe("loadLightRules", () => {
    it.each<[string, (file: string) => void, unknown[], number]>([
      ["a missing file is silent", () => {}, [], 0],
      ["malformed JSON", (f) => writeFileSync(f, "{"), [], 1],
      ["JSON that is not an array", (f) => writeFileSync(f, "{}"), [], 1],
      ["bad entries are dropped", (f) => writeFileSync(f, JSON.stringify([null, {}, { pattern: "(" }, { pattern: "a)|(b" }, { pattern: "x", repo: 7 }, { pattern: "ok" }])), [{ pattern: "ok" }], 1],
      ["a symlink is not read", (f) => { writeFileSync(`${f}.real`, '[{"pattern":"ok"}]'); symlinkSync(`${f}.real`, f); }, [], 1],
    ])("%s", (_name, write, rules, warnings) => {
      write(join(dir, "light.json"));
      const lines: string[] = [];
      expect(loadLightRules(env, (l) => lines.push(l))).toEqual(rules);
      expect(lines).toHaveLength(warnings);
    });
  });
});
