import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { tryAcquireLease, type LeaseOptions } from "../src/lease.js";
import { isHeavyCommand, preFilterWords, runHook } from "../src/lease-hook.js";
import { isolatedLeaseEnv, scriptedLease, type FakeLeaseClock, type ScriptedLease } from "./helpers/lease.js";

// The hook hands `execFileSync` to nothing for a light command, so a spy on it shows whether the classifier shelled out to git.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, execFileSync: vi.fn(actual.execFileSync) };
});

const spawnGrep = (words: string, input: string): boolean => spawnSync("grep", ["-qE", words], { input }).status === 0;

/**
 * git push is never heavy (owner rule, 2026-12-09); do not reintroduce a pre-push or any other condition.
 *
 * The rule was broken once by the matcher work and once more by a pre-push hook condition. The condition "a pre-push
 * hook exists" is true in every repo that installs a guard hook, which is a cheap text scan, so a push queued behind
 * whole build gates and was denied after 450 s. Any hook-existence or hook-content condition is ruled out for the same
 * reason, not only that one: a push that has to wait on the lease, or be denied by it, is a defect.
 *
 * Every row here is a form of `git push`. The classifier must call it light, and the hook's PreToolUse path must take
 * no slot, write no ticket, sleep not at all and shell out to nothing, even with the one slot held by someone else
 * and a repo whose `pre-push` hook is executable and runs something expensive-looking.
 */
describe("git push is never heavy (owner rule, 2026-12-09)", () => {
  const SESSION = 7001;
  let root: string;
  let tmp: string;
  let dir: string;
  let fake: FakeLeaseClock;
  let scripted: ScriptedLease;
  /** Repos by fixture name; every one but `plain` and `notRepo` has an executable `pre-push` hook that runs `npm test`. */
  let repos: Record<"hooked" | "hooksPath" | "worktree" | "plain" | "notRepo", string>;

  const initRepo = (repo: string): void => {
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    writeFileSync(join(repo, "a.txt"), "hello\n");
    execFileSync("git", ["-C", repo, "add", "a.txt"]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  };
  const writeExpensiveHook = (file: string): void => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "#!/bin/sh\nnpm test\n");
    chmodSync(file, 0o755);
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "lease-hook-push-"));
    const hooked = join(root, "hooked");
    initRepo(hooked);
    writeExpensiveHook(join(hooked, ".git/hooks/pre-push"));
    const hooksPath = join(root, "hooks-path");
    initRepo(hooksPath);
    writeExpensiveHook(join(hooksPath, ".githooks/pre-push"));
    execFileSync("git", ["-C", hooksPath, "config", "core.hooksPath", ".githooks"]);
    const worktree = join(root, "worktree");
    execFileSync("git", ["-C", hooked, "worktree", "add", "-q", "-b", "wt", worktree]);
    const plain = join(root, "plain");
    initRepo(plain);
    const notRepo = join(root, "not-a-repo");
    mkdirSync(notRepo, { recursive: true });
    repos = { hooked, hooksPath, worktree, plain, notRepo };
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-hook-push-ev-"));
    dir = join(tmp, "lease");
    scripted = scriptedLease(dir, { alive: [SESSION] });
    fake = scripted.clock;
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));

  /** Holds the one slot with a holder that outlives a 450 s wait, so a call that wanted a slot would wait and be denied. */
  const fillSlot = (): void => {
    scripted.alive.add(7002);
    tryAcquireLease(scripted.opts(), { command: "npm test", cwd: "/", detached: { id: "hook-other", sessionPid: 7002, expiresAt: fake.ms + 600_000 } });
  };
  const entries = (sub: string): string[] => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).sort() : []);

  /** Runs the real hook entry point for `command` called from `cwd`, with the slot held by another holder. */
  const runPreToolUse = async (command: string, cwd: string): Promise<string> => {
    fillSlot();
    let out = "";
    const { dir: _dir, policy: _policy, warn: _warn, ...injected } = scripted.opts();
    const lease: Partial<LeaseOptions> = injected;
    await runHook([], {
      env: isolatedLeaseEnv(dir, { CO_LEASE_HOOK: "on", CO_LEASE_SESSION_PID: String(SESSION), BASH_DEFAULT_TIMEOUT_MS: undefined }),
      readStdin: async () => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_use_id: "toolu_1", cwd, tool_input: { command } }),
      out: (t) => void (out += t),
      lease,
    });
    return out;
  };

  const hooked = (): string => repos.hooked;
  type Row = [name: string, command: () => string, cwd: keyof typeof repos];
  const PUSH_FORMS: Row[] = [
    // With or without a pre-push hook, in a worktree, and where the repo cannot be resolved.
    ["a plain push in a repo whose pre-push hook is executable", () => "git push origin HEAD", "hooked"],
    ["a plain push with core.hooksPath naming an executable pre-push", () => "git push origin HEAD", "hooksPath"],
    ["a push in a worktree whose common dir has an executable pre-push", () => "git push origin HEAD", "worktree"],
    ["a push in a repo with no pre-push hook", () => "git push origin HEAD", "plain"],
    ["a push where the repo cannot be resolved", () => "git push origin HEAD", "notRepo"],
    ["a bare push", () => "git push", "hooked"],
    // Flags.
    ["--no-verify", () => "git push --no-verify origin HEAD", "hooked"],
    ["--force-with-lease", () => "git push --force-with-lease origin HEAD", "hooked"],
    ["--force-with-lease=ref:sha", () => "git push --force-with-lease=main:abc123 origin HEAD", "hooked"],
    ["-u", () => "git push -u origin HEAD", "hooked"],
    ["--delete", () => "git push origin --delete feature", "hooked"],
    ["--delete first", () => "git push --delete origin feature", "hooked"],
    ["a colon refspec deletion", () => "git push origin :feature", "hooked"],
    ["--help", () => "git push --help", "hooked"],
    ["-h", () => "git push -h", "hooked"],
    ["an argument after -- that names --no-verify", () => "git push origin -- --no-verify", "hooked"],
    // Global options.
    ["-C <dir> naming the hooked repo, from a repo without one", () => `git -C '${hooked()}' push`, "plain"],
    ["-C <dir> with --delete", () => `git -C '${hooked()}' push origin --delete feature`, "plain"],
    ["-C <dir> with --force-with-lease", () => `git -C '${hooked()}' push --force-with-lease origin HEAD`, "plain"],
    ["-C <dir> that does not exist", () => `git -C '${join(tmpdir(), "no-such-dir-for-push")}' push`, "hooked"],
    ["an empty -C", () => 'git -C "" push', "hooked"],
    ["a -C with a quote in it", () => `git -C "O'Brien" push`, "hooked"],
    ["-c k=v", () => "git -c k=v push origin HEAD", "hooked"],
    ["-c core.hooksPath=<dir>", () => "git -c core.hooksPath=.githooks push", "hooksPath"],
    ["-c and -C together", () => `git -c core.sshCommand='ssh -i key' -C '${hooked()}' push`, "plain"],
    ["--no-pager", () => `git --no-pager -C '${hooked()}' push origin HEAD`, "plain"],
    ["-C split across a continuation", () => `git -C '${hooked()}' \\\n  push -u origin HEAD`, "plain"],
    // Wrappers, shells, substitutions and chains with light commands.
    ["env and assignments in front", () => 'GIT_SSH_COMMAND="ssh -i ${HOME}/.ssh/id_ed25519 -o IdentitiesOnly=yes" git push origin HEAD', "hooked"],
    ["env", () => "env CI=1 git push", "hooked"],
    ["timeout", () => "timeout 60 git push origin HEAD", "hooked"],
    ["nohup", () => "nohup git push origin HEAD", "hooked"],
    ["time", () => "time git push", "hooked"],
    ["sh -c", () => "sh -c 'git push origin HEAD'", "hooked"],
    ["bash -c", () => `bash -c "git -C '${hooked()}' push --force-with-lease"`, "plain"],
    ["bash -lc with a cd", () => "bash -lc 'cd sub && git push'", "hooked"],
    ["timeout bash -c", () => "timeout 600 bash -c 'git push origin HEAD'", "hooked"],
    ["a shell heredoc", () => "bash <<'EOF'\ngit push origin HEAD\nEOF", "hooked"],
    ["a command substitution", () => "echo $(git push origin HEAD)", "hooked"],
    ["an assignment from a command substitution", () => "out=$(git push 2>&1); echo \"$out\"", "hooked"],
    ["backticks", () => "x=`git push origin HEAD`", "hooked"],
    ["cd first", () => "cd sub && git push", "hooked"],
    ["cd with -C and --delete", () => `cd /tmp && git -C '${hooked()}' push origin --delete feature`, "plain"],
    ["after git add and commit", () => "git add . && git commit -m msg && git push", "hooked"],
    ["after a commit whose message is a heredoc", () => `git commit -m "$(cat <<'EOF'\nTighten the scan\n\nIt's "quoted" here\nEOF\n)" && git push -u origin HEAD`, "hooked"],
    ["between light commands", () => "git status; git push origin HEAD; git log --oneline", "hooked"],
    ["a pipe", () => "git push origin HEAD 2>&1 | tail -3", "hooked"],
    ["an if", () => "if git push origin HEAD; then echo ok; fi", "hooked"],
    ["a background list", () => "git push origin HEAD & wait", "hooked"],
    ["git rebase -x running a push", () => "git rebase -x 'git push origin HEAD' main", "hooked"],
  ];

  it.each(PUSH_FORMS)("classifies %s as not heavy", (_name, command) => {
    expect(isHeavyCommand(command())).toBe(false);
  });

  it.each(PUSH_FORMS)("takes no lease, writes no ticket, waits not and shells out to nothing for %s", async (_name, command, cwd) => {
    const start = fake.ms;
    const shelledOut = vi.mocked(execFileSync);
    shelledOut.mockClear();
    const out = await runPreToolUse(command(), repos[cwd]);
    expect(out).toBe("");
    expect(entries("holders")).toEqual(["hook-other.json"]);
    expect(entries("waiting")).toEqual([]);
    expect(fake.sleeps).toEqual([]);
    expect(fake.ms).toBe(start);
    expect(shelledOut).not.toHaveBeenCalled();
  });

  // A push never makes a chain heavy, and never makes a heavy segment light: the other segment decides.
  const WITH_HEAVY_SEGMENT: [string, string][] = [
    ["a build before it", "swift build && git push origin HEAD"],
    ["a test after it", "git push origin HEAD && npm test"],
    ["a cd and a build around it", "cd app && git push && npm run build"],
    ["a build inside bash -c", "bash -c 'make && git push'"],
    ["a build in a command substitution", "git push origin $(npm test)"],
  ];

  it.each(WITH_HEAVY_SEGMENT)("still classifies a chain with %s as heavy, because of the other segment", (_name, command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it("still leases a chain whose other segment is heavy", async () => {
    const out = await runPreToolUse("swift build && git push origin HEAD", repos.hooked);
    expect(out).toContain("lease: no slot after 450s");
  });

  it.each<[string, string, boolean]>([
    ["git bisect run", "git bisect run ./check.sh", true],
    ["git rebase -x with a heavy command", "git rebase -x 'npm test' main", true],
    ["git rebase --exec with a heavy command", "git rebase --exec 'make' main", true],
    ["git bisect start", "git bisect start", false],
    ["git rebase without -x", "git rebase main", false],
  ])("keeps %s as it was", (_name, command, expected) => {
    expect(isHeavyCommand(command)).toBe(expected);
  });

  // The shell entry script's grep runs before node: a push needs no word of its own there.
  it.each([
    "git push origin HEAD", "git push --force-with-lease origin HEAD", "git -C /path/to/repo push -u origin HEAD", "git push origin --delete feature",
  ])("the pre-filter does not pass %j on to node", (command) => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
    expect(spawnGrep(preFilterWords(), input)).toBe(false);
  });
});

