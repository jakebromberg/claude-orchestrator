import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { refOf } from "../src/ref.js";
import { deriveWorktreeHooks } from "../src/worktree-hooks.js";
import type { Issue } from "../src/types.js";

function makeIssue(repo: string | undefined, slug = "my-slug", number = 1): Issue {
  const base = { number, slug, dependsOn: [], description: "d", repo };
  return { ...base, wave: 1, ref: refOf(base), deps: [] };
}

interface GitCall {
  args: string[];
  cwd: string;
}

/**
 * Fake git runner. Responds to `rev-parse --abbrev-ref origin/HEAD` with the
 * configured base, and lets each `worktree add` / `worktree remove` be
 * programmed to succeed or throw.
 */
function makeGit(opts: {
  base?: string;
  addBehavior?: ("ok" | "throw")[];
  removeBehavior?: "ok" | "throw";
  /** What the worktree at the path has checked out; an Error for a lookup that fails. */
  head?: string | Error;
} = {}) {
  const calls: GitCall[] = [];
  let addIdx = 0;
  const runGit = (args: string[], cwd: string): string => {
    calls.push({ args, cwd });
    if (args.at(-1) === "HEAD") {
      if (opts.head instanceof Error) throw opts.head;
      return `${opts.head ?? "orchestrator/s"}\n`;
    }
    if (args.includes("rev-parse")) {
      return `origin/${opts.base ?? "main"}\n`;
    }
    if (args[0] === "worktree" && args[1] === "add") {
      const behavior = opts.addBehavior?.[addIdx++] ?? "ok";
      if (behavior === "throw") throw new Error("git worktree add failed");
      return "";
    }
    if (args[0] === "worktree" && args[1] === "remove") {
      if (opts.removeBehavior === "throw") throw new Error("git worktree remove failed");
      return "";
    }
    return "";
  };
  return { runGit, calls };
}

const REPOS = "/repos/WXYC";

/** Default I/O: repo dir present, worktree absent, nothing created yet. */
function makeIo(present: string[] = []) {
  const created: string[] = [];
  const existing = new Set(present);
  return {
    created,
    existsSync: (p: string) => existing.has(p),
    mkdirSync: (p: string) => {
      created.push(p);
      existing.add(p);
    },
    markExists: (p: string) => existing.add(p),
  };
}

describe("deriveWorktreeHooks — path derivation", () => {
  it("getWorktreePath strips the owner and uses the sibling <repo>-worktrees layout", () => {
    const hooks = deriveWorktreeHooks({ reposDir: REPOS });
    const issue = makeIssue("WXYC/library-metadata-lookup", "add-cache");
    expect(hooks.getWorktreePath(issue)).toBe(
      "/repos/WXYC/library-metadata-lookup-worktrees/add-cache/library-metadata-lookup",
    );
  });

  it("getBranchName defaults to orchestrator/<slug>", () => {
    const hooks = deriveWorktreeHooks({ reposDir: REPOS });
    expect(hooks.getBranchName(makeIssue("WXYC/lml", "fix-thing"))).toBe(
      "orchestrator/fix-thing",
    );
  });

  it("getBranchName honors an override", () => {
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      getBranchName: (i) => `feature/${i.slug}`,
    });
    expect(hooks.getBranchName(makeIssue("WXYC/lml", "fix-thing"))).toBe(
      "feature/fix-thing",
    );
  });

  it("reposDir defaults to ~/Developer/WXYC", () => {
    const hooks = deriveWorktreeHooks();
    const issue = makeIssue("WXYC/wxyc-canary", "probe");
    const expected = path.join(
      process.env.HOME!,
      "Developer/WXYC/wxyc-canary-worktrees/probe/wxyc-canary",
    );
    expect(hooks.getWorktreePath(issue)).toBe(expected);
  });

  it("worktreeRoot override is respected", () => {
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      worktreeRoot: (repoDir) => `${repoDir}.worktrees`,
    });
    expect(hooks.getWorktreePath(makeIssue("WXYC/lml", "s"))).toBe(
      "/repos/WXYC/lml.worktrees/s/lml",
    );
  });

  it("issues in different repos resolve to isolated worktree roots", () => {
    const hooks = deriveWorktreeHooks({ reposDir: REPOS });
    const a = hooks.getWorktreePath(makeIssue("WXYC/Backend-Service", "epic", 1));
    const b = hooks.getWorktreePath(makeIssue("WXYC/library-metadata-lookup", "epic", 2));
    expect(a).toBe("/repos/WXYC/Backend-Service-worktrees/epic/Backend-Service");
    expect(b).toBe("/repos/WXYC/library-metadata-lookup-worktrees/epic/library-metadata-lookup");
  });

  it("default repoOf throws when the issue has no repo", () => {
    const hooks = deriveWorktreeHooks({ reposDir: REPOS });
    expect(() => hooks.getWorktreePath(makeIssue(undefined, "s"))).toThrow(/repo/i);
  });

  it("repoOf override is respected", () => {
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      repoOf: () => "custom-dir",
    });
    expect(hooks.getWorktreePath(makeIssue("WXYC/whatever", "s"))).toBe(
      "/repos/WXYC/custom-dir-worktrees/s/custom-dir",
    );
  });
});

describe("deriveWorktreeHooks — setUpWorktree", () => {
  it("creates the worktree's parent folders, then adds a branch off the derived base", async () => {
    const git = makeGit({ base: "main" });
    const io = makeIo([`${REPOS}/library-metadata-lookup`]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });
    const issue = makeIssue("WXYC/library-metadata-lookup", "add-cache");

    await hooks.setUpWorktree(issue);

    const repoDir = `${REPOS}/library-metadata-lookup`;
    const parent = `${repoDir}-worktrees/add-cache`;
    const wtPath = `${parent}/library-metadata-lookup`;
    expect(io.created).toEqual([parent]);
    const add = git.calls.find((c) => c.args[0] === "worktree" && c.args[1] === "add");
    expect(add).toEqual({
      args: ["worktree", "add", wtPath, "-b", "orchestrator/add-cache", "origin/main"],
      cwd: repoDir,
    });
  });

  it("derives the base branch per-repo from origin/HEAD (iOS master, not main)", async () => {
    const git = makeGit({ base: "master" });
    const repoDir = `${REPOS}/wxyc-ios-64`;
    const io = makeIo([repoDir]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.setUpWorktree(makeIssue("WXYC/wxyc-ios-64", "on-tour-tab"));

    const add = git.calls.find((c) => c.args[1] === "add")!;
    expect(add.args).toEqual([
      "worktree",
      "add",
      `${repoDir}-worktrees/on-tour-tab/wxyc-ios-64`,
      "-b",
      "orchestrator/on-tour-tab",
      "origin/master",
    ]);
    // The rev-parse ran against the iOS checkout, not a hardcoded assumption.
    const revParse = git.calls.find((c) => c.args.includes("rev-parse"))!;
    expect(revParse.cwd).toBe(repoDir);
  });

  it("never hardcodes main: an explicit baseBranchOf override wins", async () => {
    const git = makeGit(); // rev-parse would say main, but override should preempt it
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      baseBranchOf: () => "develop",
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.setUpWorktree(makeIssue("WXYC/lml", "s"));

    const add = git.calls.find((c) => c.args[1] === "add")!;
    expect(add.args[add.args.length - 1]).toBe("develop");
    // No rev-parse when baseBranchOf is supplied.
    expect(git.calls.some((c) => c.args.includes("rev-parse"))).toBe(false);
  });

  it("falls back to checking out an existing branch when create fails", async () => {
    const git = makeGit({ base: "main", addBehavior: ["throw", "ok"] });
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.setUpWorktree(makeIssue("WXYC/lml", "s"));

    const adds = git.calls.filter((c) => c.args[1] === "add");
    expect(adds).toHaveLength(2);
    // Second attempt omits -b and reuses the existing branch.
    expect(adds[1].args).toEqual([
      "worktree",
      "add",
      `${repoDir}-worktrees/s/lml`,
      "orchestrator/s",
    ]);
  });

  it("reuses an already-present worktree on the issue's branch without adding or pruning", async () => {
    const git = makeGit({ base: "main", addBehavior: ["throw", "throw"] });
    const repoDir = `${REPOS}/lml`;
    const wtPath = `${repoDir}-worktrees/s/lml`;
    const io = makeIo([repoDir, wtPath]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.setUpWorktree(makeIssue("WXYC/lml", "s"))).resolves.toBeUndefined();
    // Existing worktree short-circuits before any add/prune.
    expect(git.calls.some((c) => c.args[1] === "add")).toBe(false);
  });

  it("throws when both adds fail and no worktree exists", async () => {
    const git = makeGit({ base: "main", addBehavior: ["throw", "throw"] });
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]); // worktree path absent
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.setUpWorktree(makeIssue("WXYC/lml", "s"))).rejects.toThrow(
      /worktree/i,
    );
  });

  it("throws a clear error when the repo checkout is missing", async () => {
    const git = makeGit({ base: "main" });
    const io = makeIo([]); // repoDir absent
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.setUpWorktree(makeIssue("WXYC/lml", "s"))).rejects.toThrow(
      /repo.*not found|not found.*repo/i,
    );
    // Never attempted an add against a missing checkout.
    expect(git.calls.some((c) => c.args[1] === "add")).toBe(false);
  });
});

describe("deriveWorktreeHooks — removeWorktree", () => {
  it("removes an existing worktree with --force", async () => {
    const git = makeGit();
    const repoDir = `${REPOS}/lml`;
    const wtPath = `${repoDir}-worktrees/s/lml`;
    const io = makeIo([repoDir, wtPath]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.removeWorktree(makeIssue("WXYC/lml", "s"));

    expect(git.calls).toEqual([
      { args: ["rev-parse", "--abbrev-ref", "HEAD"], cwd: wtPath },
      { args: ["worktree", "remove", wtPath, "--force"], cwd: repoDir },
    ]);
  });

  it("is a no-op when the worktree is absent", async () => {
    const git = makeGit();
    const io = makeIo([`${REPOS}/lml`]); // worktree path absent
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.removeWorktree(makeIssue("WXYC/lml", "s"));
    expect(git.calls).toEqual([]);
  });

  it("swallows git errors (best effort)", async () => {
    const git = makeGit({ removeBehavior: "throw" });
    const repoDir = `${REPOS}/lml`;
    const wtPath = `${repoDir}-worktrees/s/lml`;
    const io = makeIo([repoDir, wtPath]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.removeWorktree(makeIssue("WXYC/lml", "s"))).resolves.toBeUndefined();
  });
});

describe("deriveWorktreeHooks — default baseBranchOf", () => {
  it("forks from the origin/ remote-tracking ref, not the local branch", async () => {
    const git = makeGit({ base: "trunk" });
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.setUpWorktree(makeIssue("WXYC/lml", "s"));

    const add = git.calls.find((c) => c.args[1] === "add")!;
    expect(add.args[add.args.length - 1]).toBe("origin/trunk");
  });

  it("resolves origin/HEAD once and caches it across issues in the same repo", async () => {
    const git = makeGit({ base: "main" });
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await hooks.setUpWorktree(makeIssue("WXYC/lml", "one", 1));
    await hooks.setUpWorktree(makeIssue("WXYC/lml", "two", 2));

    const revParses = git.calls.filter((c) => c.args.includes("rev-parse"));
    expect(revParses).toHaveLength(1);
  });

  it("throws an actionable error when origin/HEAD can't be resolved", async () => {
    const repoDir = `${REPOS}/lml`;
    const io = makeIo([repoDir]);
    const runGit = (args: string[], _cwd: string): string => {
      if (args.includes("rev-parse")) throw new Error("no origin/HEAD");
      return "";
    };
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.setUpWorktree(makeIssue("WXYC/lml", "s"))).rejects.toThrow(
      /base branch|origin\/HEAD/i,
    );
  });
});

describe("deriveWorktreeHooks — the leaf folder has the repository's name", () => {
  const repoDir = `${REPOS}/lml`;
  const flat = `${repoDir}-worktrees/s`;

  it.each([
    { name: "default root", worktreeRoot: undefined, present: [] as string[], expected: `${flat}/lml` },
    { name: "separate custom root", worktreeRoot: () => "/elsewhere/trees", present: [] as string[], expected: "/elsewhere/trees/s/lml" },
    { name: "root is the checkout's parent", worktreeRoot: (d: string) => path.dirname(d), present: [] as string[], expected: `${REPOS}/s` },
    { name: "root resolves to the checkout's parent", worktreeRoot: (d: string) => `${d}/../`, present: [] as string[], expected: `${REPOS}/s` },
    { name: "an old flat worktree exists", worktreeRoot: undefined, present: [flat, `${flat}/.git`], expected: flat },
    { name: "a plain <slug> parent folder exists", worktreeRoot: undefined, present: [flat], expected: `${flat}/lml` },
  ])("$name: set-up and removal both use $expected", async ({ worktreeRoot, present, expected }) => {
    const git = makeGit();
    const io = makeIo([repoDir, ...present]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      worktreeRoot,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });
    const issue = makeIssue("WXYC/lml", "s");
    expect(hooks.getWorktreePath(issue)).toBe(expected);

    await hooks.setUpWorktree(issue);

    const reused = present.includes(`${expected}/.git`);
    const adds = git.calls.filter((c) => c.args[1] === "add");
    expect(adds.map((c) => c.args[2])).toEqual(reused ? [] : [expected]);
    if (!reused) expect(io.created).toEqual([path.dirname(expected)]);

    io.markExists(expected);
    await hooks.removeWorktree(issue);

    expect(git.calls.at(-1)).toEqual({ args: ["worktree", "remove", expected, "--force"], cwd: repoDir });
  });
});

// A real filesystem, with git faked, for what removal does to the folders around the worktree.
describe("deriveWorktreeHooks — the <slug> parent after removal", () => {
  async function remove(opts: { flat?: boolean; siblingOfCheckout?: boolean; extra?: string[]; head?: string }) {
    const reposDir = mkdtempSync(path.join(tmpdir(), "worktree-hooks-"));
    const repoDir = path.join(reposDir, "lml");
    const root = opts.siblingOfCheckout ? reposDir : `${repoDir}-worktrees`;
    const slugDir = path.join(root, "s");
    const wtPath = opts.flat || opts.siblingOfCheckout ? slugDir : path.join(slugDir, "lml");
    mkdirSync(repoDir);
    mkdirSync(wtPath, { recursive: true });
    writeFileSync(path.join(wtPath, ".git"), "gitdir: x\n");
    for (const name of opts.extra ?? []) writeFileSync(path.join(slugDir, name), "");
    const hooks = deriveWorktreeHooks({
      reposDir,
      worktreeRoot: () => root,
      slots: false,
      runGit: (args) => {
        if (args[1] === "remove") rmSync(args[2], { recursive: true });
        return args.at(-1) === "HEAD" ? `${opts.head ?? "orchestrator/s"}\n` : "";
      },
    });
    try {
      await hooks.removeWorktree(makeIssue("WXYC/lml", "s"));
      return {
        worktree: existsSync(wtPath),
        slugDir: existsSync(slugDir) ? readdirSync(slugDir).sort() : undefined,
        root: existsSync(root),
      };
    } finally {
      rmSync(reposDir, { recursive: true, force: true });
    }
  }

  it.each([
    { name: "removes the empty parent", opts: {}, slugDir: undefined },
    { name: "removes a parent holding only .DS_Store", opts: { extra: [".DS_Store"] }, slugDir: undefined },
    { name: "leaves a parent that holds something else", opts: { extra: ["notes.txt"] }, slugDir: ["notes.txt"] },
    { name: "leaves .DS_Store beside something else", opts: { extra: [".DS_Store", "notes.txt"] }, slugDir: [".DS_Store", "notes.txt"] },
    { name: "keeps the root after an old flat worktree", opts: { flat: true }, slugDir: undefined },
    { name: "keeps the root when the worktree is beside the checkout", opts: { siblingOfCheckout: true }, slugDir: undefined },
  ])("$name", async ({ opts, slugDir }) => {
    expect(await remove(opts)).toEqual({ worktree: false, slugDir, root: true });
  });

  it("keeps a worktree on another branch, and its parent", async () => {
    expect(await remove({ head: "feature/by-hand" })).toEqual({ worktree: true, slugDir: ["lml"], root: true });
  });
});

// The engine's path can hold a worktree someone made by hand, which is theirs while it is on another branch.
describe("deriveWorktreeHooks — only a worktree on the issue's branch is reused or removed", () => {
  const repoDir = `${REPOS}/lml`;
  const nested = `${repoDir}-worktrees/s/lml`;
  const flat = `${repoDir}-worktrees/s`;
  const paths = [
    { layout: "nested", wtPath: nested, present: [nested] },
    { layout: "old flat", wtPath: flat, present: [flat, `${flat}/.git`] },
  ];
  const heads = [
    { on: "another branch", head: "feature/by-hand", named: "feature/by-hand" },
    { on: "a detached HEAD", head: "HEAD", named: "detached HEAD" },
    { on: "no readable branch", head: new Error("not a git repository"), named: "no readable branch" },
  ];
  const rows = paths.flatMap((p) => heads.map((h) => ({ ...p, ...h })));

  function rig(present: string[], head: string | Error) {
    const git = makeGit({ head });
    const io = makeIo([repoDir, ...present]);
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      slots: false,
      runGit: git.runGit,
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });
    return { git, hooks };
  }

  it.each(rows)("does not remove the $layout path on $on", async ({ present, head }) => {
    const { git, hooks } = rig(present, head);

    await hooks.removeWorktree(makeIssue("WXYC/lml", "s"));

    expect(git.calls.filter((c) => c.args[1] === "remove")).toEqual([]);
  });

  it.each(rows)("refuses to set up over the $layout path on $on", async ({ wtPath, present, head, named }) => {
    const { git, hooks } = rig(present, head);

    const failure = await hooks.setUpWorktree(makeIssue("WXYC/lml", "s")).then(
      () => "resolved",
      (err: Error) => err.message,
    );

    for (const part of [wtPath, named, "orchestrator/s"]) expect(failure).toContain(part);
    expect(git.calls.filter((c) => c.args[1] === "add")).toEqual([]);
  });

  // A rebase that stopped leaves HEAD detached; git's own state for that worktree says which branch it is rebasing.
  function rebasing(wtPath: string, present: string[], stateDir: string, headName: string) {
    const git = makeGit({ head: "HEAD" });
    const file = path.join(wtPath, ".git", stateDir, "head-name");
    const io = makeIo([repoDir, ...present, file]);
    const gitPathCwds: string[] = [];
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      slots: false,
      runGit: (args, cwd) => {
        if (!args.includes("--git-path")) return git.runGit(args, cwd);
        gitPathCwds.push(cwd);
        return ".git/rebase-merge/head-name\n.git/rebase-apply/head-name\n";
      },
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
      readFile: (p) => {
        if (p !== file) throw new Error(`unexpected read: ${p}`);
        return `${headName}\n`;
      },
    });
    return { git, hooks, gitPathCwds };
  }

  const stopped = paths.flatMap((p) => ["rebase-merge", "rebase-apply"].map((stateDir) => ({ ...p, stateDir })));

  it.each(stopped)("reuses and removes the $layout path mid-$stateDir of the issue's branch", async ({ wtPath, present, stateDir }) => {
    const { git, hooks, gitPathCwds } = rebasing(wtPath, present, stateDir, "refs/heads/orchestrator/s");
    const issue = makeIssue("WXYC/lml", "s");

    await hooks.setUpWorktree(issue);
    expect(git.calls.filter((c) => c.args[1] === "add")).toEqual([]);

    await hooks.removeWorktree(issue);
    expect(git.calls.at(-1)).toEqual({ args: ["worktree", "remove", wtPath, "--force"], cwd: repoDir });
    expect(gitPathCwds).toEqual([wtPath, wtPath]);
  });

  it.each(
    stopped.flatMap((row) => [
      { ...row, headName: "refs/heads/feature/by-hand", named: "feature/by-hand" },
      { ...row, headName: "detached HEAD", named: "detached HEAD" },
    ]),
  )("leaves and refuses the $layout path mid-$stateDir of $headName", async ({ wtPath, present, stateDir, headName, named }) => {
    const { git, hooks } = rebasing(wtPath, present, stateDir, headName);
    const issue = makeIssue("WXYC/lml", "s");

    await expect(hooks.setUpWorktree(issue)).rejects.toThrow(named);
    await hooks.removeWorktree(issue);

    expect(git.calls.filter((c) => c.args[1] === "remove")).toEqual([]);
  });

  it("refuses a path on another branch that appears while the worktree is being added", async () => {
    const io = makeIo([repoDir]);
    const git = makeGit({ head: "feature/by-hand" });
    const hooks = deriveWorktreeHooks({
      reposDir: REPOS,
      slots: false,
      runGit: (args, cwd) => {
        if (args[1] !== "add") return git.runGit(args, cwd);
        io.markExists(nested);
        throw new Error("git worktree add failed");
      },
      existsSync: io.existsSync,
      mkdirSync: io.mkdirSync,
    });

    await expect(hooks.setUpWorktree(makeIssue("WXYC/lml", "s"))).rejects.toThrow(/feature\/by-hand/);
  });
});
