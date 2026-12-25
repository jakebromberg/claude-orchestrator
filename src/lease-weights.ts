/**
 * Memory weights for heavy commands: a rule table (`<lease dir>/weights.json`, or `CO_LEASE_WEIGHTS_FILE`) of
 * `[{ pattern, repo?, gb }]` and one lookup the hook and the CLI share. `pattern` is an unanchored, case-sensitive
 * `RegExp` test over the command; `repo` is a normalized `owner/repo` (compared case-insensitively with the `origin`
 * remote of the command's directory) or, when absolute, that directory's git toplevel. The directory is the cwd, or the target
 * of a leading `cd <dir> &&` (`leadingCd`); the pattern of such a command is tested against the whole text and against the text
 * after the `cd`. The first match wins and `gb` is GiB (`gb * 2**30`, the unit of `hw.memsize`). No match, a bad table or a failed
 * git lookup yields `undefined`, so the lease applies its unmatched weight.
 *
 * The light rules (`<lease dir>/light.json`, or `CO_LEASE_LIGHT_FILE`: `[{ pattern, repo? }]`) share the loader and the `repo` test. Only the
 * hook reads them, and a bad table or a failed git lookup exempts nothing.
 */

import { execFileSync } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { readOwnFile, readRegularFile } from "./lease-dir.js";
import { WEIGHT_GIT_TIMEOUT_MS } from "./sync-budget.js";
import { leaseDirectory } from "./memory-pressure.js";

export interface WeightRule {
  pattern: string;
  repo?: string;
  gb: number;
}

/** The cwd's git facts; each throws or returns "" when unknown. Injectable for tests. */
export interface GitLookup {
  toplevel(cwd: string): string;
  origin(cwd: string): string;
}

const git = (cwd: string, args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: WEIGHT_GIT_TIMEOUT_MS, stdio: ["ignore", "pipe", "ignore"] }).trim();

export const realGit: GitLookup = {
  toplevel: (cwd) => git(cwd, ["rev-parse", "--show-toplevel"]),
  origin: (cwd) => git(cwd, ["remote", "get-url", "origin"]),
};

/** `owner/repo` from an ssh or https remote URL, with or without `.git`; `undefined` for any other shape. */
export function normalizeRemote(url: string): string | undefined {
  return /[:/]([^/:\s]+\/[^/:\s]+?)(?:\.git)?\/?$/.exec(url.trim())?.[1];
}

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null;

const validLightRule = (r: unknown): r is LightRule => {
  if (!isObject(r) || typeof r.pattern !== "string" || (r.repo !== undefined && typeof r.repo !== "string")) return false;
  try {
    new RegExp(r.pattern);
    return true;
  } catch {
    return false;
  }
};

const validRule = (r: unknown): r is WeightRule => validLightRule(r) && "gb" in r && typeof r.gb === "number" && r.gb > 0 && Number.isFinite(r.gb);

/** One rule file: where it lives, what its warnings call it, and which entries it keeps. */
interface RuleFile<T> {
  /** The file an environment variable names, if any. */
  override: string | undefined;
  /** Its name in the lease directory. */
  name: string;
  kind: string;
  valid(r: unknown): r is T;
}

/**
 * The rules of one file: a missing file is silent, an unreadable or malformed one or a bad entry gives one warning, and only valid entries are kept.
 * The lease directory's file is read through `readOwnFile`, so one that is a symlink, FIFO, directory or another user's file is unreadable (one warning);
 * an explicit override may be a symlink and is read through `readRegularFile`.
 */
function loadRules<T>({ override, name, kind, valid }: RuleFile<T>, env: NodeJS.ProcessEnv, warn: (line: string) => void): T[] {
  let file = override;
  try {
    const dir = file ? undefined : leaseDirectory(env);
    file ||= join(dir!, name);
    // A missing file throws ENOENT, which is silent below.
    const text = dir === undefined ? readRegularFile(file) : readOwnFile(file)?.text;
    if (text === undefined) throw new Error("not a regular file this user owns");
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error("not an array");
    const rules = parsed.filter(valid);
    if (rules.length < parsed.length) warn(`lease: ignoring ${parsed.length - rules.length} invalid entries in ${file}`);
    return rules;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") warn(`lease: ignoring ${kind} file ${file ?? ""}: ${(e as Error).message}`);
    return [];
  }
}

/** The rules of `<lease dir>/weights.json`, or of the file `CO_LEASE_WEIGHTS_FILE` names. */
export function loadWeightTable(env: NodeJS.ProcessEnv, warn: (line: string) => void): WeightRule[] {
  return loadRules({ override: env.CO_LEASE_WEIGHTS_FILE, name: "weights.json", kind: "weights", valid: validRule }, env, warn);
}

/** A command that runs without a lease: `pattern` must match a whole heavy segment, and `repo` means what it means in a `WeightRule`. */
export interface LightRule {
  pattern: string;
  repo?: string;
}

/** The rules of `<lease dir>/light.json`, or of the file `CO_LEASE_LIGHT_FILE` names. */
export function loadLightRules(env: NodeJS.ProcessEnv, warn: (line: string) => void): LightRule[] {
  return loadRules({ override: env.CO_LEASE_LIGHT_FILE, name: "light.json", kind: "light", valid: validLightRule }, env, warn);
}

/** A leading `cd` clause: the directory it names (absolute) and the command text after its separator. */
export interface LeadingCd {
  dir: string;
  rest: string;
}

// `cd`, one directory word (double-quoted, single-quoted or bare), then `&&` or `;`. A bare word excludes every character a shell would expand or
// treat specially, and a quoted one a backslash, `$` or a backtick, so anything that needs the shell to resolve is left to the caller's cwd.
const LEADING_CD = /^[ \t]*cd[ \t]+(?:"([^"\\$`]*)"|'([^']*)'|([^\s'"\\$`*?[\]{};&|<>()!#]+))[ \t]*(?:&&|;)([\s\S]*)$/;

/**
 * The target of a command that starts with `cd <dir> &&` or `cd <dir>;`, `<dir>` absolute, relative (to `cwd`), or a bare `~` / `~/…` (from `home`).
 * Only the first `cd` counts. `cd -`, a bare `cd`, any option (`-P`, `--`), a variable, a glob, a backslash escape, `~user`, a `~` with no `home`,
 * a newline instead of the separator and a `cd` later in the command give `undefined`, so the caller keeps its cwd.
 */
export function leadingCd(command: string, cwd: string, home?: string): LeadingCd | undefined {
  const m = LEADING_CD.exec(command);
  if (!m) return undefined;
  const word = m[1] ?? m[2] ?? m[3]!;
  if (word === "" || word.startsWith("-")) return undefined;
  let dir = word;
  // A quoted `~` is literal to the shell, so only a bare word expands.
  if (m[3] !== undefined && word.startsWith("~")) {
    if (!home || !(word === "~" || word.startsWith("~/"))) return undefined;
    dir = join(home, word.slice(1));
  }
  // The tail is captured whole and trimmed here: a pattern that trims it backtracks quadratically over a tail of only whitespace.
  const rest = m[4]!.trim();
  if (rest === "") return undefined;
  return { dir: resolve(cwd, dir), rest };
}

/**
 * Bytes for the first rule matching `command` (and, when keyed, the repo of its directory: the target of a leading `cd`, else `cwd`; `home` expands a `~` target);
 * `undefined` when none does. A rule's pattern is tested against the whole command and, after a leading `cd`, against the text after it too.
 */
export function resolveWeight(command: string, cwd: string, table: WeightRule[], lookup: GitLookup = realGit, home?: string): number | undefined {
  const cd = leadingCd(command, cwd, home);
  const inRepo = repoMatcher(cd?.dir ?? cwd, lookup);
  const texts = cd ? [command, cd.rest] : [command];
  for (const rule of table) {
    const pattern = new RegExp(rule.pattern);
    if (texts.some((t) => pattern.test(t)) && inRepo(rule.repo)) return rule.gb * 2 ** 30;
  }
  return undefined;
}

/** Whether a rule's `repo` names the repo of `dir`; a rule with none always matches, and a failed lookup matches no `repo`. Each fact is looked up at most once, when a rule first needs it. */
export function repoMatcher(dir: string, lookup: GitLookup = realGit): (repo: string | undefined) => boolean {
  const git = memoizedGit(lookup);
  return (repo) => {
    if (repo === undefined) return true;
    if (isAbsolute(repo)) return git.toplevel(dir) === repo;
    return normalizeRemote(git.origin(dir))?.toLowerCase() === repo.toLowerCase();
  };
}

/** `lookup` answering each fact once per directory; a throw is cached as unknown (""). */
export function memoizedGit(lookup: GitLookup): GitLookup {
  const facts = new Map<string, string>();
  const once = (fact: keyof GitLookup, d: string): string => {
    const key = `${fact}\0${d}`;
    if (!facts.has(key)) {
      try {
        facts.set(key, lookup[fact](d));
      } catch {
        facts.set(key, "");
      }
    }
    return facts.get(key)!;
  };
  return { toplevel: (d) => once("toplevel", d), origin: (d) => once("origin", d) };
}

/**
 * The largest weight over `commands` in `cwd` (`env.HOME` expands a leading `cd ~/…`) from the table `env` names; `undefined` when none matches. One table read and at most one git call per fact per directory, because each blocks the caller's event loop.
 */
export function weightForCommands(commands: string[], cwd: string, env: NodeJS.ProcessEnv, warn: (line: string) => void, lookup: GitLookup = realGit): number | undefined {
  const table = loadWeightTable(env, warn);
  const git = memoizedGit(lookup);
  const weights = commands.map((c) => resolveWeight(c, cwd, table, git, env.HOME)).filter((w): w is number => w !== undefined);
  return weights.length ? Math.max(...weights) : undefined;
}

/** The weight for a command in `cwd` from the table `env` names; the one call the hook and the CLI make. */
export function weightFor(command: string, cwd: string, env: NodeJS.ProcessEnv, warn: (line: string) => void): number | undefined {
  return weightForCommands([command], cwd, env, warn);
}
