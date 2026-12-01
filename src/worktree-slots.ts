// worktree-slots.ts — stub: the slot-taking behavior lands in the commit after its tests.

import type { RunGit } from "./worktree-hooks.js";

/** The script a repo carries on its default branch to keep a pool of warm worktrees. */
export const SLOT_SCRIPT = "scripts/worktree-slot.sh";

export interface WorktreeSlotOptions {
  pid?: () => number;
  env?: NodeJS.ProcessEnv;
  readScript?: (repoDir: string) => string | undefined;
  runScript?: (script: string, args: string[], cwd: string) => Promise<string>;
  warn?: (message: string) => void;
}

export function isSlotPath(_p: string): boolean {
  return false;
}

export class WorktreeSlots {
  constructor(_options: WorktreeSlotOptions | undefined, _runGit: RunGit) {}
  hasScript(_repoDir: string): boolean {
    return false;
  }
  async acquire(
    _repoDir: string,
    _request: { branch: string; label: string; base: string },
  ): Promise<string | undefined> {
    return undefined;
  }
  async release(_repoDir: string, _wtPath: string): Promise<void> {}
  find(_repoDir: string, _branch: string): string | undefined {
    return undefined;
  }
}
