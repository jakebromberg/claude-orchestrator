import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leadingCd, loadWeightTable, normalizeRemote, resolveWeight, weightFor, type GitLookup, type WeightRule } from "../src/lease-weights.js";

const GIB = 2 ** 30;
const git = (toplevel: string | Error, origin: string | Error): GitLookup => ({
  toplevel: () => { if (toplevel instanceof Error) throw toplevel; return toplevel; },
  origin: () => { if (origin instanceof Error) throw origin; return origin; },
});
const down = new Error("git failed");

describe("normalizeRemote", () => {
  it.each([
    ["git@github.com:WXYC/Backend-Service.git", "WXYC/Backend-Service"],
    ["https://github.com/WXYC/Backend-Service", "WXYC/Backend-Service"],
    ["https://github.com/WXYC/Backend-Service.git/", "WXYC/Backend-Service"],
    ["ssh://git@github.com/WXYC/Backend-Service.git\n", "WXYC/Backend-Service"],
    ["nonsense", undefined],
  ])("%s -> %s", (url, expected) => expect(normalizeRemote(url)).toBe(expected));
});

describe("resolveWeight", () => {
  const push: WeightRule = { pattern: "^git push", gb: 1 };
  const keyed = (repo: string): WeightRule[] => [{ pattern: "npm test", repo, gb: 8 }, { pattern: "npm test", gb: 2 }];

  // [name, command, table, git, expected GiB]
  it.each<[string, string, WeightRule[], GitLookup, number | undefined]>([
    ["a pattern-only rule", "git push origin HEAD", [push], git(down, down), 1],
    ["gb 1 is 1073741824 bytes", "git push", [push], git(down, down), 1],
    ["no matching rule", "make", [push], git(down, down), undefined],
    ["an empty table", "git push", [], git(down, down), undefined],
    ["the first match wins", "git push", [{ pattern: "push", gb: 3 }, push], git(down, down), 3],
    ["the pattern is case-sensitive and unanchored", "x GIT PUSH", [{ pattern: "git push", gb: 1 }], git(down, down), undefined],
    ["a repo rule by remote, ignoring case and the URL form", "npm test", keyed("wxyc/backend-service"), git("/w", "git@github.com:WXYC/Backend-Service.git"), 8],
    ["a repo rule by toplevel", "npm test", keyed("/w/backend"), git("/w/backend", "git@github.com:a/b.git"), 8],
    ["a repo rule whose repo differs falls to the next rule", "npm test", keyed("WXYC/Backend-Service"), git("/w", "https://github.com/a/b"), 2],
    ["a toplevel failure leaves only repo-less rules", "npm test", keyed("/w/backend"), git(down, "https://github.com/a/b"), 2],
    ["a remote failure leaves only repo-less rules", "npm test", keyed("a/b"), git("/w", down), 2],
    ["a repo rule alone with a failed lookup", "npm test", [keyed("a/b")[0]!], git(down, down), undefined],
  ])("%s", (_name, command, table, lookup, gib) => {
    expect(resolveWeight(command, "/w", table, lookup)).toBe(gib === undefined ? undefined : gib * GIB);
  });

  it("resolves 1 GiB as 1073741824", () => expect(resolveWeight("git push", "/w", [push], git(down, down))).toBe(1073741824));
});

describe("resolveWeight with a leading cd", () => {
  /** A lookup answering per directory: `dirs[d]` is `[toplevel, origin]`; an unlisted directory fails. */
  const byDir = (dirs: Record<string, [toplevel: string, origin: string]>): GitLookup => ({
    toplevel: (d) => { const hit = dirs[d]; if (!hit) throw down; return hit[0]; },
    origin: (d) => { const hit = dirs[d]; if (!hit) throw down; return hit[1]; },
  });
  const here = "git@github.com:acme/here.git";
  const there = "git@github.com:acme/there.git";
  const dirs = byDir({ "/w": ["/w", here], "/wt": ["/wt", there], "/w/sub": ["/w/sub", there], "/home/me/x": ["/home/me/x", there], "/w/with space": ["/w/with space", there] });
  const table: WeightRule[] = [{ pattern: "npm test", repo: "acme/there", gb: 8 }, { pattern: "npm test", repo: "acme/here", gb: 5 }, { pattern: "npm test", gb: 2 }];
  const home = "/home/me";

  // [name, command, expected GiB]: the cwd is /w (repo acme/here) and the table keys 8 GiB to acme/there, 5 to acme/here, 2 to neither.
  it.each<[string, string, number]>([
    ["an unquoted absolute directory", "cd /wt && npm test", 8],
    ["a double-quoted directory with a space", 'cd "/w/with space" && npm test', 8],
    ["a single-quoted directory with a space", "cd '/w/with space' && npm test", 8],
    ["a relative directory, resolved against the cwd", "cd sub && npm test", 8],
    ["a dot-dot relative directory", "cd ../wt && npm test", 8],
    ["~/x, expanded from the home argument", "cd ~/x && npm test", 8],
    ["a semicolon separator", "cd /wt; npm test", 8],
    ["no space before the separator", "cd /wt&& npm test", 8],
    ["leading whitespace", "  cd /wt && npm test", 8],
    ["a directory that is the cwd's own repo", "cd /w && npm test", 5],
    ["a directory git does not know falls to the repo-less rule", "cd /nowhere && npm test", 2],
    ["no cd, so the cwd's repo", "npm test", 5],
    ["a cd later in the command", "echo go && cd /wt && npm test", 5],
    ["a cd inside a subshell is not leading", "(cd /wt && npm test)", 5],
    ["cd -", "cd - && npm test", 5],
    ["a bare cd", "cd && npm test", 5],
    ["cd -- <dir>", "cd -- /wt && npm test", 5],
    ["cd -P <dir>", "cd -P /wt && npm test", 5],
    ["a variable", "cd $WT && npm test", 5],
    ["a variable in double quotes", 'cd "$WT" && npm test', 5],
    ["a glob", "cd /w* && npm test", 5],
    ["a backslash-escaped space", "cd /w/with\\ space && npm test", 5],
    ["a newline instead of the separator", "cd /wt\nnpm test", 5],
    ["|| instead of &&", "cd /wt || npm test", 5],
    ["a pipe instead of &&", "cd /wt | npm test", 5],
    ["~user", "cd ~other/x && npm test", 5],
    ["a quoted ~, which the shell does not expand: a relative directory git does not know", 'cd "~/x" && npm test', 2],
  ])("%s", (_name, command, gib) => {
    expect(resolveWeight(command, "/w", table, dirs, home)).toBe(gib * GIB);
  });

  it("falls back to the cwd for a cd with nothing after it", () => {
    expect(resolveWeight("cd /wt &&", "/w", [{ pattern: "cd", repo: "acme/here", gb: 7 }], dirs)).toBe(7 * GIB);
  });

  // The tail after the separator is scanned once however long it is: 100 000 spaces took about 9 s when the pattern backtracked over them (issue #347).
  it.each<[name: string, tail: string]>([
    ["spaces", " ".repeat(100_000)],
    ["tabs and newlines", "\t\n ".repeat(40_000)],
  ])("finds nothing after a cd whose tail is only %s, and does not backtrack over it", (_name, tail) => {
    const started = performance.now();
    expect(leadingCd(`cd /wt &&${tail}`, "/w")).toBeUndefined();
    expect(resolveWeight(`cd /wt ;${tail}`, "/w", [{ pattern: "cd", repo: "acme/here", gb: 7 }], dirs)).toBe(7 * GIB);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("reads the command after a long run of whitespace", () => {
    expect(leadingCd(`cd /wt &&${" ".repeat(100_000)}npm test  `, "/w")).toEqual({ dir: "/wt", rest: "npm test" });
  });

  it("falls back to the cwd for ~ when no home is given", () => {
    expect(resolveWeight("cd ~/x && npm test", "/w", table, dirs)).toBe(5 * GIB);
  });

  it("matches the cd target's origin and not the cwd's", () => {
    expect(resolveWeight("cd /wt && npm test", "/w", [{ pattern: "npm test", repo: "acme/there", gb: 8 }], dirs)).toBe(8 * GIB);
    expect(resolveWeight("cd /wt && npm test", "/w", [{ pattern: "npm test", repo: "acme/here", gb: 8 }], dirs)).toBeUndefined();
  });

  it("matches the cwd's origin and not the cd target's when there is no cd", () => {
    expect(resolveWeight("npm test", "/w", [{ pattern: "npm test", repo: "acme/here", gb: 8 }], dirs)).toBe(8 * GIB);
    expect(resolveWeight("npm test", "/wt", [{ pattern: "npm test", repo: "acme/here", gb: 8 }], dirs)).toBeUndefined();
  });

  it("matches an absolute-path repo rule against the cd target's toplevel", () => {
    expect(resolveWeight("cd /wt && npm test", "/w", [{ pattern: "npm test", repo: "/wt", gb: 8 }], dirs)).toBe(8 * GIB);
    expect(resolveWeight("cd /wt && npm test", "/w", [{ pattern: "npm test", repo: "/w", gb: 8 }], dirs)).toBeUndefined();
  });

  it("matches an anchored pattern against the text after the cd clause", () => {
    expect(resolveWeight("cd /wt && scripts/ci", "/w", [{ pattern: "^scripts/ci", gb: 6 }], dirs)).toBe(6 * GIB);
    expect(resolveWeight("cd /wt;   scripts/ci --fast  ", "/w", [{ pattern: "^scripts/ci", gb: 6 }], dirs)).toBe(6 * GIB);
  });

  it("still matches a pattern that spans the cd clause, against the whole command", () => {
    expect(resolveWeight("cd /wt && scripts/ci", "/w", [{ pattern: "^cd /wt && scripts", gb: 6 }], dirs)).toBe(6 * GIB);
  });

  it("does not match an anchored pattern past a cd that is not leading, or when there is no cd", () => {
    expect(resolveWeight("scripts/ci", "/w", [{ pattern: "^scripts/ci", gb: 6 }], dirs)).toBe(6 * GIB);
    expect(resolveWeight("echo && cd /wt && scripts/ci", "/w", [{ pattern: "^scripts/ci", gb: 6 }], dirs)).toBeUndefined();
    expect(resolveWeight("cd - && scripts/ci", "/w", [{ pattern: "^scripts/ci", gb: 6 }], dirs)).toBeUndefined();
  });
});

describe("loadWeightTable", () => {
  let tmp: string;
  let warnings: string[];
  const warn = (l: string): void => void warnings.push(l);
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-weights-"));
    warnings = [];
  });
  afterEach(() => rmSync(tmp, { recursive: true, force: true }));
  const file = (text: string): NodeJS.ProcessEnv => {
    writeFileSync(join(tmp, "w.json"), text);
    return { CO_LEASE_WEIGHTS_FILE: join(tmp, "w.json") };
  };

  it("reads the rules of CO_LEASE_WEIGHTS_FILE", () => {
    expect(loadWeightTable(file('[{"pattern":"p","gb":2}]'), warn)).toEqual([{ pattern: "p", gb: 2 }]);
    expect(warnings).toEqual([]);
  });
  it("reads weights.json in the lease directory by default", () => {
    writeFileSync(join(tmp, "weights.json"), '[{"pattern":"p","gb":2}]');
    expect(loadWeightTable({ CO_LEASE_DIR: tmp }, warn)).toHaveLength(1);
  });
  it("is silent for a missing file", () => {
    expect(loadWeightTable({ CO_LEASE_DIR: tmp }, warn)).toEqual([]);
    expect(loadWeightTable({ CO_LEASE_WEIGHTS_FILE: join(tmp, "none.json") }, warn)).toEqual([]);
    expect(warnings).toEqual([]);
  });
  it.each([
    ["malformed JSON", "{nope"],
    ["not an array", '{"pattern":"p","gb":1}'],
  ])("warns once for %s and returns no rules", (_n, text) => {
    expect(loadWeightTable(file(text), warn)).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
  it("warns once for any number of bad entries and keeps the good ones", () => {
    const text = JSON.stringify([{ pattern: "(", gb: 1 }, { pattern: "a", gb: 0 }, { pattern: "b" }, 5, { pattern: "ok", gb: 1 }]);
    expect(loadWeightTable(file(text), warn)).toEqual([{ pattern: "ok", gb: 1 }]);
    expect(warnings).toHaveLength(1);
  });
  it("warns once for an unreadable file", () => {
    expect(loadWeightTable({ CO_LEASE_WEIGHTS_FILE: tmp }, warn)).toEqual([]);
    expect(warnings).toHaveLength(1);
  });
  it.each<[string, () => void]>([
    ["a symlink", () => (writeFileSync(join(tmp, "elsewhere"), '[{"pattern":"p","gb":2}]'), symlinkSync(join(tmp, "elsewhere"), join(tmp, "weights.json")))],
    ["a directory", () => mkdirSync(join(tmp, "weights.json"))],
    ["another user's file", () => {
      writeFileSync(join(tmp, "weights.json"), '[{"pattern":"p","gb":2}]');
      vi.spyOn(process as Required<NodeJS.Process>, "getuid").mockReturnValue(statSync(tmp).uid + 1);
    }],
  ])("warns once and reads no rules when weights.json in the lease directory is %s", (_n, plant) => {
    plant();
    expect(loadWeightTable({ CO_LEASE_DIR: tmp }, warn)).toEqual([]);
    vi.restoreAllMocks();
    expect(warnings).toEqual([expect.stringContaining("weights.json")]);
  });
  it("weightFor loads and resolves", () => {
    expect(weightFor("git push", "/w", file('[{"pattern":"push","gb":4}]'), warn)).toBe(4 * GIB);
    expect(weightFor("make", "/w", file('[{"pattern":"push","gb":4}]'), warn)).toBeUndefined();
  });
});
