// worktree-slots.ts — warm worktree slots for `deriveWorktreeHooks`.
//
// A repo can keep a pool of warm worktrees ("slots") behind `scripts/worktree-slot.sh` on its default branch:
// `acquire [--base REF] [--label L] [--pid P] BRANCH` prints one slot's checkout path on stdout (and nothing else) and
// exits 1 when no slot is usable; `release PATH` resets a slot and frees it. A fresh worktree for such a repo can cost
// gigabytes and a cold build, so for a repo that has the script `setUpWorktree` takes a slot, falls back to a fresh
// worktree when none is free, and `removeWorktree` releases a slot instead of removing it.
//
// The script is read from `origin/HEAD` and run as `bash -c <text>` with the primary checkout as its cwd, so a checkout
// that has not pulled the script yet, or sits on another branch, still gets the default branch's version.
import { execFile, spawnSync } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { GIT_TIMEOUT_MS } from "./sync-budget.js";
/** The script a repo carries on its default branch to keep a pool of warm worktrees. */
export const SLOT_SCRIPT = "scripts/worktree-slot.sh";
/**
 * Bound on one `acquire` or `release`. The script fetches and checks a branch out, which can take a while, but it runs
 * asynchronously, so unlike {@link GIT_TIMEOUT_MS} it does not hold the event loop (and so the lease heartbeat) still.
 */
export const SLOT_COMMAND_TIMEOUT_MS = 180_000;
/** A slot is `<root>/slot-<n>/<checkout folder>`: told apart from a fresh worktree's `<repo>-worktrees/<slug>/<checkout folder>` by the `slot-<n>` folder. */
export function isSlotPath(p) {
    return /^slot-\d+$/.test(path.basename(path.dirname(p)));
}
/** The path of the worktree that has `branch` checked out, from `git worktree list --porcelain`. */
function worktreeOfBranch(porcelain, branch) {
    let current;
    for (const line of porcelain.split("\n")) {
        if (line.startsWith("worktree "))
            current = line.slice("worktree ".length);
        else if (line === `branch refs/heads/${branch}`)
            return current;
    }
    return undefined;
}
function defaultReadScript(repoDir) {
    const r = spawnSync("git", ["-C", repoDir, "show", `origin/HEAD:${SLOT_SCRIPT}`], {
        encoding: "utf-8",
        timeout: GIT_TIMEOUT_MS,
        stdio: ["ignore", "pipe", "ignore"],
    });
    return r.status === 0 && r.stdout.trim() !== "" ? r.stdout : undefined;
}
const execFileAsync = promisify(execFile);
/** What a failed script says: its stderr when it wrote any, else the error's own message. */
export function failureText(err) {
    const stderr = err?.stderr;
    const text = typeof stderr === "string" && stderr.trim() !== "" ? stderr.trim() : err?.message ?? String(err);
    return text.split("\n").filter((l) => l.trim() !== "").join("; ");
}
export class WorktreeSlots {
    options;
    runGit;
    scripts = new Map();
    claimed = new Map();
    constructor(options, runGit) {
        this.options = options ?? {};
        this.runGit = runGit;
    }
    warn(message) {
        (this.options.warn ?? ((m) => console.warn(m)))(message);
    }
    scriptOf(repoDir) {
        if (!this.scripts.has(repoDir)) {
            let script;
            try {
                script = (this.options.readScript ?? defaultReadScript)(repoDir);
            }
            catch {
                script = undefined;
            }
            this.scripts.set(repoDir, script);
        }
        return this.scripts.get(repoDir);
    }
    /** Whether `repoDir`'s default branch has the script; read once per repo for the life of the process. */
    hasScript(repoDir) {
        return this.scriptOf(repoDir) !== undefined;
    }
    async run(repoDir, args) {
        const script = this.scriptOf(repoDir);
        if (script === undefined)
            throw new Error(`${repoDir} has no ${SLOT_SCRIPT}`);
        if (this.options.runScript)
            return this.options.runScript(script, args, repoDir);
        const { stdout } = await execFileAsync("bash", ["-c", script, "worktree-slot", ...args], {
            cwd: repoDir,
            env: this.options.env ?? process.env,
            encoding: "utf-8",
            timeout: SLOT_COMMAND_TIMEOUT_MS,
        });
        return stdout;
    }
    /**
     * Take a slot for `branch`, checked out at `base`. Resolves to the slot's path, or `undefined` after logging why no
     * slot was taken (every slot held, the branch already exists, the script failed), so the caller creates a fresh
     * worktree instead.
     */
    async acquire(repoDir, request) {
        const pid = this.options.pid?.();
        const args = [
            "acquire",
            "--base",
            request.base,
            "--label",
            request.label,
            ...(pid === undefined ? [] : ["--pid", String(pid)]),
            request.branch,
        ];
        try {
            const printed = (await this.run(repoDir, args)).trim().split("\n").pop()?.trim() ?? "";
            if (!path.isAbsolute(printed))
                throw new Error(`printed ${JSON.stringify(printed)}, not a path`);
            this.claimed.set(`${repoDir}\0${request.branch}`, printed);
            return printed;
        }
        catch (err) {
            this.warn(`[worktree-slots] ${repoDir}: no slot for ${request.branch} (${failureText(err)}); ` +
                `creating a fresh worktree at ${request.fallbackPath}`);
            return undefined;
        }
    }
    /** Release the slot at `wtPath`. A refusal (uncommitted or unlanded work) is logged, never thrown; the slot stays held. */
    async release(repoDir, wtPath, branch) {
        try {
            await this.run(repoDir, ["release", wtPath]);
            this.forget(repoDir, branch);
        }
        catch (err) {
            this.warn(`[worktree-slots] ${repoDir}: could not release ${wtPath} (${failureText(err)}); it stays held`);
        }
    }
    /** Report a worktree on `branch` that is neither a slot nor where a fresh worktree goes, and so is not the engine's to remove. */
    leaveAlone(repoDir, wtPath, branch) {
        this.warn(`[worktree-slots] ${repoDir}: ${wtPath} has ${branch} checked out but is neither a slot nor the engine's own ` +
            `worktree path; leaving it alone`);
    }
    /** Forget what is remembered about `branch`'s worktree, once it is gone. */
    forget(repoDir, branch) {
        this.claimed.delete(`${repoDir}\0${branch}`);
    }
    /** The worktree that has `branch` checked out: the slot this process took, else what git lists; `undefined` for none. */
    find(repoDir, branch) {
        const key = `${repoDir}\0${branch}`;
        const claimed = this.claimed.get(key);
        if (claimed !== undefined)
            return claimed;
        let listed;
        try {
            listed = worktreeOfBranch(this.runGit(["worktree", "list", "--porcelain"], repoDir), branch);
        }
        catch {
            return undefined;
        }
        if (listed !== undefined && listed !== repoDir)
            this.claimed.set(key, listed);
        return listed === repoDir ? undefined : listed;
    }
}
//# sourceMappingURL=worktree-slots.js.map