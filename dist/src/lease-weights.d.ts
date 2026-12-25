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
export declare const realGit: GitLookup;
/** `owner/repo` from an ssh or https remote URL, with or without `.git`; `undefined` for any other shape. */
export declare function normalizeRemote(url: string): string | undefined;
/** The rules of `<lease dir>/weights.json`, or of the file `CO_LEASE_WEIGHTS_FILE` names. */
export declare function loadWeightTable(env: NodeJS.ProcessEnv, warn: (line: string) => void): WeightRule[];
/** A command that runs without a lease: `pattern` must match a whole heavy segment, and `repo` means what it means in a `WeightRule`. */
export interface LightRule {
    pattern: string;
    repo?: string;
}
/** The rules of `<lease dir>/light.json`, or of the file `CO_LEASE_LIGHT_FILE` names. */
export declare function loadLightRules(env: NodeJS.ProcessEnv, warn: (line: string) => void): LightRule[];
/** A leading `cd` clause: the directory it names (absolute) and the command text after its separator. */
export interface LeadingCd {
    dir: string;
    rest: string;
}
/**
 * The target of a command that starts with `cd <dir> &&` or `cd <dir>;`, `<dir>` absolute, relative (to `cwd`), or a bare `~` / `~/…` (from `home`).
 * Only the first `cd` counts. `cd -`, a bare `cd`, any option (`-P`, `--`), a variable, a glob, a backslash escape, `~user`, a `~` with no `home`,
 * a newline instead of the separator and a `cd` later in the command give `undefined`, so the caller keeps its cwd.
 */
export declare function leadingCd(command: string, cwd: string, home?: string): LeadingCd | undefined;
/**
 * Bytes for the first rule matching `command` (and, when keyed, the repo of its directory: the target of a leading `cd`, else `cwd`; `home` expands a `~` target);
 * `undefined` when none does. A rule's pattern is tested against the whole command and, after a leading `cd`, against the text after it too.
 */
export declare function resolveWeight(command: string, cwd: string, table: WeightRule[], lookup?: GitLookup, home?: string): number | undefined;
/** Whether a rule's `repo` names the repo of `dir`; a rule with none always matches, and a failed lookup matches no `repo`. Each fact is looked up at most once, when a rule first needs it. */
export declare function repoMatcher(dir: string, lookup?: GitLookup): (repo: string | undefined) => boolean;
/** `lookup` answering each fact once per directory; a throw is cached as unknown (""). */
export declare function memoizedGit(lookup: GitLookup): GitLookup;
/**
 * The largest weight over `commands` in `cwd` (`env.HOME` expands a leading `cd ~/…`) from the table `env` names; `undefined` when none matches. One table read and at most one git call per fact per directory, because each blocks the caller's event loop.
 */
export declare function weightForCommands(commands: string[], cwd: string, env: NodeJS.ProcessEnv, warn: (line: string) => void, lookup?: GitLookup): number | undefined;
/** The weight for a command in `cwd` from the table `env` names; the one call the hook and the CLI make. */
export declare function weightFor(command: string, cwd: string, env: NodeJS.ProcessEnv, warn: (line: string) => void): number | undefined;
