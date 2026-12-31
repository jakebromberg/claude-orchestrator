/**
 * Hook mode for `claude-orchestrator-lease`: a Claude Code `PreToolUse` /
 * `PostToolUse` / `PostToolUseFailure` hook on `Bash` that decides whether a
 * command is heavy. `PreToolUse` takes a lease slot for a heavy command (waiting up to 450 s) as a detached holder
 * of the Claude Code process (`CO_LEASE_SESSION_PID`) and lets the command run unchanged; the Post events release it
 * by id. When no slot frees within the 450 s and heavy-queue is an executable file at its path, the hook rewrites the
 * command once, to `heavy-queue run --label … --shell '<command>'` as a background call, since the queue waits with no
 * cap and returns the command's own exit code; every other refusal, and a missing heavy-queue, is a deny. Apart from
 * that reroute the hook never rewrites a command and never fails a call: any error prints nothing and exits 0.
 *
 * The matcher has three rules and errs toward heavy: a miss runs a heavy command unleased, a false match costs only a
 * wait. (1) Text that contains `cli-lease.js` or `claude-orchestrator-lease` anywhere is not heavy, so the hook never
 * takes a slot for a command whose text names the CLI; the trade is that a command which only mentions the CLI runs
 * unleased. A CLI reached indirectly (an `npm test` script that wraps its runner) is not seen.
 * (2) Otherwise the command is tokenized in a single linear pass that tracks single/double/ANSI-C quotes, comments,
 * heredocs, arithmetic/parameter expansions and command substitutions (`$(...)` and backticks), so words inside
 * quoted arguments, heredoc bodies or comments are ignored (except heredocs fed to `sh`/`bash`/`zsh`). Each segment
 * strips leading assignments, prefix words and wrappers (`env`, `time`, `nice`, `timeout`, `taskpolicy`), unwraps
 * shell `-c` scripts and `git rebase -x/--exec` commands, and matches against anchored heavy patterns while excluding
 * light informational/dry-run invocations. `git push` is never heavy (owner rule, 2026-12-09): no hook, flag or repo
 * condition makes it so, and the matcher reads nothing from disk for it. A chain that holds a push and a separately heavy
 * segment is heavy because of that segment. `git bisect run` is heavy, and `git rebase -x/--exec` is as heavy as its command.
 *
 * (3) A heavy segment that the machine's light rules (`light.json`, `lease-weights.ts`) cover whole takes no slot. In doubt (an uncovered segment, a
 * simulator run, a directory change the hook cannot follow, a bad file) the command stays heavy.
 *
 * While the owner's halt is in force (`halt.ts`) no heavy command waits here: it is rerouted to the queue at once, background calls included, and a
 * halt that begins during a wait ends it at the next poll. Light rules do not apply during a halt, in either hook.
 *
 * A heavy command that runs tests or apps on an iOS simulator also takes the simulator slot (`isSimulatorHookCommand`, same two rules):
 * `xcodebuild` with a `test` or `test-without-building` action and a destination that names an iOS simulator (or a bare `id=`, taken as
 * one) or `-sdk iphonesimulator`, a repo's iOS test wrapper script (`scripts/ios-unit-tests.sh`), or `simctl boot`; a `platform=macOS` destination is not one.
 */

import { accessSync, constants, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./atomic-write.js";
import { readHalt } from "./halt.js";
import { readRegularFile } from "./lease-dir.js";
import { acquireLease, defaultLeaseOptions, DETACHED_TTL_MAX_MS, isPid, leaseStatus, releaseHolder, type LeaseOptions } from "./lease.js";
import { formatAdmitted, formatHalted, formatRefusal } from "./lease-messages.js";
import { leadingCd, loadLightRules, repoMatcher, weightFor } from "./lease-weights.js";
import { leaseDirectory } from "./memory-pressure.js";
import { shellQuote } from "./shell-quote.js";

/**
 * Package-manager options before the subcommand: valued options take a separate argument, and any other option stands
 * alone or is `--name=value`. A value never starts with `-`, so each token has at most one reading that continues the
 * match, and a failed match stays linear.
 */
const PKG_OPTIONS = "(?: (?:(?:--prefix|-C|--workspace|-w|--package|-p|--cwd|--filter|-F) (?:'[^']*'|\"[^\"]*\"|[^\\s'\"-]\\S*)|-[\\w-]+(?:=\\S*)?))*";

/** Between the words of a pre-filter entry: whitespace as JSON writes it (`\t`, `\n`), or a quote or continuation run. */
const GAP = "([^A-Za-z0-9]|\\\\[tnr])+";
/** What may follow a command word in the hook JSON: the pre-filter's counterpart of the matcher's `(?![\w./-])`. */
const END = "([^A-Za-z0-9_./-]|$)";

/** A repo's own iOS test wrapper script, alone or run by a shell. */
const IOS_TEST_SCRIPT = "(?:(?:ba|z)?sh )?scripts/ios-unit-tests\\.sh";
const SIMCTL_BOOT = "(?:xcrun )?simctl boot";

/**
 * `[word, pattern]`: `word` is an ERE found in every command `pattern` matches; the printed shell pre-filter greps the hook
 * JSON for it. A space in a word stands for any whitespace or quote run, since JSON writes a tab as `\t` and a continuation as `\\\n`.
 */
const DEFAULT_PATTERNS: readonly (readonly [word: string, pattern: string])[] = [
  ["npm", `npm${PKG_OPTIONS} (?:ci|install|i|test|t)`],
  ["npm", `npm${PKG_OPTIONS} run (?:test|build|typecheck|lint|ci)[\\w:-]*`],
  ["npx", `npx${PKG_OPTIONS} (?:vitest|jest|tsc|playwright)`],
  ["pnpm", `pnpm${PKG_OPTIONS} (?:install|i|test|t|build|typecheck|lint|ci)`],
  ["pnpm", `pnpm${PKG_OPTIONS} run (?:test|build|typecheck|lint|ci)[\\w:-]*`],
  ["pnpm", `pnpm${PKG_OPTIONS} exec (?:vitest|jest|tsc|playwright)`],
  ["yarn", `yarn${PKG_OPTIONS} (?:install|test|build|typecheck|lint|ci)`],
  ["yarn", `yarn${PKG_OPTIONS} run (?:test|build|typecheck|lint|ci)[\\w:-]*`],
  ["bun", `bun${PKG_OPTIONS} (?:install|i|test|build)`],
  ["bun", `bun${PKG_OPTIONS} run (?:test|build|typecheck|lint|ci)[\\w:-]*`],
  [`turbo${END}`, "turbo (?:run )?(?:test|build|typecheck|lint|ci)[\\w:-]*"],
  [`nx${END}`, "nx (?:run|run-many|affected|test|build|lint|typecheck)[\\w:-]*"],
  [`vitest${END}`, "vitest"],
  [`jest${END}`, "jest"],
  [`tsc${END}`, "tsc"],
  [`node --test${END}`, "node --test"],
  [`pytest${END}`, "pytest"],
  ["uv run", "uv run (?:\\S+ )*(?:pytest|mypy)"],
  [`mypy${END}`, "mypy"],
  ["python3? -m (pytest|mypy|pip)", "python3? -m (?:pytest|mypy|pip install)"],
  ["pip3? install", "pip3? install"],
  ["uv (sync|pip)", "uv (?:sync|pip install)"],
  ["xcodebuild", "(?:xcrun )?xcodebuild"],
  [`scripts/ios-unit-tests\\.sh${END}`, IOS_TEST_SCRIPT],
  [`simctl boot${END}`, SIMCTL_BOOT],
  ["swift (build|test|package)", "(?:xcrun )?swift (?:build|test|package (?:resolve|update|build))"],
  ["cargo (build|test|check|clippy|nextest|run)", "cargo (?:build|test|check|clippy|nextest|run)"],
  [`gradlew${END}`, "gradlew"],
  ["go (build|test|vet)", "go (?:build|test|vet)"],
  ["deno test", "deno test"],
  [`make${END}`, "make"],
  ["cmake.*--build", "cmake (?:\\S+ )*--build"],
  [`ninja${END}`, "ninja"],
  ["bazel (build|test)", "bazel (?:build|test)"],
  ["docker (build|buildx|compose)", "docker (?:build|buildx build|compose (?:\\S+ )*build)"],
  ["pre-commit run", "pre-commit run"],
  ["scripts/test", "scripts/test[\\w-]*\\.sh"],
  [`scripts/ci${END}`, "scripts/ci"],
];

/** Extra pre-filter words for commands classified structurally (`git bisect run`, `git rebase -x`); `git push` is never heavy, so it has no word. */
const EXTRA_PREFILTER_WORDS: readonly string[] = [
  "git.*(bisect|rebase)",
];

const CLI = /cli-lease\.js|claude-orchestrator-lease|cli-heavy-queue\.js|claude-orchestrator-heavy-queue/;
/** Text that names heavy-queue's `run`; not heavy only while the file at the heavy-queue path is the front-end shim. */
const HEAVY_QUEUE_RUN = /(?:^|[\s/])heavy-queue\s+run(?:\s|$)/;
const shimMarker = "cli-heavy-queue.js";
const defaultHeavyQueuePath = (): string => path.join(homedir(), ".local/share/heavy-queue/heavy-queue");

/** Whether the file at `file` is the sh shim for `cli-heavy-queue.js`; a missing or non-regular file is not. */
function isHeavyQueueShim(file: string): boolean {
  try {
    return readRegularFile(file).includes(shimMarker);
  } catch {
    return false;
  }
}

/** Leading words after which the command still follows. */
const PREFIX_WORDS = new Set(["if", "elif", "while", "until", "then", "do", "else", "!", "nohup", "exec", "command"]);
/** Wrappers that skip option tokens before the operand (`timeout` also a duration); the pattern is the options that take a separate argument. */
const WRAPPERS = new Map([["time", /^$/], ["env", /^-[uC]$/], ["nice", /^-n$/], ["timeout", /^-[ks]$/], ["taskpolicy", /^-[tldgcp]$/]]);
/** Maximum nesting depth when unwrapping `sh -c`, shell heredocs, or `git rebase -x`. */
const MAX_UNWRAP_DEPTH = 8;

const isRegex = (source: string): boolean => {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
};

interface ShellToken {
  /** Unquoted text of the token. */
  value: string;
}

interface ParsedSegment {
  tokens: ShellToken[];
  /** Heredoc bodies attached to this segment (recorded only when the segment may execute them as shell input). */
  shellHeredocs: string[];
}

interface PendingHeredoc {
  delimiter: string;
  stripTabs: boolean;
  segment: ParsedSegment;
}

interface TokenizerFrame {
  kind: "top" | "cmdsub" | "backtick";
  parenDepth: number;
  segment: ParsedSegment;
  curVal: string;
  hasToken: boolean;
  inSingle: boolean;
  inDouble: boolean;
  inAnsiC: boolean;
  expectHeredocDelim: { stripTabs: boolean } | null;
  pendingHeredocs: PendingHeredoc[];
}

const makeFrame = (kind: TokenizerFrame["kind"]): TokenizerFrame => ({
  kind,
  parenDepth: 0,
  segment: { tokens: [], shellHeredocs: [] },
  curVal: "",
  hasToken: false,
  inSingle: false,
  inDouble: false,
  inAnsiC: false,
  expectHeredocDelim: null,
  pendingHeredocs: [],
});

const SHELL_BASENAME = /^(?:ba|z)?sh$/;

/** Returns the index of the first command token after leading assignments, prefix words, and wrappers (`env`, `time`, `nice`, `timeout`, `taskpolicy`), or `-1` if none. */
function commandWordIndex(tokens: readonly ShellToken[]): number {
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!.value;
    if (!w) continue;
    if (/^[A-Za-z_]\w*=/.test(w)) continue;
    if (PREFIX_WORDS.has(w)) continue;
    const program = w.slice(w.lastIndexOf("/") + 1);
    const wrapper = WRAPPERS.get(program);
    if (wrapper) {
      let j = i + 1;
      while (j < tokens.length && tokens[j]!.value.startsWith("-")) j += wrapper.test(tokens[j]!.value) ? 2 : 1;
      i = program === "timeout" ? j : j - 1; // `timeout` also takes a duration
      continue;
    }
    return i;
  }
  return -1;
}

/** Whether the segment's tokens could be invoking a POSIX shell that reads commands from stdin (e.g. `sh <<'EOF'`, `timeout 60 bash -s <<'EOF'`). */
function mayExecuteShellHeredoc(tokens: readonly ShellToken[]): boolean {
  const idx = commandWordIndex(tokens);
  if (idx < 0) return false;
  const w = tokens[idx]!.value;
  return SHELL_BASENAME.test(w.slice(w.lastIndexOf("/") + 1));
}

/**
 * Single-pass O(n) shell tokenizer using an explicit frame stack (never recurses on the JS call stack).
 * Tracks single quotes, double quotes, ANSI-C `$'...'` quotes, `#` comments, `<<`/`<<-` heredocs,
 * `$((...))` arithmetic expansions, `${...}` parameter expansions, and `$(...)`/backtick command substitutions.
 */
function tokenizeShell(command: string): ParsedSegment[] {
  const out: ParsedSegment[] = [];
  const stack: TokenizerFrame[] = [makeFrame("top")];
  const n = command.length;
  let i = 0;

  const flushToken = (f: TokenizerFrame): void => {
    if (!f.hasToken) return;
    if (f.expectHeredocDelim) {
      f.pendingHeredocs.push({
        delimiter: f.curVal,
        stripTabs: f.expectHeredocDelim.stripTabs,
        segment: f.segment,
      });
      f.expectHeredocDelim = null;
    } else {
      f.segment.tokens.push({ value: f.curVal });
    }
    f.curVal = "";
    f.hasToken = false;
  };

  const flushSegment = (f: TokenizerFrame): void => {
    flushToken(f);
    if (f.segment.tokens.length > 0 || f.segment.shellHeredocs.length > 0) {
      out.push(f.segment);
      f.segment = { tokens: [], shellHeredocs: [] };
    }
    f.expectHeredocDelim = null;
  };

  const consumeHeredocs = (f: TokenizerFrame): void => {
    if (f.pendingHeredocs.length === 0) return;
    const queue = f.pendingHeredocs;
    f.pendingHeredocs = [];
    for (const hd of queue) {
      const keep = mayExecuteShellHeredoc(hd.segment.tokens);
      const bodyStart = i;
      let bodyEnd = i;
      while (i < n) {
        const lineStart = i;
        let lineEnd = command.indexOf("\n", i);
        if (lineEnd < 0) lineEnd = n;
        let line = command.slice(lineStart, lineEnd);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        const cmp = hd.stripTabs ? line.replace(/^\t+/, "") : line;
        i = lineEnd < n ? lineEnd + 1 : n;
        if (cmp === hd.delimiter) {
          bodyEnd = lineStart;
          break;
        }
        bodyEnd = i;
      }
      if (keep && bodyEnd > bodyStart) hd.segment.shellHeredocs.push(command.slice(bodyStart, bodyEnd));
    }
  };

  const scanArithmetic = (f: TokenizerFrame): void => {
    // Assumes command.slice(i, i + 3) === "$(("
    f.hasToken = true;
    const start = i;
    i += 3;
    let depth = 2;
    while (i < n && depth > 0) {
      const c = command[i]!;
      if (c === "\\" && i + 1 < n) {
        i += 2;
      } else if (c === "(") {
        depth++;
        i++;
      } else if (c === ")") {
        depth--;
        i++;
      } else {
        i++;
      }
    }
    f.curVal += command.slice(start, i);
  };

  const scanParamExpansion = (f: TokenizerFrame, inDoubleQuote = false): void => {
    // Assumes command.slice(i, i + 2) === "${"
    f.hasToken = true;
    const start = i;
    i += 2;
    let depth = 1;
    let sq = false;
    let dq = false;
    while (i < n && depth > 0) {
      const c = command[i]!;
      if (sq) {
        if (c === "'") sq = false;
        i++;
      } else if (c === "\\" && i + 1 < n) {
        i += 2;
      } else if (dq) {
        if (c === '"') dq = false;
        i++;
      } else if (c === "'" && !inDoubleQuote) {
        sq = true;
        i++;
      } else if (c === '"') {
        dq = true;
        i++;
      } else if (c === "{") {
        depth++;
        i++;
      } else if (c === "}") {
        depth--;
        i++;
      } else {
        i++;
      }
    }
    f.curVal += command.slice(start, i);
  };

  while (i < n) {
    const f = stack[stack.length - 1]!;
    const ch = command[i]!;

    if (f.inSingle) {
      if (ch === "'") {
        f.inSingle = false;
        i++;
      } else {
        f.curVal += ch;
        i++;
      }
      continue;
    }

    if (f.inAnsiC) {
      if (ch === "\\" && i + 1 < n) {
        f.curVal += command[i + 1]!;
        i += 2;
      } else if (ch === "'") {
        f.inAnsiC = false;
        i++;
      } else {
        f.curVal += ch;
        i++;
      }
      continue;
    }

    if (f.inDouble) {
      if (ch === "\\" && i + 1 < n) {
        const next = command[i + 1]!;
        if (next === "\n") {
          i += 2;
        } else if (next === '"' || next === "\\" || next === "$" || next === "`") {
          f.curVal += next;
          i += 2;
        } else {
          f.curVal += "\\" + next;
          i += 2;
        }
      } else if (ch === '"') {
        f.inDouble = false;
        i++;
      } else if (ch === "$" && command[i + 1] === "(") {
        if (command[i + 2] === "(") {
          scanArithmetic(f);
        } else {
          f.curVal += "$(";
          stack.push(makeFrame("cmdsub"));
          i += 2;
        }
      } else if (ch === "$" && command[i + 1] === "{") {
        scanParamExpansion(f, true);
      } else if (ch === "`") {
        f.curVal += "`";
        stack.push(makeFrame("backtick"));
        i++;
      } else {
        f.curVal += ch;
        i++;
      }
      continue;
    }

    // Unquoted mode
    if (f.kind === "cmdsub" && ch === ")" && f.parenDepth === 0) {
      flushSegment(f);
      stack.pop();
      const parent = stack[stack.length - 1]!;
      parent.curVal += ")";
      i++;
      continue;
    }
    if (f.kind === "backtick" && ch === "`") {
      flushSegment(f);
      stack.pop();
      const parent = stack[stack.length - 1]!;
      parent.curVal += "`";
      i++;
      continue;
    }

    if (ch === "\\" && command[i + 1] === "\n") {
      i += 2;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      f.hasToken = true;
      f.curVal += command[i + 1]!;
      i += 2;
      continue;
    }

    if (ch === "#" && !f.hasToken) {
      const nl = command.indexOf("\n", i);
      i = nl < 0 ? n : nl;
      continue;
    }

    if (ch === "\n") {
      flushSegment(f);
      i++;
      consumeHeredocs(f);
      continue;
    }

    if (ch === " " || ch === "\t" || ch === "\r") {
      flushToken(f);
      i++;
      continue;
    }

    if (ch === "<" && command[i + 1] === "<") {
      flushToken(f);
      if (command[i + 2] === "<") {
        // Here-string (`<<<`), not a heredoc.
        i += 3;
        continue;
      }
      const stripTabs = command[i + 2] === "-";
      i += stripTabs ? 3 : 2;
      f.expectHeredocDelim = { stripTabs };
      continue;
    }

    // Redirects like `2>&1`, `>&2`, `<&0` must not split on `&`.
    if ((ch === ">" || ch === "<") && command[i + 1] === "&") {
      flushToken(f);
      i += 2;
      continue;
    }

    if (ch === ";" || ch === "&" || ch === "|" || ch === "(" || ch === ")" || ch === "{" || ch === "}") {
      if (f.kind === "cmdsub") {
        if (ch === "(") f.parenDepth++;
        else if (ch === ")" && f.parenDepth > 0) f.parenDepth--;
      }
      flushSegment(f);
      i++;
      continue;
    }

    if (ch === "'") {
      f.hasToken = true;
      f.inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      f.hasToken = true;
      f.inDouble = true;
      i++;
      continue;
    }
    if (ch === "$" && command[i + 1] === "'") {
      f.hasToken = true;
      f.inAnsiC = true;
      i += 2;
      continue;
    }
    if (ch === "$" && command[i + 1] === "(") {
      if (command[i + 2] === "(") {
        scanArithmetic(f);
      } else {
        f.hasToken = true;
        f.curVal += "$(";
        stack.push(makeFrame("cmdsub"));
        i += 2;
      }
      continue;
    }
    if (ch === "$" && command[i + 1] === "{") {
      scanParamExpansion(f);
      continue;
    }
    if (ch === "`") {
      f.hasToken = true;
      f.curVal += "`";
      stack.push(makeFrame("backtick"));
      i++;
      continue;
    }

    f.hasToken = true;
    f.curVal += ch;
    i++;
  }

  while (stack.length > 0) {
    const f = stack.pop()!;
    flushSegment(f);
  }
  return out;
}

/** Git global options that consume the next token as their value when not using `=` or attached short form. */
const GIT_VALUED_GLOBAL_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env"]);

interface ParsedGitInvocation {
  subcommand: string;
  subArgs: string[];
}

/** Parses a `git` invocation's global options and subcommand from `args` (the tokens after `git`). */
function parseGitInvocation(args: readonly string[]): ParsedGitInvocation | undefined {
  let i = 0;
  while (i < args.length) {
    const tok = args[i]!;
    if (tok === "--") return undefined;
    if (GIT_VALUED_GLOBAL_OPTS.has(tok)) {
      if (i + 1 >= args.length) return undefined;
      i += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      i++;
      continue;
    }
    return { subcommand: tok, subArgs: args.slice(i + 1) };
  }
  return undefined;
}

const UNIVERSAL_LIGHT_FLAGS = new Set(["--help", "-h", "--version", "-V"]);
const XCODEBUILD_LIGHT_FLAGS = new Set([
  "-version", "-list", "-showsdks", "-showBuildSettings", "-showdestinations",
  "-checkFirstLaunchStatus", "-usage", "-help",
]);
const MAKE_LIGHT_FLAGS = new Set(["-n", "--just-print", "--dry-run", "--recon", "-v"]);
const GRADLE_LIGHT_FLAGS = new Set(["-v", "--status", "--stop"]);
const GRADLE_LIGHT_TASKS = new Set(["help", "tasks", "projects"]);
const PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_INSTALL_SUBS = new Set(["install", "ci", "i"]);

/** Tokens before `--`, stopping option/flag inspection at `--`. */
function beforeDoubleDash(args: readonly string[]): string[] {
  const idx = args.indexOf("--");
  return idx < 0 ? [...args] : args.slice(0, idx);
}

/** Whether a default-pattern match is actually a light informational, help, or dry-run invocation. */
function isLightDefaultInvocation(cmdBase: string, args: readonly string[]): boolean {
  const pre = beforeDoubleDash(args);
  if (pre.some((a) => UNIVERSAL_LIGHT_FLAGS.has(a))) return true;

  const effectiveBase = cmdBase === "xcrun" && args[0] ? args[0].slice(args[0].lastIndexOf("/") + 1) : cmdBase;
  const effectiveArgs = cmdBase === "xcrun" && args[0] ? args.slice(1) : args;
  const effectivePre = beforeDoubleDash(effectiveArgs);

  if (effectiveBase === "xcodebuild") {
    return effectivePre.some((a) => XCODEBUILD_LIGHT_FLAGS.has(a));
  }
  if (effectiveBase === "make") {
    if (effectivePre.some((a) => MAKE_LIGHT_FLAGS.has(a))) return true;
    const targets = effectivePre.filter((a) => !a.startsWith("-") && !/^[A-Za-z_]\w*=/.test(a));
    if (targets.length > 0 && targets.every((t) => t === "help")) return true;
  }
  if (effectiveBase === "gradlew") {
    if (effectivePre.some((a) => GRADLE_LIGHT_FLAGS.has(a))) return true;
    const tasks = effectivePre.filter((a) => !a.startsWith("-"));
    if (tasks.length > 0 && tasks.every((t) => GRADLE_LIGHT_TASKS.has(t))) return true;
  }
  if (effectiveBase === "pytest" || (effectiveBase === "uv" && effectivePre.includes("pytest")) || (/^python3?$/.test(effectiveBase) && effectivePre.includes("pytest"))) {
    if (effectivePre.some((a) => a === "--collect-only" || a === "--co")) return true;
  }
  if (effectiveBase === "swift" && effectivePre[0] === "test") {
    if (effectivePre.some((a) => a === "--list-tests" || a === "-l")) return true;
  }
  if (PKG_MANAGERS.has(effectiveBase)) {
    const sub = effectivePre.find((a) => !a.startsWith("-"));
    if (sub && PKG_INSTALL_SUBS.has(sub) && effectivePre.includes("--dry-run")) return true;
  }
  return false;
}

/**
 * Whether `command` is heavy: it does not mention this CLI (`cli-lease.js`, `claude-orchestrator-lease` or the
 * heavy-queue front end's names), nor `heavy-queue run` while `heavyQueueShim()` says the shim is installed, and a
 * parsed command segment matches a default rule, a git rule (`git bisect run`, or `git rebase -x/--exec` running a heavy
 * command), or an `extraPatterns` regex. `git push` is never heavy (owner rule, 2026-12-09). `isLight` is asked about the
 * text of each segment a default rule or an extra pattern matched, from its command word, and true makes that segment not heavy.
 */
export function isHeavyCommand(
  command: string,
  extraPatterns: readonly string[] = [],
  heavyQueueShim: () => boolean = () => false,
  isLight: (segment: string) => boolean = () => false,
): boolean {
  if (namesLeaseCli(command, heavyQueueShim)) return false;
  const defaultRe = new RegExp(`(?:${DEFAULT_PATTERNS.map(([, p]) => `(?:${p})`).join("|")})(?![\\w./-])`, "y");
  const validExtras = extraPatterns.filter(isRegex);
  const extraRe = validExtras.length > 0 ? new RegExp(`(?:${validExtras.map((p) => `(?:${p})`).join("|")})(?![\\w./-])`, "y") : undefined;

  const checkText = (src: string, depth: number): boolean =>
    anySegment(
      src,
      (tokens, text, from) => {
        const cmdWord = tokens[0]!.value;
        const cmdBase = cmdWord.slice(cmdWord.lastIndexOf("/") + 1);
        const args = tokens.slice(1).map((t) => t.value);

        if (from === cmdWord.lastIndexOf("/") + 1 && cmdBase === "git") {
          if (isHeavyGit(args, (nested) => depth < MAX_UNWRAP_DEPTH && checkText(nested, depth + 1))) {
            return true;
          }
        }

        defaultRe.lastIndex = from;
        if (defaultRe.test(text)) {
          return !isLightDefaultInvocation(cmdBase, args) && !isLight(text.slice(from));
        }
        if (extraRe) {
          extraRe.lastIndex = from;
          if (extraRe.test(text)) return !isLight(text.slice(from));
        }
        return false;
      },
      depth,
    );

  return checkText(command, 0);
}

/**
 * Classifies a `git` invocation: `bisect run` and `rebase -x/--exec`. Any other subcommand is light, `push` included:
 * git push is never heavy (owner rule, 2026-12-09); do not reintroduce a pre-push or any other condition. A pre-push
 * hook exists in every repo that installs a cheap guard hook, so a hook-existence or hook-content test made nearly every push wait.
 */
function isHeavyGit(
  args: readonly string[],
  classifyNested: (cmd: string) => boolean,
): boolean {
  const parsed = parseGitInvocation(args);
  if (!parsed) return false;
  const pre = beforeDoubleDash(parsed.subArgs);

  if (parsed.subcommand === "bisect") {
    const actionIdx = pre.findIndex((a) => !a.startsWith("-"));
    if (actionIdx < 0) return false;
    if (pre.slice(0, actionIdx).some((a) => a === "--help" || a === "-h")) return false;
    if (pre[actionIdx] !== "run") return false;
    const runArg = pre[actionIdx + 1];
    return runArg !== undefined && runArg !== "--help" && runArg !== "-h";
  }

  if (parsed.subcommand === "rebase") {
    if (pre.some((a) => a === "--help" || a === "-h")) return false;
    for (let i = 0; i < pre.length; i++) {
      const a = pre[i]!;
      let execCmd: string | undefined;
      if (a === "-x" || a === "--exec" || /^-[a-zA-Z]+x$/.test(a)) {
        execCmd = pre[i + 1];
        i++;
      } else if (a.startsWith("--exec=")) {
        execCmd = a.slice("--exec=".length);
      } else if (a.startsWith("-x") && a.length > 2) {
        execCmd = a.slice(2);
      }
      if (execCmd !== undefined && classifyNested(execCmd)) return true;
    }
    return false;
  }

  return false;
}

/** Whether `command` mentions this CLI, or `heavy-queue run` while `heavyQueueShim()` says the shim is installed: such a command takes no slot from the hook, since the CLI takes its own. */
const namesLeaseCli = (command: string, heavyQueueShim: () => boolean): boolean => CLI.test(command) || (HEAVY_QUEUE_RUN.test(command) && heavyQueueShim());

/** Tests a segment's stripped tokens and normalized text from the command word at `from`. */
type SegmentMatch = (tokens: readonly ShellToken[], text: string, from: number) => boolean;

/** Whether `matches` accepts any executable segment of `command` (including unwrapped `sh -c` scripts and shell heredocs). */
function anySegment(command: string, matches: SegmentMatch, depth = 0): boolean {
  const segments = tokenizeShell(command);
  for (const seg of segments) {
    if (segmentMatches(seg.tokens, matches, depth)) return true;
    if (depth < MAX_UNWRAP_DEPTH) {
      for (const body of seg.shellHeredocs) {
        if (anySegment(body, matches, depth + 1)) return true;
      }
    }
  }
  return false;
}

const SIMULATOR_COMMANDS = new RegExp(`(?:${IOS_TEST_SCRIPT}|${SIMCTL_BOOT})(?![\\w./-])`, "y");
const XCODEBUILD = /(?:xcrun )?xcodebuild(?= |$)/y;
/** The longest destination value read, so a run of `-destination` words costs a bounded slice each. */
const DESTINATION_MAX = 200;

/** Whether some `-destination` value of `args` names an iOS simulator (`iOS Simulator` anywhere in it, or a bare `id=` first) and no `platform=macOS`. A quoted value ends at its quote; an unquoted one at the next option, since an argv joined with spaces has lost its quotes. */
function destinationNamesSimulator(args: string): boolean {
  for (const m of args.matchAll(/ -destination(?=[= ])/g)) {
    const from = m.index + m[0].length + 1;
    const raw = args.slice(from, from + DESTINATION_MAX);
    const quote = /^['"]/.exec(raw)?.[0];
    const end = quote ? raw.indexOf(quote, 1) : raw.search(/ -[A-Za-z]/);
    const value = raw.slice(quote ? 1 : 0, end < 0 ? undefined : end);
    if (/platform=macOS/i.test(value)) continue;
    // A value that is a shell variable cannot be read, so it counts as a simulator (the rule errs toward a match).
    if (/OS[\s\\]+Simulator/i.test(value) || value.startsWith("id=") || value.startsWith("$")) return true;
  }
  return false;
}

/** The options of `xcodebuild` that take a value in the next word, which is never the action even when it reads `test`. */
const VALUED_OPTIONS = new Set(["-scheme", "-project", "-workspace", "-configuration", "-target", "-testPlan", "-sdk", "-arch", "-toolchain", "-xcconfig", "-derivedDataPath", "-resultBundlePath", "-xctestrun", "-destination", "-destination-timeout", "-clonedSourcePackagesDirPath", "-jobs", "-testLanguage", "-testRegion"]);

/** Whether a word of `args` that no option takes as its value is `test` or `test-without-building`. */
function hasTestAction(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const word = args[i]!;
    if (VALUED_OPTIONS.has(word)) i++;
    else if (word === "test" || word === "test-without-building") return true;
  }
  return false;
}

/** Whether the arguments after `xcodebuild` run tests on a simulator: a `test` or `test-without-building` action, and a simulator destination or `-sdk iphonesimulator`. */
function xcodebuildOnSimulator(tokens: readonly ShellToken[], rawArgs: string): boolean {
  const values = tokens.map((t) => t.value);
  if (!hasTestAction(values)) return false;
  for (let i = 0; i < values.length; i++) {
    const w = values[i]!;
    if (w === "-sdk" && values[i + 1] === "iphonesimulator") return true;
    if (w === "-sdk=iphonesimulator") return true;
    if (w === "-destination" && values[i + 1] !== undefined) {
      const v = values[i + 1]!;
      if (!/platform=macOS/i.test(v) && (/OS[\s\\]+Simulator/i.test(v) || v.startsWith("id=") || v.startsWith("$"))) return true;
    }
    if (w.startsWith("-destination=")) {
      const v = w.slice("-destination=".length);
      if (!/platform=macOS/i.test(v) && (/OS[\s\\]+Simulator/i.test(v) || v.startsWith("id=") || v.startsWith("$"))) return true;
    }
  }
  return destinationNamesSimulator(rawArgs);
}

const matchesSimulator: SegmentMatch = (tokens, text, from) => {
  SIMULATOR_COMMANDS.lastIndex = from;
  if (SIMULATOR_COMMANDS.test(text)) return true;
  XCODEBUILD.lastIndex = from;
  const xcodebuild = XCODEBUILD.exec(text);
  if (xcodebuild === null) return false;
  const cmdBase = tokens[0]!.value.slice(tokens[0]!.value.lastIndexOf("/") + 1);
  const argTokens = cmdBase === "xcrun" ? tokens.slice(2) : tokens.slice(1);
  return xcodebuildOnSimulator(argTokens, text.slice(from + xcodebuild[0].length));
};

/** Whether `command` runs tests or apps on an iOS simulator, whatever else it names: a `claude-orchestrator-lease` mention does not hide it (`runLeased` classifies the command it was given). Errs toward a match. */
export const runsOnSimulator = (command: string): boolean => anySegment(command, matchesSimulator);

/** `runsOnSimulator` under the hook's exclusions, the same as `isHeavyCommand`'s: a command that names this CLI, or `heavy-queue run` while the shim is installed, is not one. */
export const isSimulatorHookCommand = (command: string, heavyQueueShim: () => boolean = () => false): boolean => !namesLeaseCli(command, heavyQueueShim) && runsOnSimulator(command);

/**
 * Strips leading assignments, prefix words and wrappers (`env`, `time`, `nice`, `timeout`, `taskpolicy`) from a parsed
 * segment, unwraps `(ba|z)?sh ... -c <script>`, and tests the command word (from its start and after each `/`) with `matches`.
 */
function segmentMatches(tokens: readonly ShellToken[], matches: SegmentMatch, depth: number): boolean {
  const i = commandWordIndex(tokens);
  if (i < 0) return false;
  const w = tokens[i]!.value;
  const program = w.slice(w.lastIndexOf("/") + 1);
  if (SHELL_BASENAME.test(program)) {
    // Option tokens up to the flag that ends in `c`; `-o` and `-euo` take an argument (`-o pipefail`).
    let j = i + 1;
    while (j < tokens.length && tokens[j]!.value.startsWith("-") && !/^-[a-z]*c$/.test(tokens[j]!.value)) {
      j += /^-[a-z]*o$/.test(tokens[j]!.value) ? 2 : 1;
    }
    if (j < tokens.length && /^-[a-z]*c$/.test(tokens[j]!.value)) {
      const script = tokens[j + 1]?.value;
      if (script !== undefined && depth < MAX_UNWRAP_DEPTH) {
        return anySegment(script, matches, depth + 1);
      }
      return false;
    }
  }
  const rest = tokens.slice(i);
  // Quote empty or space/quote-containing tokens using `shellQuote(t.value)` (never raw source slices, which would be
  // quadratic across nested command substitutions) while keeping simple words unquoted (`npm "test"` -> `npm test`).
  const text = [
    w,
    ...rest.slice(1).map((t) => (t.value === "" || /[\s'"]/.test(t.value) ? shellQuote(t.value) : t.value)),
  ].join(" ");
  for (let k = 0; k >= 0; k = w.indexOf("/", k) + 1 || -1) {
    if (matches(rest, text, k)) return true;
  }
  return false;
}

/** `CO_LEASE_PATTERNS_FILE`: a JSON array of extra patterns. A missing or malformed file adds none. */
function extraPatterns(env: NodeJS.ProcessEnv): string[] {
  const file = env.CO_LEASE_PATTERNS_FILE;
  if (!file) return [];
  try {
    const parsed: unknown = JSON.parse(readRegularFile(file));
    return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === "string") : [];
  } catch {
    return [];
  }
}

const DIRECTORY_COMMANDS = new Set(["cd", "pushd", "popd"]);

/** The directory every segment of `command` runs in: the target of its one leading `cd`, else `cwd`; `undefined` when any other segment changes directory. */
function commandDirectory(command: string, cwd: string, home?: string): string | undefined {
  let changes = 0;
  anySegment(command, (tokens, _text, from) => {
    if (from === 0 && DIRECTORY_COMMANDS.has(tokens[0]!.value)) changes++;
    return false;
  });
  const cd = leadingCd(command, cwd, home);
  return changes === (cd ? 1 : 0) ? (cd?.dir ?? cwd) : undefined;
}

/**
 * Whether a light rule covers a heavy segment of `command`: its pattern matches the whole segment and its `repo`, if any, is the repo the command
 * runs in. A command that runs on a simulator has no light segment. The file and git are read only when a segment is first asked about.
 */
function lightSegments(command: string, cwd: string, env: NodeJS.ProcessEnv): (segment: string) => boolean {
  const load = () => {
    if (runsOnSimulator(command)) return [];
    const dir = commandDirectory(command, cwd, env.HOME);
    const inRepo = dir === undefined ? (repo: string | undefined) => repo === undefined : repoMatcher(dir);
    return loadLightRules(env, () => {}).map((rule) => ({ whole: new RegExp(`^(?:${rule.pattern})$`), applies: () => inRepo(rule.repo) }));
  };
  let rules: ReturnType<typeof load> | undefined;
  return (segment) => (rules ??= load()).some((rule) => rule.whole.test(segment) && rule.applies());
}

/**
 * Whether a hook's stdin is a heavy `PreToolUse` `Bash` call with the gate (`CO_LEASE_HOOK=on`) open.
 * Reads only `hook_event_name`, `tool_name` and `tool_input.command`; malformed input is not heavy and never throws.
 */
export function isHeavyHookCall(
  stdin: string,
  env: NodeJS.ProcessEnv,
  heavyQueuePath: string = defaultHeavyQueuePath(),
): boolean {
  if (env.CO_LEASE_HOOK !== "on") return false;
  try {
    return isHeavyInput(JSON.parse(stdin) as HookInput, env, heavyQueuePath);
  } catch {
    return false;
  }
}

/** The directory the call runs in. */
const inputCwd = (input: { cwd?: unknown }): string => (typeof input.cwd === "string" ? input.cwd : process.cwd());

/** The owner's halt, as this call's lease directory records it; `undefined` when there is none or no directory can be named. */
function haltReason(env: NodeJS.ProcessEnv): string | undefined {
  try {
    return readHalt(leaseDirectory(env))?.reason;
  } catch {
    return undefined;
  }
}

/** Whether `command`, run in `cwd`, belongs in a slot: the matcher with this machine's extra patterns, light rules (none during a halt) and heavy-queue exemption. */
const isHeavyHere = (command: string, cwd: string, env: NodeJS.ProcessEnv, heavyQueuePath: string): boolean => {
  const light = lightSegments(command, cwd, env);
  return isHeavyCommand(command, extraPatterns(env), () => isHeavyQueueShim(heavyQueuePath), (segment) => light(segment) && haltReason(env) === undefined);
};

const isHeavyInput = (
  input: HookInput,
  env: NodeJS.ProcessEnv,
  heavyQueuePath: string,
): boolean => {
  const command = input.tool_input?.command;
  return (
    input.hook_event_name === "PreToolUse" &&
    input.tool_name === "Bash" &&
    typeof command === "string" &&
    isHeavyHere(command, inputCwd(input), env, heavyQueuePath)
  );
};

export interface HookIo {
  env: NodeJS.ProcessEnv;
  readStdin(): Promise<string>;
  out(text: string): void;
  /** Test seam: merged over the options built from `env` (the clock, sleeper, liveness probe, sampler and `onEvent`). */
  lease?: Partial<LeaseOptions>;
  /** Test seam: where heavy-queue lives (default `~/.local/share/heavy-queue/heavy-queue`). */
  heavyQueuePath?: string;
}

const WAIT_MS = 450_000;
const GRACE_MS = 60_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
/** 10 min: with the 60 s grace, the longest TTL the lease's cap (`DETACHED_TTL_MAX_MS`) lets a writer set. */
const MAX_CALL_TIMEOUT_MS = DETACHED_TTL_MAX_MS - GRACE_MS;
/** Shorter than the lease's holder id bound (160): the `hook-` prefix keeps `hook-<id>` inside it. */
const TOOL_USE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const DENY_BACKGROUND = "lease: run heavy commands in the foreground so the lease can track them";

interface HookInput {
  hook_event_name?: unknown;
  tool_name?: unknown;
  tool_use_id?: unknown;
  cwd?: unknown;
  tool_input?: { command?: unknown; timeout?: unknown; run_in_background?: unknown };
}

const positive = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
const decision = (fields: Record<string, unknown>): string => `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } })}\n`;

const REROUTE_REASON = "lease: no slot freed in 450s, so the command was moved to the heavy-queue; it runs in the background and its exit code is unchanged";
/** What a model is told about a halt: whose it is, what happens to the command (`then`), and not to get around it. */
const haltNotice = (reason: string, then: string): string => `lease: ${formatHalted(reason).replace("the owner halted heavy work", "the owner has halted heavy work on this machine")}. ${then} Do not resume or bypass the halt.`;
const haltReroute = (reason: string): string =>
  haltNotice(reason, "The command was moved to the heavy-queue, where it waits in the queue until they resume; it runs in the background and its exit code is unchanged.");
const haltDeny = (reason: string): string =>
  haltNotice(reason, "heavy-queue is not installed to hold the command, so rerun it after they resume; this is not a test failure.");
const LABEL_MAX = 60;

/**
 * Whether a reroute can hand a command to `file`: an executable regular file that is the front-end shim, the same test
 * that exempts `heavy-queue run` from the hook, so the rewritten command is never gated again and the queue takes its own slot.
 */
function canRunQueue(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return isHeavyQueueShim(file);
  } catch {
    return false;
  }
}

/** The path as a shell word, backslash-escaping each character outside the plain set, so `heavy-queue run` still reads as the exempt form (a quoted path would put a quote between the two words). */
const pathWord = (file: string): string => file.replace(/[^A-Za-z0-9_./-]/g, "\\$&");

/**
 * The queue label's text for a command: its first line cut to 60 characters, with every character outside a plain
 * safe set dropped so the label can sit inside double quotes unescaped.
 */
const labelSummary = (command: string): string =>
  command.split("\n")[0]!.replace(/[^A-Za-z0-9 _./:=@+,-]/g, "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX).trim() || "heavy command";

/** The `heavy-queue run` command line that runs `command` unchanged, labeled with where it came from. */
const queueCommand = (heavyQueue: string, source: string, command: string): string =>
  `${pathWord(heavyQueue)} run --label "${source}: ${labelSummary(command)}" --shell ${shellQuote(command)}`;

/**
 * The decision that moves a command to `heavy-queue run`: allow, with the whole original input carried over (the
 * hook's `updatedInput` replaces the input object) and the command wrapped and set to run in the background, since
 * the queue's wait has no cap and can pass the foreground limit.
 */
function rerouteDecision(heavyQueue: string, input: NonNullable<HookInput["tool_input"]>, command: string, reason: string = REROUTE_REASON): string {
  return decision({
    permissionDecision: "allow",
    permissionDecisionReason: reason,
    // `permissionDecisionReason` of an allow reaches only the debug log; the model needs to know why its command changed.
    additionalContext: reason,
    updatedInput: { ...input, command: queueCommand(heavyQueue, "lease-hook", command), run_in_background: true },
  });
}

/**
 * The call's Bash timeout, capped at 10 min so `expiresAt` stays inside the lease's 660 s TTL cap: its own
 * `timeout`, else the session's `BASH_DEFAULT_TIMEOUT_MS`, else 2 min.
 */
function callTimeoutMs(input: HookInput, env: NodeJS.ProcessEnv): number {
  const fromEnv = Number(env.BASH_DEFAULT_TIMEOUT_MS);
  return Math.min(MAX_CALL_TIMEOUT_MS, [input.tool_input?.timeout, fromEnv].find(positive) ?? DEFAULT_CALL_TIMEOUT_MS);
}

/** Sends a command that the halt holds to the queue, or denies it when there is no queue to send it to. */
function haltedDecision(heavyQueue: string, input: NonNullable<HookInput["tool_input"]>, command: string, reason: string): string {
  return canRunQueue(heavyQueue)
    ? rerouteDecision(heavyQueue, input, command, haltReroute(reason))
    : decision({ permissionDecision: "deny", permissionDecisionReason: haltDeny(reason) });
}

/** Dispatches one hook event; `runHook` swallows whatever this throws. */
async function handleEvent(stdin: string, io: HookIo): Promise<void> {
  const { env } = io;
  if (env.CO_LEASE_HOOK !== "on") return;
  const input = JSON.parse(stdin) as HookInput;
  const toolUseId = input.tool_use_id;
  if (input.tool_name !== "Bash" || typeof toolUseId !== "string" || !TOOL_USE_ID.test(toolUseId)) return;
  const event = input.hook_event_name;
  const id = `hook-${toolUseId}`;
  const opts: LeaseOptions = { ...defaultLeaseOptions(env, { warn: () => {} }), ...io.lease };
  if (event === "PostToolUse" || event === "PostToolUseFailure") {
    releaseHolder(opts, id);
    return;
  }
  const cwd = inputCwd(input);
  if (!isHeavyInput(input, env, io.heavyQueuePath ?? defaultHeavyQueuePath())) return;
  const sessionPid = Number(env.CO_LEASE_SESSION_PID);
  if (!isPid(sessionPid)) return;
  // A hook with no session PID or no usable options stays inert, background calls included. A lease directory that
  // fails only at acquire (unwritable, a symlink) still denies them, while a foreground call there fails open.
  const command = String(input.tool_input!.command);
  const heavyQueue = io.heavyQueuePath ?? defaultHeavyQueuePath();
  if (input.tool_input?.run_in_background === true) {
    const halted = haltReason(env);
    return io.out(halted === undefined ? decision({ permissionDecision: "deny", permissionDecisionReason: DENY_BACKGROUND }) : haltedDecision(heavyQueue, input.tool_input, command, halted));
  }
  const now = opts.now ?? Date.now;
  const timeoutMs = callTimeoutMs(input, env);
  // `expiresAt` is a getter so it counts from admission, not from the start of a wait that can last 450 s.
  const detached = { id, sessionPid, get expiresAt() { return now() + timeoutMs + GRACE_MS; } };
  const weight = weightFor(command, cwd, env, () => {});
  const simulator = isSimulatorHookCommand(command, () => isHeavyQueueShim(heavyQueue));
  const got = await acquireLease(opts, { command, cwd, detached, ...(weight !== undefined && { weight }), ...(simulator && { simulator: true as const }) }, { maxWaitMs: WAIT_MS, stopOnHalt: true });
  if (!("leased" in got)) {
    // Only a halt, or a plain wait that ran out, is rerouted; a full disk and any other refusal keep the deny, and so does a missing heavy-queue.
    if (got.refused === "halted") io.out(haltedDecision(heavyQueue, input.tool_input!, command, got.reason!));
    else if (got.refused === "max-wait" && canRunQueue(heavyQueue)) io.out(rerouteDecision(heavyQueue, input.tool_input!, command));
    else io.out(decision({ permissionDecision: "deny", permissionDecisionReason: formatRefusal(got, leaseStatus(opts)) }));
  }
  else if (got.leased) io.out(decision({ additionalContext: formatAdmitted(got.admission) }));
}

/** The fields of Antigravity's `PreToolUse` input that the hook reads. */
interface AntigravityInput {
  hookEventName?: unknown;
  cwd?: unknown;
  toolCall?: { name?: unknown; args?: { CommandLine?: unknown } };
}

/**
 * Antigravity's `PreToolUse`: denies a heavy command, with the `heavy-queue run` command to use instead, and prints nothing for any other
 * call. It takes no slot itself, so it needs no Post event. It never answers `allow`, which a rewrite would need and which
 * Antigravity documents as allowing the call automatically, so the user's own permission rules always decide. The answer holds only `decision` and `reason`: the parser is strict about other keys.
 * During the owner's halt the reason says so, and a heavy command is denied even with no heavy-queue to name, so it does not run.
 */
function handleAntigravityEvent(stdin: string, io: HookIo): void {
  const { env } = io;
  if (env.CO_LEASE_HOOK !== "on") return;
  const input = JSON.parse(stdin) as AntigravityInput;
  const command = input.toolCall?.args?.CommandLine;
  if (input.hookEventName !== "PreToolUse" || input.toolCall?.name !== "run_command" || typeof command !== "string") return;
  const heavyQueue = io.heavyQueuePath ?? defaultHeavyQueuePath();
  const halted = haltReason(env);
  const queued = canRunQueue(heavyQueue);
  if ((!queued && halted === undefined) || !isHeavyHere(command, inputCwd(input), env, heavyQueue)) return;
  const notice =
    halted === undefined
      ? "lease: builds and tests on this machine go through the heavy queue, which may wait before it starts. This is not a failure; run this instead:"
      : haltNotice(halted, "This is not a failure; run this instead, and it waits in the queue until they resume.");
  const reason = !queued ? haltDeny(halted!) : `${notice}\n${queueCommand(heavyQueue, "antigravity", command)}`;
  io.out(`${JSON.stringify({ decision: "deny", reason })}\n`);
}

/** The `hook` subcommand's arguments after `hook` (`--antigravity` selects that tool's input, answer and settings entry). Always returns 0 for live hook invocations; `--write-entry-script` propagates build errors. */
export async function runHook(args: string[], io: HookIo): Promise<number> {
  if (args[0] === "--write-entry-script") {
    writeHookEntryScript();
    return 0;
  }
  try {
    const antigravity = args[0] === "--antigravity";
    if (args[antigravity ? 1 : 0] === "--print-settings-entry") io.out(`${JSON.stringify(antigravity ? antigravityEntries() : settingsEntries(), null, 2)}\n`);
    else if (antigravity) handleAntigravityEvent(await io.readStdin(), io);
    else await handleEvent(await io.readStdin(), io);
  } catch {
    // Silent by design: a failing hook would show an error on every Bash call.
  }
  return 0;
}

function defaultCliLeasePath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "cli-lease.js");
}

/** Default path for the generated thin shell entry script beside `cliLeasePath`. */
export function defaultHookEntryPath(cliLeasePath: string = defaultCliLeasePath()): string {
  return path.join(path.dirname(cliLeasePath), "lease-hook-entry.sh");
}

/** The `grep -E` pre-filter expression for `PreToolUse` commands. */
export function preFilterWords(): string {
  return [...new Set([...DEFAULT_PATTERNS.map(([word]) => word), ...EXTRA_PREFILTER_WORDS].map((word) => word.replaceAll(" ", GAP)))].join("|");
}

/**
 * Generates the executable POSIX `/bin/sh` entry script (`dist/src/lease-hook-entry.sh`).
 * - `pre` mode (default): runs the `CO_LEASE_HOOK` gate and `grep -qE` pre-filter (bypassed when
 *   `CO_LEASE_PATTERNS_FILE` is set) so non-heavy calls never start `node`.
 * - `post` mode (`PostToolUse` / `PostToolUseFailure`): exits immediately without reading stdin when no
 *   `hook-*.json` holder exists in the lease directory, and otherwise checks whether any `tool_use_id` in
 *   the payload has an active holder file before starting `node` (avoiding `grep` over multi-MB stdout).
 * `$PPID` is captured before the pipe because node's parent inside a pipeline is a forked subshell.
 */
export function hookEntryScript(cliLeasePath?: string): string {
  const words = shellQuote(preFilterWords());
  const cliInit = cliLeasePath !== undefined
    ? `cli=${shellQuote(cliLeasePath)}`
    : 'script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\ncli="$script_dir/cli-lease.js"';
  return [
    "#!/bin/sh",
    "# Generated by `npm run build` (`claude-orchestrator-lease hook --write-entry-script`). Do not edit by hand.",
    '[ "${CO_LEASE_HOOK:-}" = on ] || exit 0',
    "mode=${1:-pre}",
    cliInit,
    'if [ "$mode" = post ]; then',
    '  lease_dir=""',
    '  if [ -n "${CO_LEASE_DIR:-}" ]; then',
    '    case "$CO_LEASE_DIR" in /*) lease_dir=$CO_LEASE_DIR ;; *) exit 0 ;; esac',
    '  elif [ -n "${XDG_STATE_HOME:-}" ]; then',
    '    case "$XDG_STATE_HOME" in /*) lease_dir="$XDG_STATE_HOME/claude-orchestrator/lease" ;; esac',
    "  fi",
    '  if [ -z "$lease_dir" ]; then',
    '    case "${HOME:-}" in /*) lease_dir="$HOME/.local/state/claude-orchestrator/lease" ;; esac',
    "  fi",
    '  if [ -n "$lease_dir" ]; then',
    "    has_hook=0",
    '    for f in "$lease_dir/holders"/hook-*.json "$lease_dir/simulator"/hook-*.json; do',
    '      if [ -e "$f" ]; then has_hook=1; break; fi',
    "    done",
    '    [ "$has_hook" = 1 ] || exit 0',
    "  fi",
    "  input=$(cat)",
    '  if [ -n "$lease_dir" ]; then',
    '    ids=$(printf \'%s\' "$input" | LC_ALL=C grep -oE \'"tool_use_id"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]{1,128}"\')',
    '    if [ -n "$ids" ]; then',
    "      matched=0",
    "      old_ifs=$IFS",
    "      IFS='",
    "'",
    "      for line in $ids; do",
    "        id=${line#*:}",
    '        id=${id#*\\"}',
    '        id=${id%\\"*}',
    '        case "$id" in',
    '          ""|*[!A-Za-z0-9_-]*) ;;',
    '          *) if [ -e "$lease_dir/holders/hook-$id.json" ] || [ -e "$lease_dir/simulator/hook-$id.json" ]; then matched=1; break; fi ;;',
    "        esac",
    "      done",
    "      IFS=$old_ifs",
    '      [ "$matched" = 1 ] || exit 0',
    "    fi",
    "  fi",
    "else",
    "  input=$(cat)",
    `  [ -n "\${CO_LEASE_PATTERNS_FILE:-}" ] || printf '%s' "$input" | LC_ALL=C grep -qE ${words} || exit 0`,
    "fi",
    '[ -f "$cli" ] || { printf \'claude-orchestrator-lease hook: %s is missing; print the settings entries again and install them\\n\' "$cli" >&2; exit 0; }',
    "sp=$PPID",
    'if [ "$mode" = antigravity ]; then set -- --antigravity; else set --; fi',
    'printf \'%s\' "$input" | CO_LEASE_SESSION_PID=$sp exec node "$cli" hook "$@"',
    "",
  ].join("\n");
}

/** Atomically writes the executable thin shell entry script beside `cliLeasePath` and returns its path. */
export function writeHookEntryScript(
  cliLeasePath?: string,
  entryPath: string = defaultHookEntryPath(cliLeasePath ?? defaultCliLeasePath()),
): string {
  writeFileAtomic(entryPath, hookEntryScript(cliLeasePath), { mode: 0o755 });
  return entryPath;
}

export interface HookEntry {
  matcher: "Bash";
  hooks: [{ type: "command"; command: string; timeout?: number }];
}

/** Runs the entry script beside `cliLeasePath` in `mode`; a missing script is reported on stderr and lets the call through. */
function entryCommand(cliLeasePath: string, mode: "pre" | "post" | "antigravity"): string {
  const entryPath = defaultHookEntryPath(cliLeasePath);
  const entryQuoted = shellQuote(entryPath);
  const missing = shellQuote(`claude-orchestrator-lease hook: ${entryPath} is missing; print the settings entries again and install them`);
  return `[ -f ${entryQuoted} ] || { printf '%s\\n' ${missing} >&2; exit 0; }; exec /bin/sh ${entryQuoted} ${mode}`;
}

/**
 * The `hooks` settings for the user to install, one `Bash` entry per event. Each delegates via `exec /bin/sh` to the
 * build-generated `lease-hook-entry.sh` beside `cliLeasePath`, so `~/.claude/settings.json` never drifts when
 * `DEFAULT_PATTERNS` changes and `$PPID` stays the parent session PID.
 */
export function settingsEntries(cliLeasePath: string = defaultCliLeasePath()): { hooks: Record<"PreToolUse" | "PostToolUse" | "PostToolUseFailure", [HookEntry]> } {
  const cmd = (mode: "pre" | "post"): string => `[ "\${CO_LEASE_HOOK:-}" = on ] || exit 0; ${entryCommand(cliLeasePath, mode)}`;
  // PreToolUse waits for a slot (part 2: up to 450 s); a hook that times out lets the call through unleased.
  const entry = (mode: "pre" | "post", timeout?: number): [HookEntry] => [{ matcher: "Bash", hooks: [{ type: "command", command: cmd(mode), ...(timeout && { timeout }) }] }];
  return { hooks: { PreToolUse: entry("pre", 500), PostToolUse: entry("post"), PostToolUseFailure: entry("post") } };
}

/** An Antigravity `hooks.json` file: named hooks, each with its events. */
export type AntigravityEntries = Record<"heavy-queue", { PreToolUse: [{ matcher: "run_command"; hooks: [{ type: "command"; command: string; timeout: number }] }] }>;

/**
 * The `~/.gemini/config/hooks.json` entry for the user to install. It exports the gate itself, since Antigravity's settings pass a hook no
 * environment. The hook never waits for a slot, so the timeout only bounds a slow start; past it Antigravity runs the command.
 */
export function antigravityEntries(cliLeasePath: string = defaultCliLeasePath()): AntigravityEntries {
  const command = `export CO_LEASE_HOOK=on; ${entryCommand(cliLeasePath, "antigravity")}`;
  return { "heavy-queue": { PreToolUse: [{ matcher: "run_command", hooks: [{ type: "command", command, timeout: 30 }] }] } };
}
