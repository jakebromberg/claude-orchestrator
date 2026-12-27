import type { RunGit } from "./worktree-hooks.js";
/** The script a repo carries on its default branch to keep a pool of warm worktrees. */
export declare const SLOT_SCRIPT = "scripts/worktree-slot.sh";
/**
 * Bound on one `acquire` or `release`. The script fetches and checks a branch out, which can take a while, but it runs
 * asynchronously, so unlike {@link GIT_TIMEOUT_MS} it does not hold the event loop (and so the lease heartbeat) still.
 */
export declare const SLOT_COMMAND_TIMEOUT_MS = 180000;
export interface WorktreeSlotOptions {
    /**
     * The process whose life the slot's lock follows: a lock whose pid is gone is stale and the next `acquire` takes the
     * slot over once its tree is clean. Default: none, so the slot stays held until `release`. The engine's own pid
     * would be wrong: it exits when the wave does, while the PR's worktree is still needed for review, rebase and merge,
     * and a clean, pushed slot would then be taken over under that review. With no pid a crashed engine leaks its slots
     * until `release --force`, which the script's `list` flags as possibly abandoned after a while.
     */
    pid?: () => number | undefined;
    /** Environment of the script (it reads `PM_SLOT_ROOT`, for one). Default `process.env`. */
    env?: NodeJS.ProcessEnv;
    /**
     * The script's text for a repo checkout, or `undefined` when its default branch has none. Default: the blob
     * `origin/HEAD:scripts/worktree-slot.sh`, read with its own `git` process rather than through the hooks' `runGit`,
     * so a repo without the script makes exactly the git calls it always made.
     */
    readScript?: (repoDir: string) => string | undefined;
    /** Run the script text with `args` in `cwd`; resolves to its stdout, rejects when it exits nonzero. */
    runScript?: (script: string, args: string[], cwd: string) => Promise<string>;
    /** Where the fallback and a refused release are reported. Default `console.warn`. */
    warn?: (message: string) => void;
}
/** A slot is `<root>/slot-<n>/<checkout folder>`: told apart from a fresh worktree's `<repo>-worktrees/<slug>/<checkout folder>` by the `slot-<n>` folder. */
export declare function isSlotPath(p: string): boolean;
/** What a failed script says: its stderr when it wrote any, else the error's own message. */
export declare function failureText(err: unknown): string;
export declare class WorktreeSlots {
    private readonly options;
    private readonly runGit;
    private readonly scripts;
    private readonly claimed;
    constructor(options: WorktreeSlotOptions | undefined, runGit: RunGit);
    private warn;
    private scriptOf;
    /** Whether `repoDir`'s default branch has the script; read once per repo for the life of the process. */
    hasScript(repoDir: string): boolean;
    private run;
    /**
     * Take a slot for `branch`, checked out at `base`. Resolves to the slot's path, or `undefined` after logging why no
     * slot was taken (every slot held, the branch already exists, the script failed), so the caller creates a fresh
     * worktree instead.
     */
    acquire(repoDir: string, request: {
        branch: string;
        label: string;
        base: string;
        fallbackPath: string;
    }): Promise<string | undefined>;
    /** Release the slot at `wtPath`. A refusal (uncommitted or unlanded work) is logged, never thrown; the slot stays held. */
    release(repoDir: string, wtPath: string, branch: string): Promise<void>;
    /** Report a worktree on `branch` that is neither a slot nor where a fresh worktree goes, and so is not the engine's to remove. */
    leaveAlone(repoDir: string, wtPath: string, branch: string): void;
    /** Forget what is remembered about `branch`'s worktree, once it is gone. */
    forget(repoDir: string, branch: string): void;
    /** The worktree that has `branch` checked out: the slot this process took, else what git lists; `undefined` for none. */
    find(repoDir: string, branch: string): string | undefined;
}
