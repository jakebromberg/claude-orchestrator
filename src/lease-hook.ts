/**
 * Hook mode for `claude-orchestrator-lease`: a Claude Code `PreToolUse` /
 * `PostToolUse` / `PostToolUseFailure` hook on `Bash` that decides whether a
 * command is heavy. `PreToolUse` takes a lease slot for a heavy command (waiting up to 450 s) as a detached holder
 * of the Claude Code process (`CO_LEASE_SESSION_PID`) and lets the command run unchanged; the Post events release it
 * by id. The hook never rewrites the command and never fails a call: any error prints nothing and exits 0.
 *
 * The matcher has two rules and errs toward heavy: a miss runs a heavy command unleased, a false match costs only a
 * wait. (1) Text that contains `cli-lease.js` or `claude-orchestrator-lease` anywhere is not heavy, so the hook never
 * takes a slot for a command whose text names the CLI; the trade is that a command which only mentions the CLI runs
 * unleased. A CLI reached indirectly (an `npm test` script that wraps its runner) is not seen.
 * (2) Otherwise the text is split raw at `&&`, `||`, `;`, `|`, a single `&`, newlines, `(`, `)`, backticks, `{` and
 * `}`, with no quote, heredoc or comment tracking. A segment is heavy when, after its leading words are stripped,
 * its command word (quotes and path removed) and the rest match an anchored pattern. With the default patterns,
 * everything is linear. It is not a shell parser: no expansion, aliases or functions.
 *
 * A heavy command that runs tests or apps on an iOS simulator also takes the simulator slot (`isSimulatorHookCommand`, same two rules):
 * `xcodebuild` with a `test` or `test-without-building` action and a destination that names an iOS simulator (or a bare `id=`, taken as
 * one) or `-sdk iphonesimulator`, a repo's iOS test wrapper script (`scripts/ios-unit-tests.sh`), or `simctl boot`; a `platform=macOS` destination is not one.
 */

import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readRegularFile } from "./lease-dir.js";
import { acquireLease, defaultLeaseOptions, DETACHED_TTL_MAX_MS, isPid, leaseStatus, releaseHolder, type LeaseOptions } from "./lease.js";
import { formatAdmitted, formatRefusal } from "./lease-messages.js";
import { weightFor } from "./lease-weights.js";
import { shellQuote } from "./shell-quote.js";

/**
 * npm/npx options before the subcommand: `--prefix`/`-C`, `--workspace`/`-w` and `--package`/`-p` take a value, and any
 * other option stands alone or is `--name=value`. A valued option can also be read as a lone flag, but a value never
 * starts with `-`, so each token has at most one reading that continues the match, and a failed match stays linear.
 */
const NPM_OPTIONS = "(?: (?:(?:--prefix|-C|--workspace|-w|--package|-p) (?:'[^']*'|\"[^\"]*\"|[^\\s'\"-]\\S*)|-[\\w-]+(?:=\\S*)?))*";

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
  ["npm", `npm${NPM_OPTIONS} (?:ci|install|i|test|t)`],
  ["npm", `npm${NPM_OPTIONS} run (?:test|build|typecheck|lint|ci)[\\w:-]*`],
  ["npx", `npx${NPM_OPTIONS} (?:vitest|jest|tsc|playwright)`],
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
  ["swift (build|test)", "(?:xcrun )?swift (?:build|test)"],
  ["cargo (build|test|check|clippy)", "cargo (?:build|test|check|clippy)"],
  [`gradlew${END}`, "gradlew"],
  ["go (build|test|vet)", "go (?:build|test|vet)"],
  ["deno test", "deno test"],
  [`make${END}`, "make"],
  ["scripts/test", "scripts/test[\\w-]*\\.sh"],
  [`scripts/ci${END}`, "scripts/ci"],
  // Pre-push hooks. The option-value alternatives start with different characters, so a failed match cannot backtrack exponentially.
  ["git.*push", "git(?: -[Cc] (?:'[^']*'|\"[^\"]*\"|[^\\s'\"](?:[^\\s'\"]|'[^']*'|\"[^\"]*\")*))* push"],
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
/**
 * Every separator, captured so each segment knows the one before it; `&&` and `||` leave an empty segment between,
 * and the `&` of a redirect (`2>&1`) only adds a light one.
 */
const SEPARATOR = /([;&|\n()`{}])/;
/** Leading words after which the command still follows. */
const PREFIX_WORDS = new Set(["if", "elif", "while", "until", "then", "do", "else", "!", "nohup", "exec", "command"]);
/** Wrappers that skip option tokens before the operand (`timeout` also a duration); the pattern is the options that take a separate argument. */
const WRAPPERS = new Map([["time", /^$/], ["env", /^-[uC]$/], ["nice", /^-n$/], ["timeout", /^-[ks]$/], ["taskpolicy", /^-[tldgcp]$/]]);
/**
 * Whether a token holds an odd number of `"` or `'`. An English contraction's apostrophe (`Let's`, `don't`, `we're`) is not a
 * quote, but any other letter-quote-letter is, so a single-quoted value glued to a letter (`'a;b'c`) still counts.
 */
const oddQuote = (token: string): boolean =>
  token.split('"').length % 2 === 0 || token.replace(/[A-Za-z]'(?:[stdm]|re|ve|ll)(?![A-Za-z])/gi, "").split("'").length % 2 === 0;

const isRegex = (source: string): boolean => {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
};

/**
 * Whether `command` is heavy: it does not mention this CLI (`cli-lease.js`, `claude-orchestrator-lease` or the
 * heavy-queue front end's names), nor `heavy-queue run` while `heavyQueueShim()` says the shim is installed, and a
 * segment of its raw split matches a default or `extraPatterns` pattern. Extras that are not valid regexes are
 * ignored; every pattern is anchored at the command word and followed by an end boundary (not `\w`, `.`, `/` or `-`).
 */
export function isHeavyCommand(command: string, extraPatterns: readonly string[] = [], heavyQueueShim: () => boolean = () => false): boolean {
  if (namesLeaseCli(command, heavyQueueShim)) return false;
  const patterns = [...DEFAULT_PATTERNS.map(([, p]) => p), ...extraPatterns.filter(isRegex)];
  const heavy = new RegExp(`(?:${patterns.map((p) => `(?:${p})`).join("|")})(?![\\w./-])`, "y");
  return anySegment(command, (text, from) => {
    heavy.lastIndex = from;
    return heavy.test(text);
  });
}

/** Whether `command` mentions this CLI, or `heavy-queue run` while `heavyQueueShim()` says the shim is installed: such a command takes no slot from the hook, since the CLI takes its own. */
const namesLeaseCli = (command: string, heavyQueueShim: () => boolean): boolean => CLI.test(command) || (HEAVY_QUEUE_RUN.test(command) && heavyQueueShim());

/** Whether `matches` accepts the command word, tried from its start and after each `/` in it, of some segment of the raw split. */
function anySegment(command: string, matches: SegmentMatch): boolean {
  const parts = command.replace(/\\\n/g, " ").split(SEPARATOR);
  return parts.some((segment, i) => i % 2 === 0 && segmentMatches(segment, matches, parts[i - 1]));
}

/** Tests the segment's text, from the command word at `from` (the whole rest of the segment, its whitespace as single spaces and a quoted token without its quotes). */
type SegmentMatch = (text: string, from: number) => boolean;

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
function hasTestAction(args: string): boolean {
  const words = args.split(" ");
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (VALUED_OPTIONS.has(word)) i++;
    else if (word === "test" || word === "test-without-building") return true;
  }
  return false;
}

/** Whether the arguments after `xcodebuild` run tests on a simulator: a `test` or `test-without-building` action, and a simulator destination or `-sdk iphonesimulator`. */
const xcodebuildOnSimulator = (args: string): boolean => hasTestAction(args) && (/ -sdk[= ]iphonesimulator/.test(args) || destinationNamesSimulator(args));

const matchesSimulator: SegmentMatch = (text, from) => {
  SIMULATOR_COMMANDS.lastIndex = from;
  if (SIMULATOR_COMMANDS.test(text)) return true;
  XCODEBUILD.lastIndex = from;
  const xcodebuild = XCODEBUILD.exec(text);
  return xcodebuild !== null && xcodebuildOnSimulator(text.slice(from + xcodebuild[0].length));
};

/** Whether `command` runs tests or apps on an iOS simulator, whatever else it names: a `claude-orchestrator-lease` mention does not hide it (`runLeased` classifies the command it was given). Errs toward a match. */
export const runsOnSimulator = (command: string): boolean => anySegment(command, matchesSimulator);

/** `runsOnSimulator` under the hook's exclusions, the same as `isHeavyCommand`'s: a command that names this CLI, or `heavy-queue run` while the shim is installed, is not one. */
export const isSimulatorHookCommand = (command: string, heavyQueueShim: () => boolean = () => false): boolean => !namesLeaseCli(command, heavyQueueShim) && runsOnSimulator(command);

/**
 * Strips the segment's leading words one whitespace token at a time, then tests the command word and the rest with `matches`. A
 * command word that fails is stripped too when it looks like the tail of a word split at a separator inside it: glued
 * to the `)`, `}` or backtick before the segment (`PYTHONPATH=$(pwd)/src pytest`), or holding an odd number of a quote
 * character (`FOO="a;b" npm test`). The heuristic can still make some prose heavy, which costs only a wait. In a
 * segment that follows `)`, `}` or a backtick, a tail of more than one word (`MSG="a $(date) b c" npm test`) is skipped
 * by scanning once to the token that closes it; a multi-word value split at `;`, `|`, `&`, a newline, `(` or `{` still
 * hides the command, since the scan runs only after `)`, `}` or a backtick.
 */
function segmentMatches(segment: string, matches: SegmentMatch, after = ""): boolean {
  const follows = /[)}`]/.test(after);
  // A tail that is only punctuation (`): make …`, `), make …`) is prose, not the rest of a word.
  const glued = follows && /^\S/.test(segment) && !/^[,.;:!?]+\s/.test(segment);
  const tokens = segment.split(/\s+/);
  const word = (i: number): string => tokens[i]?.replace(/^['"]+/, "") ?? "";
  let stripped = false;
  let scanned = false;
  for (let i = 0; i < tokens.length; i++) {
    const w = word(i);
    if (!w) continue;
    const assignment = /^[A-Za-z_]\w*=(['"]?)/.exec(w);
    if (assignment) {
      const quote = assignment[1]!;
      // A quoted value runs to the token that closes it (`FOO='a b'`).
      if (quote && !w.includes(quote, assignment[0].length)) while (++i < tokens.length && !tokens[i]!.includes(quote));
      continue;
    }
    if (PREFIX_WORDS.has(w)) continue;
    const program = w.slice(w.lastIndexOf("/") + 1);
    const wrapper = WRAPPERS.get(program);
    if (wrapper) {
      let j = i + 1;
      while (word(j).startsWith("-")) j += wrapper.test(word(j)) ? 2 : 1;
      i = program === "timeout" ? j : j - 1; // `timeout` also takes a duration
      continue;
    }
    const name = w.replace(/['"]/g, "");
    if (/^(?:ba|z)?sh$/.test(name.slice(name.lastIndexOf("/") + 1))) {
      // Option tokens up to the flag that ends in `c`; `-o` and `-euo` take an argument (`-o pipefail`).
      let j = i + 1;
      while (word(j).startsWith("-") && !/^-[a-z]*c$/.test(word(j))) j += /^-[a-z]*o$/.test(word(j)) ? 2 : 1;
      if (/^-[a-z]*c$/.test(word(j))) {
        i = j;
        continue;
      }
    }
    // A token that is wholly quoted with no other quote inside (`npm "test"`) is tested without its quotes; `""` and
    // `"O'Brien"` keep theirs, so a pattern that parses quoted values (git's) still sees them.
    const text = [name, ...tokens.slice(i + 1).map((t) => t.replace(/^(["'])([^\s'"]+)\1$/, "$2"))].join(" ");
    // From the command word's start, then after each `/` in it (`./scripts/test.sh`, `.venv/bin/pytest`).
    for (let k = 0; k >= 0; k = name.indexOf("/", k) + 1 || -1) {
      if (matches(text, k)) return true;
    }
    // At most one strip and one scan per segment, so each segment is tested at most three times and the work stays linear.
    if (!stripped && ((i === 0 && glued) || oddQuote(tokens[i]!))) {
      stripped = true;
      continue;
    }
    // In a segment that follows `)`, `}` or a backtick, a word that still fails may be inside a multi-word value: resume
    // after the first token with an odd quote count, which closes it. (Not after an odd-quote strip: a split tail's quote is already closed, and a segment led by a quoted multi-word word, `"a b" pytest`, is a command name the shell reads as one word.)
    if (!scanned && follows) {
      scanned = true;
      while (i < tokens.length && !oddQuote(tokens[i]!)) i++;
      continue;
    }
    return false;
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

/**
 * Whether a hook's stdin is a heavy `PreToolUse` `Bash` call with the gate (`CO_LEASE_HOOK=on`) open.
 * Reads only `hook_event_name`, `tool_name` and `tool_input.command`; malformed input is not heavy and never throws.
 */
export function isHeavyHookCall(stdin: string, env: NodeJS.ProcessEnv, heavyQueuePath: string = defaultHeavyQueuePath()): boolean {
  if (env.CO_LEASE_HOOK !== "on") return false;
  try {
    return isHeavyInput(JSON.parse(stdin) as HookInput, env, heavyQueuePath);
  } catch {
    return false;
  }
}

const isHeavyInput = (input: HookInput, env: NodeJS.ProcessEnv, heavyQueuePath: string): boolean => {
  const command = input.tool_input?.command;
  return input.hook_event_name === "PreToolUse" && input.tool_name === "Bash" && typeof command === "string" && isHeavyCommand(command, extraPatterns(env), () => isHeavyQueueShim(heavyQueuePath));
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
const decision = (fields: Record<string, string>): string => `${JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", ...fields } })}\n`;

/**
 * The call's Bash timeout, capped at 10 min so `expiresAt` stays inside the lease's 660 s TTL cap: its own
 * `timeout`, else the session's `BASH_DEFAULT_TIMEOUT_MS`, else 2 min.
 */
function callTimeoutMs(input: HookInput, env: NodeJS.ProcessEnv): number {
  const fromEnv = Number(env.BASH_DEFAULT_TIMEOUT_MS);
  return Math.min(MAX_CALL_TIMEOUT_MS, [input.tool_input?.timeout, fromEnv].find(positive) ?? DEFAULT_CALL_TIMEOUT_MS);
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
  if (!isHeavyInput(input, env, io.heavyQueuePath ?? defaultHeavyQueuePath())) return;
  const sessionPid = Number(env.CO_LEASE_SESSION_PID);
  if (!isPid(sessionPid)) return;
  // A hook with no session PID or no usable options stays inert, background calls included. A lease directory that
  // fails only at acquire (unwritable, a symlink) still denies them, while a foreground call there fails open.
  if (input.tool_input?.run_in_background === true) return io.out(decision({ permissionDecision: "deny", permissionDecisionReason: DENY_BACKGROUND }));
  const now = opts.now ?? Date.now;
  const timeoutMs = callTimeoutMs(input, env);
  const cwd = typeof input.cwd === "string" ? input.cwd : process.cwd();
  // `expiresAt` is a getter so it counts from admission, not from the start of a wait that can last 450 s.
  const detached = { id, sessionPid, get expiresAt() { return now() + timeoutMs + GRACE_MS; } };
  const command = String(input.tool_input!.command);
  const weight = weightFor(command, cwd, env, () => {});
  const simulator = isSimulatorHookCommand(command, () => isHeavyQueueShim(io.heavyQueuePath ?? defaultHeavyQueuePath()));
  const got = await acquireLease(opts, { command, cwd, detached, ...(weight !== undefined && { weight }), ...(simulator && { simulator: true as const }) }, { maxWaitMs: WAIT_MS });
  if (!("leased" in got)) io.out(decision({ permissionDecision: "deny", permissionDecisionReason: formatRefusal(got, leaseStatus(opts)) }));
  else if (got.leased) io.out(decision({ additionalContext: formatAdmitted(got.admission) }));
}

/** The `hook` subcommand's arguments after `hook`. Always returns 0: hook mode never fails a call. */
export async function runHook(args: string[], io: HookIo): Promise<number> {
  try {
    if (args[0] === "--print-settings-entry") io.out(`${JSON.stringify(settingsEntries(), null, 2)}\n`);
    else await handleEvent(await io.readStdin(), io);
  } catch {
    // Silent by design: a failing hook would show an error on every Bash call.
  }
  return 0;
}

function defaultCliLeasePath(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "cli-lease.js");
}

export interface HookEntry {
  matcher: "Bash";
  hooks: [{ type: "command"; command: string; timeout?: number }];
}

/**
 * The `hooks` settings for the user to install, one `Bash` entry per event. The shell runs the gate and a word
 * pre-filter (bypassed when `CO_LEASE_PATTERNS_FILE` is set) so most calls never start `node`; `$PPID` is read before
 * the pipe because node's parent inside a pipeline is a forked subshell. `cliLeasePath` is this build's own `cli-lease.js`.
 */
export function settingsEntries(cliLeasePath: string = defaultCliLeasePath()): { hooks: Record<"PreToolUse" | "PostToolUse" | "PostToolUseFailure", [HookEntry]> } {
  const words = [...new Set(DEFAULT_PATTERNS.map(([word]) => word.replaceAll(" ", GAP)))].join("|");
  const cli = shellQuote(cliLeasePath);
  const missing = shellQuote(`claude-orchestrator-lease hook: ${cliLeasePath} is missing; print the settings entries again and install them`);
  const command =
    `[ "\${CO_LEASE_HOOK:-}" = on ] || exit 0; input=$(cat); ` +
    `[ -n "\${CO_LEASE_PATTERNS_FILE:-}" ] || printf '%s' "$input" | grep -qE ${shellQuote(words)} || exit 0; ` +
    `[ -f ${cli} ] || { printf '%s\\n' ${missing} >&2; exit 0; }; ` +
    `sp=$PPID; printf '%s' "$input" | CO_LEASE_SESSION_PID=$sp exec node ${cli} hook`;
  // PreToolUse waits for a slot (part 2: up to 450 s); a hook that times out lets the call through unleased.
  const entry = (timeout?: number): [HookEntry] => [{ matcher: "Bash", hooks: [{ type: "command", command, ...(timeout && { timeout }) }] }];
  return { hooks: { PreToolUse: entry(500), PostToolUse: entry(), PostToolUseFailure: entry() } };
}
