import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { refOf } from "../src/ref.js";
import { deriveWorktreeHooks } from "../src/worktree-hooks.js";
import { isSlotPath, WorktreeSlots } from "../src/worktree-slots.js";
import type { Issue } from "../src/types.js";

// Issue #332: a repo whose default branch has scripts/worktree-slot.sh gets its worktree from the script.

const REPOS = "/repos/WXYC";
const REPO_DIR = `${REPOS}/App`;
const SLOT_PATH = "/slots/slot-2/App";
const FRESH_PATH = `${REPO_DIR}-worktrees/my-slug/App`;
const BRANCH = "orchestrator/my-slug";

function makeIssue(slug = "my-slug", number = 1): Issue {
  const base = { number, slug, dependsOn: [], description: "d", repo: "owner/App" };
  return { ...base, wave: 1, ref: refOf(base), deps: [] };
}

/** `git worktree list --porcelain` for the primary checkout plus one more worktree on `branch`. */
function porcelain(extra?: { path: string; branch: string }): string {
  const entries = [`worktree ${REPO_DIR}\nHEAD abc\nbranch refs/heads/main\n`];
  if (extra) entries.push(`worktree ${extra.path}\nHEAD def\nbranch refs/heads/${extra.branch}\n`);
  return entries.join("\n");
}

interface Rig {
  git: { args: string[]; cwd: string }[];
  scripts: { script: string; args: string[]; cwd: string }[];
  warnings: string[];
  hooks: ReturnType<typeof deriveWorktreeHooks>;
}

function makeRig(
  opts: {
    script?: string;
    base?: string;
    list?: string;
    pid?: () => number;
    slots?: false;
    runScript?: (script: string, args: string[], cwd: string) => Promise<string>;
    present?: string[];
    /** What a worktree at a path has checked out. */
    head?: string;
  } = {},
): Rig {
  const git: Rig["git"] = [];
  const scripts: Rig["scripts"] = [];
  const warnings: string[] = [];
  const existing = new Set([REPO_DIR, ...(opts.present ?? [])]);
  const runGit = (args: string[], cwd: string): string => {
    git.push({ args, cwd });
    if (args.at(-1) === "HEAD") return `${opts.head ?? BRANCH}\n`;
    if (args.includes("rev-parse")) return `origin/${opts.base ?? "main"}\n`;
    if (args[0] === "worktree" && args[1] === "list") return opts.list ?? porcelain();
    return "";
  };
  const hooks = deriveWorktreeHooks({
    reposDir: REPOS,
    runGit,
    existsSync: (p) => existing.has(p),
    mkdirSync: (p) => void existing.add(p),
    slots:
      opts.slots === false
        ? false
        : {
            ...(opts.pid ? { pid: opts.pid } : {}),
            readScript: () => opts.script,
            runScript: async (script, args, cwd) => {
              scripts.push({ script, args, cwd });
              return opts.runScript ? opts.runScript(script, args, cwd) : `${SLOT_PATH}\n`;
            },
            warn: (m) => void warnings.push(m),
          },
  });
  return { git, scripts, warnings, hooks };
}

const addCalls = (rig: Rig) => rig.git.filter((c) => c.args[0] === "worktree" && c.args[1] === "add");
const failure = (stderr: string) => Object.assign(new Error(`Command failed\n${stderr}`), { stderr, code: 1 });

describe("acquire is used for a repo with the script", () => {
  it.each([
    { base: "main", expected: "origin/main" },
    { base: "master", expected: "origin/master" },
  ])("setUpWorktree passes the base ref, the slug as label, the engine's branch and the pid slots.pid names ($base)", async ({ base, expected }) => {
    const rig = makeRig({ script: "#!/bin/bash\nSCRIPT", base, pid: () => 4242 });

    await rig.hooks.setUpWorktree(makeIssue());

    expect(rig.scripts).toEqual([
      {
        script: "#!/bin/bash\nSCRIPT",
        args: ["acquire", "--base", expected, "--label", "my-slug", "--pid", "4242", BRANCH],
        cwd: REPO_DIR,
      },
    ]);
    expect(addCalls(rig)).toEqual([]);
    expect(rig.warnings).toEqual([]);
  });

  it("uses the printed path as the worktree path, nested one level below its slot folder", async () => {
    const rig = makeRig({ script: "S", runScript: async () => `${SLOT_PATH}\n` });
    const issue = makeIssue();

    await rig.hooks.setUpWorktree(issue);

    expect(rig.hooks.getWorktreePath(issue)).toBe(SLOT_PATH);
  });

  it("passes no --pid by default: the engine exits at the end of a wave while the PR's worktree is still under review", async () => {
    const rig = makeRig({ script: "S" });

    await rig.hooks.setUpWorktree(makeIssue());

    expect(rig.scripts[0].args).toEqual(["acquire", "--base", "origin/main", "--label", "my-slug", BRANCH]);
    expect(rig.scripts[0].args).not.toContain("--pid");
  });

  it("passes the pid slots.pid names, evaluated per acquire", async () => {
    let next = 100;
    const rig = makeRig({ script: "S", pid: () => next++ });

    await rig.hooks.setUpWorktree(makeIssue("a", 1));
    await rig.hooks.setUpWorktree(makeIssue("b", 2));

    expect(rig.scripts.map((s) => s.args[s.args.indexOf("--pid") + 1])).toEqual(["100", "101"]);
  });

  it("honors a branch override from getBranchName", async () => {
    const scripts: string[][] = [];
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: (args) => (args.includes("rev-parse") ? "origin/main\n" : porcelain()),
      existsSync: (p) => p === REPO_DIR,
      mkdirSync: () => {},
      getBranchName: (i) => `feature/${i.slug}`,
      slots: { readScript: () => "S", runScript: async (_s, a) => (scripts.push(a), `${SLOT_PATH}\n`) },
    });

    await hooks.setUpWorktree(makeIssue("x"));

    expect(scripts[0].at(-1)).toBe("feature/x");
  });

  it("reuses a worktree that already has the branch checked out, without a second acquire", async () => {
    const rig = makeRig({ script: "S", list: porcelain({ path: SLOT_PATH, branch: BRANCH }) });
    const issue = makeIssue();

    await rig.hooks.setUpWorktree(issue);

    expect(rig.scripts).toEqual([]);
    expect(addCalls(rig)).toEqual([]);
    expect(rig.hooks.getWorktreePath(issue)).toBe(SLOT_PATH);
  });

  it("finds the slot again in a new process that never acquired it", () => {
    const rig = makeRig({ script: "S", list: porcelain({ path: SLOT_PATH, branch: BRANCH }) });

    expect(rig.hooks.getWorktreePath(makeIssue())).toBe(SLOT_PATH);
  });
});

describe("every slot held: fall back to a fresh worktree", () => {
  it.each([
    { name: "every slot is held", stderr: "worktree-slot: every slot is held or unusable:\nslot-1: held by x" },
    { name: "the branch already exists", stderr: "worktree-slot: branch 'orchestrator/my-slug' already exists; pick a new branch name" },
  ])("creates today's worktree and logs one line saying why ($name)", async ({ stderr }) => {
    const rig = makeRig({
      script: "S",
      runScript: async () => {
        throw failure(stderr);
      },
    });
    const issue = makeIssue();

    await rig.hooks.setUpWorktree(issue);

    expect(addCalls(rig).map((c) => c.args)).toEqual([["worktree", "add", FRESH_PATH, "-b", BRANCH, "origin/main"]]);
    expect(rig.warnings).toHaveLength(1);
    expect(rig.warnings[0]).toContain("fresh worktree");
    expect(rig.warnings[0]).toContain(FRESH_PATH);
    expect(rig.warnings[0]).toContain(stderr.split("\n")[0]);
    expect(rig.hooks.getWorktreePath(issue)).toBe(FRESH_PATH);
  });

  it("removes the fallback worktree the way it always did, never through release", async () => {
    const rig = makeRig({
      script: "S",
      runScript: async (_s, args) => {
        if (args[0] === "acquire") throw failure("every slot is held");
        return "";
      },
      list: porcelain({ path: FRESH_PATH, branch: BRANCH }),
      present: [FRESH_PATH],
    });

    await rig.hooks.removeWorktree(makeIssue());

    expect(rig.scripts).toEqual([]);
    expect(rig.git.at(-1)).toEqual({ args: ["worktree", "remove", FRESH_PATH, "--force"], cwd: REPO_DIR });
  });
});

describe("what the hooks remember is forgotten with the worktree", () => {
  /** A rig whose `worktree list` is read from `state.list` at each call. */
  function liveRig(state: { list: string }, present: string[]) {
    const git: { args: string[]; cwd: string }[] = [];
    const existing = new Set([REPO_DIR, ...present]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: (args, cwd) => {
        git.push({ args, cwd });
        if (args.at(-1) === "HEAD") return `${BRANCH}\n`;
        if (args.includes("rev-parse")) return "origin/main\n";
        return args[0] === "worktree" && args[1] === "list" ? state.list : "";
      },
      existsSync: (p) => existing.has(p),
      mkdirSync: () => {},
      slots: { readScript: () => "S", runScript: async () => "", warn: () => {} },
    });
    return { git, hooks };
  }

  it("looks the branch up again after a slot is released", async () => {
    const state = { list: porcelain({ path: SLOT_PATH, branch: BRANCH }) };
    const rig = liveRig(state, [SLOT_PATH]);
    const issue = makeIssue();
    expect(rig.hooks.getWorktreePath(issue)).toBe(SLOT_PATH);

    await rig.hooks.removeWorktree(issue);
    state.list = porcelain();

    expect(rig.hooks.getWorktreePath(issue)).toBe(FRESH_PATH);
  });
});

describe("what counts as an existing worktree", () => {
  it("does not take the primary checkout's branch for the issue's worktree", async () => {
    const rig = makeRig({ script: "S", list: `worktree ${REPO_DIR}\nHEAD abc\nbranch refs/heads/${BRANCH}\n` });
    const issue = makeIssue();

    expect(rig.hooks.getWorktreePath(issue)).toBe(FRESH_PATH);
    await rig.hooks.setUpWorktree(issue);

    expect(rig.scripts).toHaveLength(1);
  });

  it("reuses a fresh worktree already in place without asking for a slot", async () => {
    const rig = makeRig({ script: "S", present: [FRESH_PATH] });

    await rig.hooks.setUpWorktree(makeIssue());

    expect(rig.scripts).toEqual([]);
    expect(addCalls(rig)).toEqual([]);
  });

  it.each(["", "not a path", "relative/slot-1/App"])("falls back when the script prints %j, which is no slot path", async (printed) => {
    const rig = makeRig({ script: "S", runScript: async () => `${printed}\n` });
    const issue = makeIssue();

    await rig.hooks.setUpWorktree(issue);

    expect(rig.warnings).toHaveLength(1);
    expect(addCalls(rig)).toHaveLength(1);
    expect(rig.hooks.getWorktreePath(issue)).toBe(FRESH_PATH);
  });
});

describe("removal releases a slot", () => {
  it("runs release on the slot path, without --force, and never git worktree remove", async () => {
    const rig = makeRig({ script: "S", present: [SLOT_PATH] });
    const issue = makeIssue();
    await rig.hooks.setUpWorktree(issue);
    rig.scripts.length = 0;

    await rig.hooks.removeWorktree(issue);

    expect(rig.scripts).toEqual([{ script: "S", args: ["release", SLOT_PATH], cwd: REPO_DIR }]);
    expect(rig.git.some((c) => c.args[0] === "worktree" && c.args[1] === "remove")).toBe(false);
  });

  it("releases a slot a previous process acquired, found by its branch", async () => {
    const rig = makeRig({ script: "S", list: porcelain({ path: SLOT_PATH, branch: BRANCH }), present: [SLOT_PATH] });

    await rig.hooks.removeWorktree(makeIssue());

    expect(rig.scripts.map((s) => s.args)).toEqual([["release", SLOT_PATH]]);
  });

  it("logs a refused release and does not throw", async () => {
    const rig = makeRig({
      script: "S",
      list: porcelain({ path: SLOT_PATH, branch: BRANCH }),
      present: [SLOT_PATH],
      runScript: async () => {
        throw failure("worktree-slot: slot-2: uncommitted changes");
      },
    });

    await expect(rig.hooks.removeWorktree(makeIssue())).resolves.toBeUndefined();
    expect(rig.warnings).toHaveLength(1);
    expect(rig.warnings[0]).toContain("uncommitted changes");
    expect(rig.warnings[0]).toContain(SLOT_PATH);
  });
});

describe("removal touches only what the engine could have made (issue #332)", () => {
  it.each(["/elsewhere/wt", "/Users/me/fix-agent/App", `${REPO_DIR}-worktrees/other-slug`])(
    "leaves a worktree at %s, which has the branch checked out, neither removed nor released, and says so once",
    async (foreign) => {
      const rig = makeRig({ script: "S", list: porcelain({ path: foreign, branch: BRANCH }), present: [foreign] });
      const issue = makeIssue();

      expect(rig.hooks.getWorktreePath(issue)).toBe(foreign);
      await rig.hooks.removeWorktree(issue);

      expect(rig.git.some((c) => c.args[0] === "worktree" && c.args[1] === "remove")).toBe(false);
      expect(rig.scripts).toEqual([]);
      expect(rig.warnings).toHaveLength(1);
      expect(rig.warnings[0]).toContain(foreign);
    },
  );
});

describe("the engine's own path, holding a worktree on another branch", () => {
  const FLAT = `${REPO_DIR}-worktrees/my-slug`;

  it.each([
    { layout: "nested", wtPath: FRESH_PATH, present: [FRESH_PATH] },
    { layout: "old flat", wtPath: FLAT, present: [FLAT, `${FLAT}/.git`] },
  ])("is neither removed nor released, and says so once ($layout)", async ({ wtPath, present }) => {
    const rig = makeRig({ script: "S", present, head: "feature/by-hand" });

    await rig.hooks.removeWorktree(makeIssue());

    expect(rig.git.some((c) => c.args[0] === "worktree" && c.args[1] === "remove")).toBe(false);
    expect(rig.scripts).toEqual([]);
    expect(rig.warnings).toHaveLength(1);
    expect(rig.warnings[0]).toContain(wtPath);
    expect(rig.warnings[0]).toContain("feature/by-hand");
  });

  it("is not set up over, and takes no slot", async () => {
    const rig = makeRig({ script: "S", present: [FRESH_PATH], head: "feature/by-hand" });

    await expect(rig.hooks.setUpWorktree(makeIssue())).rejects.toThrow(/feature\/by-hand/);
    expect(rig.scripts).toEqual([]);
  });

  it("does not stop set-up when a slot already has the issue's branch", async () => {
    const list = porcelain({ path: SLOT_PATH, branch: BRANCH });
    const rig = makeRig({ script: "S", list, present: [FRESH_PATH], head: "feature/by-hand" });

    await expect(rig.hooks.setUpWorktree(makeIssue())).resolves.toBeUndefined();
    expect(rig.scripts).toEqual([]);
  });
});

describe("a repo without the script behaves exactly as before", () => {
  it.each([
    { name: "no script on the default branch", slots: undefined as false | undefined, script: undefined },
    { name: "slots: false, even with the script", slots: false as const, script: "S" },
  ])("makes the same git calls and never runs a script ($name)", async ({ slots, script }) => {
    const rig = makeRig({ script, slots });
    const issue = makeIssue();

    expect(rig.hooks.getWorktreePath(issue)).toBe(FRESH_PATH);
    await rig.hooks.setUpWorktree(issue);

    expect(rig.git).toEqual([
      { args: ["rev-parse", "--abbrev-ref", "origin/HEAD"], cwd: REPO_DIR },
      { args: ["worktree", "prune"], cwd: REPO_DIR },
      { args: ["worktree", "add", FRESH_PATH, "-b", BRANCH, "origin/main"], cwd: REPO_DIR },
    ]);

    const removal = makeRig({ script, slots, present: [FRESH_PATH] });
    await removal.hooks.removeWorktree(issue);

    expect(removal.git).toEqual([
      { args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: FRESH_PATH },
      { args: ["worktree", "remove", FRESH_PATH, "--force"], cwd: REPO_DIR },
    ]);
    expect([...rig.scripts, ...removal.scripts]).toEqual([]);
    expect([...rig.warnings, ...removal.warnings]).toEqual([]);
  });
});

describe("isSlotPath", () => {
  it.each([
    { p: "/Users/me/Developer/App-worktrees/slot-1/App", slot: true },
    { p: "/slots/slot-12/App", slot: true },
    { p: "/repos/App-worktrees/my-slug", slot: false },
    { p: "/repos/App-worktrees/slot-1", slot: false },
    { p: "/repos/App-worktrees/slot-x/App", slot: false },
    { p: "/slots/slot-1/App/nested", slot: false },
  ])("$p is a slot: $slot", ({ p, slot }) => {
    expect(isSlotPath(p)).toBe(slot);
  });
});

// The default runners, against a real repository and a stub script standing in for a repo's.
describe("default runners against a fixture repository", { timeout: 60_000 }, () => {
  const STUB = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >> "$PM_SLOT_ROOT/calls.log"
case $1 in
  acquire)
    p=$PM_SLOT_ROOT/slot-1/App
    [ -d "$p" ] || { echo "worktree-slot: every slot is held or unusable:" >&2; exit 1; }
    git -C "$p" checkout -q -b "\${@: -1}" origin/main
    echo "$p"
    ;;
  release) git -C "$2" checkout -q --detach origin/main ;;
esac
`;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] });

  function fixture(withScript: boolean) {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "worktree-slots-")));
    const origin = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    const reposDir = path.join(root, "repos");
    const slotRoot = path.join(root, "slots");
    git(root, "init", "-q", "--bare", "-b", "main", origin);
    git(root, "init", "-q", "-b", "main", seed);
    for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"]]) git(seed, "config", k, v);
    writeFileSync(path.join(seed, "README"), "x\n");
    git(seed, "add", "README");
    git(seed, "commit", "-q", "-m", "first");
    if (withScript) {
      mkdirSync(path.join(seed, "scripts"));
      writeFileSync(path.join(seed, "scripts/worktree-slot.sh"), STUB);
      chmodSync(path.join(seed, "scripts/worktree-slot.sh"), 0o755);
      git(seed, "add", "scripts");
      git(seed, "commit", "-q", "-m", "script");
    }
    git(seed, "push", "-q", origin, "main");
    mkdirSync(reposDir);
    const repoDir = path.join(reposDir, "App");
    git(root, "clone", "-q", origin, repoDir);
    git(repoDir, "remote", "set-head", "origin", "-a");
    // A checkout that has not pulled the script: only origin/HEAD has it.
    if (withScript) git(repoDir, "reset", "-q", "--hard", "HEAD~1");
    // Slot 1 is a warm worktree.
    mkdirSync(path.join(slotRoot, "slot-1"), { recursive: true });
    git(repoDir, "worktree", "add", "-q", "--detach", path.join(slotRoot, "slot-1/App"), "origin/main");
    return { root, reposDir, repoDir, slotRoot, slotPath: path.join(slotRoot, "slot-1/App") };
  }

  const calls = (f: { slotRoot: string }) => readFileSync(path.join(f.slotRoot, "calls.log"), "utf-8").trim().split("\n");

  it("reads the script from origin/HEAD, runs it in the checkout with no pid, and releases on removal", async () => {
    const f = fixture(true);
    try {
      expect(existsSync(path.join(f.repoDir, "scripts/worktree-slot.sh"))).toBe(false);
      const hooks = deriveWorktreeHooks({ reposDir: f.reposDir, slots: { env: { ...process.env, PM_SLOT_ROOT: f.slotRoot } } });
      const issue = makeIssue("fixture-slug");

      await hooks.setUpWorktree(issue);

      expect(hooks.getWorktreePath(issue)).toBe(f.slotPath);
      expect(git(f.slotPath, "branch", "--show-current").trim()).toBe("orchestrator/fixture-slug");
      expect(calls(f)).toEqual([
        "acquire --base origin/main --label fixture-slug orchestrator/fixture-slug",
      ]);

      await hooks.removeWorktree(issue);

      expect(calls(f).at(-1)).toBe(`release ${f.slotPath}`);
      expect(existsSync(f.slotPath)).toBe(true);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("falls back to a fresh worktree when the script finds every slot held", async () => {
    const f = fixture(true);
    try {
      rmSync(f.slotPath, { recursive: true, force: true });
      git(f.repoDir, "worktree", "prune");
      mkdirSync(path.join(f.slotRoot, "slot-1"), { recursive: true });
      const warnings: string[] = [];
      const hooks = deriveWorktreeHooks({
        reposDir: f.reposDir,
        slots: { env: { ...process.env, PM_SLOT_ROOT: f.slotRoot }, warn: (m) => void warnings.push(m) },
      });
      const issue = makeIssue("fixture-slug");

      await hooks.setUpWorktree(issue);

      const fresh = path.join(`${f.repoDir}-worktrees`, "fixture-slug", "App");
      expect(hooks.getWorktreePath(issue)).toBe(fresh);
      expect(existsSync(fresh)).toBe(true);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("every slot is held");
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("creates the usual worktree for a repo that has the script when slots are off", async () => {
    const f = fixture(true);
    const priorRoot = process.env.PM_SLOT_ROOT;
    process.env.PM_SLOT_ROOT = f.slotRoot; // slots: false has no env option, so a script that ran would find its slot
    try {
      const hooks = deriveWorktreeHooks({ reposDir: f.reposDir, slots: false });
      const issue = makeIssue("fixture-slug");
      const fresh = path.join(`${f.repoDir}-worktrees`, "fixture-slug", "App");

      await hooks.setUpWorktree(issue);

      expect(hooks.getWorktreePath(issue)).toBe(fresh);
      expect(existsSync(path.join(f.slotRoot, "calls.log"))).toBe(false);
      await hooks.removeWorktree(issue);
      expect(existsSync(fresh)).toBe(false);
    } finally {
      if (priorRoot === undefined) delete process.env.PM_SLOT_ROOT;
      else process.env.PM_SLOT_ROOT = priorRoot;
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it.each(["--merge", "--apply"])("reuses and removes a worktree whose rebase (%s) stopped on a conflict", async (backend) => {
    const f = fixture(false);
    try {
      for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"]]) git(f.repoDir, "config", k, v);
      const warnings: string[] = [];
      const hooks = deriveWorktreeHooks({ reposDir: f.reposDir, slots: { warn: (m) => void warnings.push(m) } });
      const issue = makeIssue("fixture-slug");
      await hooks.setUpWorktree(issue);
      const wt = hooks.getWorktreePath(issue);
      const commit = (cwd: string, text: string) => {
        writeFileSync(path.join(cwd, "README"), text);
        git(cwd, "commit", "-q", "-am", text.trim());
      };
      commit(wt, "theirs\n");
      commit(f.repoDir, "ours\n");
      expect(() => git(wt, "rebase", backend, "main")).toThrow();
      expect(git(wt, "rev-parse", "--abbrev-ref", "HEAD").trim()).toBe("HEAD");

      await hooks.setUpWorktree(issue);
      expect(existsSync(wt)).toBe(true);

      await hooks.removeWorktree(issue);
      expect(existsSync(wt)).toBe(false);
      expect(warnings).toEqual([]);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it("creates the usual worktree for a repo with no script, and removes it the usual way", async () => {
    const f = fixture(false);
    try {
      const warnings: string[] = [];
      const hooks = deriveWorktreeHooks({ reposDir: f.reposDir, slots: { warn: (m) => void warnings.push(m) } });
      const issue = makeIssue("fixture-slug");
      const fresh = path.join(`${f.repoDir}-worktrees`, "fixture-slug", "App");

      await hooks.setUpWorktree(issue);
      expect(hooks.getWorktreePath(issue)).toBe(fresh);
      expect(git(fresh, "branch", "--show-current").trim()).toBe("orchestrator/fixture-slug");

      await hooks.removeWorktree(issue);
      expect(existsSync(fresh)).toBe(false);
      expect(warnings).toEqual([]);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe("WorktreeSlots", () => {
  it("has no script for a repo that cannot be read", () => {
    const slots = new WorktreeSlots({ readScript: () => undefined }, () => "");
    expect(slots.hasScript(REPO_DIR)).toBe(false);
  });

  it("reads each repo's script once", () => {
    let reads = 0;
    const slots = new WorktreeSlots({ readScript: () => (reads++, "S") }, () => "");
    slots.hasScript(REPO_DIR);
    slots.hasScript(REPO_DIR);
    expect(reads).toBe(1);
  });
});
