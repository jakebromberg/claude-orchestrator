import type { Issue, OrchestratorHooks } from "./types.js";
import { type WorktreeSlotOptions } from "./worktree-slots.js";
/** Run git with an argument vector (no shell) in `cwd`; the seam `DeriveWorktreeHooksOptions.runGit` replaces. */
export type RunGit = (args: string[], cwd: string) => string;
/** The subset of hooks this helper provides. Spread into a config's overrides. */
export type WorktreeHooks = Pick<OrchestratorHooks, "getWorktreePath" | "getBranchName" | "setUpWorktree" | "removeWorktree">;
export interface DeriveWorktreeHooksOptions {
    /**
     * Org directory holding all repo checkouts as siblings.
     * Default: `~/Developer/WXYC`.
     */
    reposDir?: string;
    /**
     * On-disk directory name (relative to `reposDir`) for an issue's repo.
     * Default: the segment of `issue.repo` after the last `/` — the owner is the
     * parent directory, so `WXYC/library-metadata-lookup` maps to the checkout
     * `<reposDir>/library-metadata-lookup`. Throws when the issue has no repo.
     */
    repoOf?: (issue: Issue) => string;
    /**
     * Absolute worktree root for a given repo checkout directory.
     * Default: the sibling `<repoDir>-worktrees`. A fresh worktree goes to
     * `<root>/<slug>/<checkout folder>`, except when the root is the checkout's own
     * parent directory: it then goes to `<root>/<slug>`, beside the checkout, so the
     * repo's `../sibling` relative paths still resolve.
     */
    worktreeRoot?: (repoDir: string) => string;
    /**
     * Start-point ref new worktrees fork from, per repo checkout directory.
     * Default: `git rev-parse --abbrev-ref origin/HEAD`, kept as the
     * `origin/<default>` remote-tracking ref — so worktrees fork from the freshest
     * fetched state, not a possibly-stale local branch of the same name. Never
     * assumes `main`; wxyc-ios-64 (`origin/master`) works alongside repos on
     * `origin/main`. Throws an actionable error when `origin/HEAD` can't be
     * resolved. Override to fork from anywhere (a branch, tag, SHA, or a
     * `repo -> ref` lookup table); the returned value is used verbatim.
     */
    baseBranchOf?: (repoDir: string) => string;
    /** Branch name for an issue's worktree. Default: `orchestrator/<slug>`. */
    getBranchName?: (issue: Issue) => string;
    /** Run git with an argument vector (no shell). Defaults to `execFileSync`. */
    runGit?: RunGit;
    /**
     * Warm worktree slots. A repo whose default branch has `scripts/worktree-slot.sh` gets its worktree from that script
     * (`acquire`, `release`) and falls back to a fresh worktree when no slot is free; `false` turns it off. See
     * {@link WorktreeSlotOptions}, in particular `pid`: by default a slot stays held until `release`.
     */
    slots?: false | WorktreeSlotOptions;
    existsSync?: (p: string) => boolean;
    /** Read a text file. Defaults to `fs.readFileSync`. */
    readFile?: (p: string) => string;
    /** Create a directory (recursively). Defaults to `fs.mkdirSync(p, {recursive}`. */
    mkdirSync?: (p: string) => void;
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
export declare function deriveWorktreeHooks(options?: DeriveWorktreeHooksOptions): WorktreeHooks;
