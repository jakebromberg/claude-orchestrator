// worktree-hooks.ts — reusable per-repo worktree checkout for cross-repo DAGs.
//
// `setUpWorktree`/`removeWorktree` intentionally have no universal default (the
// YAML config layer throws for them) — a config must wire how its checkouts are
// laid out on disk. This helper packages the common shape so a config's
// `hooks.ts` opts in with one call instead of copy-pasting the git plumbing:
//
//   import { deriveWorktreeHooks } from "@funlandresearch/claude-orchestrator";
//   const wt = deriveWorktreeHooks();            // ~/Developer/WXYC, per-repo base branch
//   export default { ...wt };                    // HooksOverride
//
// For each issue it locates the repo's checkout under `reposDir`, forks a branch
// off that repo's *own* base branch (derived from `origin/HEAD` and kept as the
// `origin/<default>` remote-tracking ref, so wxyc-ios-64's `master` is honored
// rather than assumed to be `main`, and the fork starts from the freshest fetched
// state rather than a possibly-stale local branch), and creates a worktree at
// `<repo>-worktrees/<slug>/<repo>`.
//
// The leaf folder has the checkout's own name because some build systems derive a
// package or module name from it (SwiftPM's `-package-name` is one), so these
// worktrees share compile-cache keys with each other and with the main checkout,
// which worktrees named after an issue slug would not.
import { execFileSync } from "node:child_process";
import { existsSync as fsExistsSync, mkdirSync as fsMkdirSync, readdirSync, readFileSync, rmdirSync, unlinkSync, } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { GIT_TIMEOUT_MS } from "./sync-budget.js";
import { isSlotPath, WorktreeSlots } from "./worktree-slots.js";
function defaultRepoOf(issue) {
    const repo = issue.repo;
    if (!repo) {
        throw new Error(`deriveWorktreeHooks: issue #${issue.number} (${issue.slug}) has no repo; ` +
            `a cross-repo worktree needs a repo. Set "repo" on the issue or pass repoOf().`);
    }
    const slash = repo.lastIndexOf("/");
    return slash >= 0 ? repo.slice(slash + 1) : repo;
}
function defaultRunGit(args, cwd) {
    return execFileSync("git", args, {
        cwd,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        timeout: GIT_TIMEOUT_MS,
    });
}
/**
 * Remove the folder that held a nested worktree, if nothing but Finder's `.DS_Store` is left in it. Never recursive.
 * Best effort: a folder that is missing or still holds something is left as it is.
 */
function removeIfEmpty(dir) {
    try {
        const entries = readdirSync(dir);
        if (entries.length === 1 && entries[0] === ".DS_Store")
            unlinkSync(path.join(dir, entries[0]));
        rmdirSync(dir);
    }
    catch {
        // Not empty, or already gone.
    }
}
/**
 * Build the worktree lifecycle hooks (`getWorktreePath`, `getBranchName`,
 * `setUpWorktree`, `removeWorktree`) for a cross-repo config. All four agree on
 * the same path and branch derivation, so the engine finds the created worktree
 * through `getWorktreePath`. The YAML layer's collision check and merge-conflict
 * retry build `<worktreeDir>/<slug>` from their own configured `worktreeDir`
 * instead, so they agree with these hooks only for a flat layout.
 *
 * A worktree already at the issue's fresh path is reused or removed only while it
 * is on the issue's branch (checked out, or being rebased there): someone may
 * have made one there by hand.
 */
export function deriveWorktreeHooks(options = {}) {
    const reposDir = options.reposDir ?? path.join(homedir(), "Developer", "WXYC");
    const repoOf = options.repoOf ?? defaultRepoOf;
    const worktreeRoot = options.worktreeRoot ?? ((repoDir) => `${repoDir}-worktrees`);
    const getBranchName = options.getBranchName ?? ((issue) => `orchestrator/${issue.slug}`);
    const runGit = options.runGit ?? defaultRunGit;
    const existsSync = options.existsSync ?? fsExistsSync;
    const readFile = options.readFile ?? ((p) => readFileSync(p, "utf-8"));
    const mkdirSync = options.mkdirSync ?? ((p) => fsMkdirSync(p, { recursive: true }));
    // origin/HEAD is identical across all issues in a repo; resolve it once.
    const baseRefCache = new Map();
    const baseBranchOf = options.baseBranchOf ??
        ((repoDir) => {
            const cached = baseRefCache.get(repoDir);
            if (cached !== undefined)
                return cached;
            let out;
            try {
                out = runGit(["rev-parse", "--abbrev-ref", "origin/HEAD"], repoDir);
            }
            catch (err) {
                throw new Error(`deriveWorktreeHooks: could not determine the base branch for ${repoDir} ` +
                    `from origin/HEAD (${err.message}). Run ` +
                    `\`git -C ${repoDir} remote set-head origin -a\`, or pass an explicit baseBranchOf.`);
            }
            const ref = out.trim(); // e.g. "origin/master"
            // Fork from the remote-tracking ref (freshest fetched state), not the
            // possibly-stale local branch of the same name.
            const startPoint = ref.startsWith("origin/") ? ref : `origin/${ref}`;
            baseRefCache.set(repoDir, startPoint);
            return startPoint;
        });
    function repoDirOf(issue) {
        return path.join(reposDir, repoOf(issue));
    }
    /**
     * Where the issue's fresh worktree goes: `<root>/<slug>/<checkout folder>`, or `<root>/<slug>` when the root is the
     * checkout's parent, or when a worktree made with that flat layout is still there.
     */
    function freshPathOf(issue) {
        const repoDir = repoDirOf(issue);
        const root = worktreeRoot(repoDir);
        const flat = path.join(root, issue.slug);
        // A `.git` entry tells a flat worktree apart from the folder that holds a nested one.
        if (path.resolve(root) === path.resolve(path.dirname(repoDir)) || existsSync(path.join(flat, ".git")))
            return flat;
        return path.join(flat, path.basename(repoDir));
    }
    const slots = options.slots === false ? undefined : new WorktreeSlots(options.slots, runGit);
    /**
     * The branch the worktree at `wtPath` belongs to: the one checked out, or, on a detached HEAD, the one a stopped
     * rebase there is rebasing (the merge step and conflict retry can leave one). `HEAD` when detached with no such
     * rebase; `undefined` when git cannot say.
     */
    function branchAt(wtPath) {
        try {
            const head = runGit(["rev-parse", "--abbrev-ref", "HEAD"], wtPath).trim();
            if (head !== "HEAD")
                return head || undefined;
            return rebasingBranchAt(wtPath) ?? head;
        }
        catch {
            return undefined;
        }
    }
    /** The branch a rebase in progress in the worktree at `wtPath` is rebasing, from git's state for that worktree. */
    function rebasingBranchAt(wtPath) {
        const files = runGit(["rev-parse", "--git-path", "rebase-merge/head-name", "--git-path", "rebase-apply/head-name"], wtPath);
        for (const file of files.trim().split("\n")) {
            const statePath = path.resolve(wtPath, file);
            if (!existsSync(statePath))
                continue;
            const ref = readFile(statePath).trim();
            if (ref.startsWith("refs/heads/"))
                return ref.slice("refs/heads/".length);
        }
        return undefined;
    }
    function describeBranch(found) {
        if (found === undefined)
            return "no readable branch";
        return found === "HEAD" ? "a detached HEAD" : found;
    }
    function assertOnBranch(wtPath, branch) {
        const found = branchAt(wtPath);
        if (found === branch)
            return;
        throw new Error(`deriveWorktreeHooks: ${wtPath} already exists on ${describeBranch(found)}, not ${branch}; ` +
            `move it aside, or check ${branch} out there.`);
    }
    /** The slot or worktree that has the issue's branch checked out, else where a fresh worktree goes. */
    function worktreePathOf(issue) {
        const repoDir = repoDirOf(issue);
        if (slots?.hasScript(repoDir)) {
            const found = slots.find(repoDir, getBranchName(issue));
            if (found !== undefined)
                return found;
        }
        return freshPathOf(issue);
    }
    return {
        getWorktreePath(issue) {
            return worktreePathOf(issue);
        },
        getBranchName,
        async setUpWorktree(issue) {
            const repoDir = repoDirOf(issue);
            if (!existsSync(repoDir)) {
                throw new Error(`deriveWorktreeHooks: repo checkout not found: ${repoDir} ` +
                    `(for issue #${issue.number} ${issue.slug}). Clone it under ${reposDir}.`);
            }
            const base = baseBranchOf(repoDir);
            const wtPath = freshPathOf(issue);
            const branch = getBranchName(issue);
            // A repo with the script takes a warm slot; a branch already checked out somewhere, or a fresh worktree already
            // in place, is reused, and only a refused acquire falls through to the fresh worktree below.
            if (slots?.hasScript(repoDir) && slots.find(repoDir, branch) !== undefined)
                return;
            if (slots?.hasScript(repoDir) && !existsSync(wtPath)) {
                const slot = await slots.acquire(repoDir, { branch, label: issue.slug, base, fallbackPath: wtPath });
                if (slot !== undefined)
                    return;
            }
            // `git worktree add` creates only the leaf.
            mkdirSync(path.dirname(wtPath));
            // A prior run may have left the worktree in place — reuse it. (Callers
            // that need per-run setup, e.g. installing dependencies, should wrap this
            // hook; see the README for the composition pattern.)
            if (existsSync(wtPath)) {
                assertOnBranch(wtPath, branch);
                return;
            }
            // Clear stale registrations whose working dir was removed out-of-band;
            // otherwise `worktree add` fails with "already registered". Best effort.
            try {
                runGit(["worktree", "prune"], repoDir);
            }
            catch {
                // A prune failure shouldn't block the add attempt below.
            }
            try {
                // Fresh branch off the repo's own base.
                runGit(["worktree", "add", wtPath, "-b", branch, base], repoDir);
            }
            catch {
                try {
                    // Branch already exists — attach a worktree to it.
                    runGit(["worktree", "add", wtPath, branch], repoDir);
                }
                catch (err) {
                    // A concurrent run may have just created it — tolerate that, but
                    // surface anything else with git's own error as the cause.
                    if (!existsSync(wtPath)) {
                        throw new Error(`deriveWorktreeHooks: failed to create worktree at ${wtPath} ` +
                            `(branch ${branch} off ${base} in ${repoDir}): ${err.message}`);
                    }
                    assertOnBranch(wtPath, branch);
                }
            }
        },
        async removeWorktree(issue) {
            const repoDir = repoDirOf(issue);
            const wtPath = worktreePathOf(issue);
            if (!existsSync(wtPath))
                return;
            const branch = getBranchName(issue);
            // The branch's worktree can be one the engine never made (a hand-made or fix-agent worktree), and `--force`
            // would discard its uncommitted changes: only a slot (released: it is reset and kept warm, and `release`
            // refuses work that has not landed) or the fresh path (removed, as always) is acted on.
            if (slots && wtPath !== freshPathOf(issue)) {
                if (isSlotPath(wtPath))
                    await slots.release(repoDir, wtPath, branch);
                else {
                    slots.leaveAlone(repoDir, wtPath, `has ${branch} checked out but is neither a slot nor the engine's own worktree path`);
                }
                return;
            }
            // `--force` discards uncommitted changes, so the path alone is not enough to call the worktree the engine's.
            const found = branchAt(wtPath);
            if (found !== branch) {
                slots?.leaveAlone(repoDir, wtPath, `is on ${describeBranch(found)}, not ${branch}`);
                return;
            }
            // Read before the removal: a flat worktree's path is only the fresh path while it exists.
            const nested = path.resolve(path.dirname(wtPath)) !== path.resolve(worktreeRoot(repoDir));
            try {
                runGit(["worktree", "remove", wtPath, "--force"], repoDir);
            }
            catch {
                // Best effort — a leftover worktree dir shouldn't fail the run.
            }
            if (nested)
                removeIfEmpty(path.dirname(wtPath));
        },
    };
}
//# sourceMappingURL=worktree-hooks.js.map