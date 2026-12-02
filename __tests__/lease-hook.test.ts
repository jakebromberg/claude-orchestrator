import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultLeaseOptions, leaseStatus, tryAcquireLease, releaseHolder, type LeaseEvent, type LeaseOptions } from "../src/lease.js";
import { hookEntryScript, isHeavyCommand, isHeavyHookCall, preFilterWords, runHook, settingsEntries } from "../src/lease-hook.js";
import { failFsCall, isolatedLeaseEnv, scriptedLease, unwritableLeaseDir, type FakeLeaseClock, type ScriptedLease } from "./helpers/lease.js";

const CLI = "/opt/co/dist/src/cli-lease.js";
const QUOTED_CLI = '"${CO_HOME:-$HOME/Developer/claude-orchestrator}/dist/src/cli-lease.js"';

const HEAVY = [
  "npm test", "npm ci", "npm install", "npm i", "npm t", "npm run test:unit", "npm run build", "npm run typecheck",
  "CI=1 npm test", "env CI=1 FOO='a b' npm ci", "timeout 600 npm test", "nice npm run lint", "NODE_ENV=test npx vitest run",
  "npx tsc --noEmit", "npx playwright test", "vitest", "jest --ci", "tsc -p .", "node --test", "node --test dist/",
  "pytest -q", "uv run --no-sync pytest -q", "uv run mypy .", ".venv/bin/pytest", "./.venv/bin/pytest", "mypy src", "uv sync", "uv pip install -r r.txt",
  "xcodebuild test -scheme WXYC", "swift build", "xcrun swift test", "cargo build", "./gradlew test", "go vet ./...", "deno test", "make", "make test",
  "scripts/test-all.sh", "./scripts/test.sh", "git push origin HEAD",
  // The repo-declared local CI convention: an executable scripts/ci at the repo root.
  "scripts/ci", "./scripts/ci", "cd app && scripts/ci", "bash -c 'scripts/ci'",
  "cd app && npm test", "git add . ; npm ci", "ruff check . || pytest -q", "echo hi | npm test", "echo hi\nnpm test", `cat x \\\n && npm test`, "git -C /path/to/wt \\\n  push -u origin HEAD",
  // Every separator starts a segment: & ( ) { } and backticks too.
  "(npm test)", "{ npm test; }", "echo a & npm test", "echo hi 2>&1 | npm test", "npm test 2>&1",
  // Leading words stripped one token at a time.
  "if x; then npm test; fi", "for f in a; do pytest; done", "if x; then a; else make; fi", "time npm test", "! npm test", "then deno test",
  "if npm test; then echo ok; fi", "if ! npm test; then exit 1; fi", "elif make; then :; fi", "while ! make; do sleep 1; done", "until npm test; do :; done",
  "nice -n 10 npm test", "timeout -s KILL 600 npm test", "env CI=1 npm test",
  "bash -c 'npm test'", "bash -c 'npm ci && npm test'", "timeout 600 bash -c 'npm ci && npm test'", 'sh -c "make"', "bash -lc 'npm test'", "/bin/zsh -c make",
  // Quoted assignments, a quoted command word, and git's global options before push.
  "'npm' test", '"./node_modules/.bin/vitest" run', ...[30, 300].map((n) => `${'NAME="x" '.repeat(n)}npm test`),
  "git -C /path/to/wt push -u origin HEAD", "git -c core.hooksPath=x push", "git -C '/a b' -c k=v push", 'git -C "/a b" push', "git -c 'k=a b' push",
  // `$(…)` and backtick bodies are segments of their own.
  "FOO=$(pwd) npm test", 'DATABASE_URL="$(cat .env.test)" npm test', "A=$(echo a b) B='c d' env X=`pwd` npm test",
  `out=$(npm test 2>&1); echo "$out" | tail`, "echo $(npm test)", "x=`make`", "X=`date +%s` npm test",
  // A word split by a separator inside it: its tail, glued to `)`, `}` or a backtick or holding an odd quote, is stripped too.
  "PYTHONPATH=$(pwd)/src pytest -q", 'PYTHONPATH="$(pwd)/src" pytest -q', "PYTHONPATH=${PWD}/src pytest -q", "PYTHONPATH=${PYTHONPATH}:src pytest",
  'PATH="$(pwd)/node_modules/.bin:$PATH" npm test', 'DATABASE_URL="postgres://$(whoami)@localhost/test" npm test', 'MSG="built $(date) ok" npm test',
  'DB="ts_$(basename "$(pwd)")_test" pytest -q', "X=`pwd`/src pytest", 'FOO="a;b" npm test', "LD_LIBRARY_PATH=${HOME}/lib cargo test",
  "env PATH=${HOME}/bin:$PATH npm test", '"$(npm bin)/vitest" run', "FOO='a;b' npm test", "FILTER='unit|smoke' npm test",
  // Quotes, heredocs and comments are tracked, so an apostrophe in them hides nothing after them.
  `echo 'a && b' && npm test`, `echo "$(ls; pwd)" ; npm test`, `echo "it's\nok" && npm test`,
  `git commit -m "$(cat <<'EOF'\nTighten the matcher's scan\n\nIt's "quoted" here\nEOF\n)" && git push -u origin HEAD`,
  `git commit -m "$(cat <<'EOF'\nFix the hook's matcher\nEOF\n)" && git push`,
  "# don't skip\nnpm test", "cat > f <<EOF\nDon't\nEOF\nmake", "ls # it's here\nnpm test",
  "cat > a.txt <<END-OF-FILE\nhello\nEND-OF-FILE\nnpm test", "cat <<E\"O\"F\nit's\nEOF\nnpm test", "x=$(( 1 << n ))\nnpm test",
  "cat <<-EOF\n\tit's\n\tEOF\nnpm test", "sh <<'EOF'\nnpm test\nEOF", "bash -s <<'EOF'\nmake\nEOF",
  // Launcher forms of the default tools, and npm/npx options before the subcommand.
  "python -m pytest", "python3 -m pytest", ".venv/bin/python -m pytest -q", "python -m mypy src", "pip install -r requirements.txt", "./.venv/bin/pip install -q -r requirements-dev.txt",
  "npm --prefix app test", "npm -w packages/a test", "npm --workspace=a run build", "npm --silent --prefix 'my app' ci", "npx --yes vitest run", "npx -y tsc --noEmit", 'npm "test"',
  "xcrun xcodebuild test -scheme X", "cargo check", "cargo clippy", "cargo nextest run", "cargo run",
  // Additional heavy toolchains: pnpm/yarn/bun, turbo/nx, swift package, cmake/ninja/bazel, docker build, pre-commit, git rebase -x / bisect run.
  "pnpm install", "pnpm --filter web test", "pnpm run build", "pnpm exec vitest run",
  "yarn install", "yarn test", "yarn run typecheck",
  "bun install", "bun test", "bun run build",
  "turbo build", "turbo run test", "nx test app", "nx run-many --target=build", "nx affected --target=test",
  "swift package resolve", "swift package update", "xcrun swift package resolve",
  "cmake --build build", "cmake -S . --build build", "ninja", "ninja -C build",
  "bazel build //...", "bazel test //...",
  "docker build .", "docker buildx build .", "docker compose build", "docker compose -f compose.yml build",
  "pre-commit run --all-files",
  'git rebase -x "swift test" main', "git rebase --exec='npm test' HEAD~3", 'git rebase -ix "npm test" main',
  "git bisect run ./scripts/check.sh", "git bisect run npm test", "git bisect run ./scripts/check.sh -h localhost",
  // Here-strings, parameter expansions with quotes inside double quotes, empty quoted options, and wrapped shell heredocs.
  'grep -q foo <<< "bar"\nnpm test',
  'FOO="${BAR:-"a;b"}" npm test',
  'echo "${FOO:-it\'s}" && npm test',
  'npm --prefix "" test',
  'cmake -DFOO "" --build build',
  "timeout 60 bash <<'EOF'\nnpm test\nEOF",
  "nice -n 5 sh <<'EOF'\nmake\nEOF",
  // Wrappers and their options.
  "nohup npm test > log 2>&1 &", "exec npm test", "command npm test", "nohup nice -n 5 make",
  "bash -euo pipefail -c 'npm test'", "bash -e -c 'make'", "bash --login -c 'npm test'", "bash -o pipefail -lc 'npm test'",
  "timeout -k 5 600 npm test", "timeout --signal=KILL 600 npm test", "nice -10 npm test", "nice -n10 npm test", "env -u FOO npm test", "time -p npm test",
  "git -c core.sshCommand='ssh -i key' push", 'git -c "core.sshCommand=ssh -i key" -C /a push',
  // A quoted value of several words, split by a separator inside it.
  'GIT_SSH_COMMAND="ssh -i ${HOME}/.ssh/id_ed25519 -o IdentitiesOnly=yes" git push origin HEAD', 'NODE_OPTIONS="--require ${PWD}/setup.js --max-old-space-size=4096" npm test',
  'JAVA_OPTS="-Dfoo=${HOME}/x -Xmx2g" ./gradlew test', 'CFLAGS="-I$(brew --prefix)/include -O2" make', 'PYTEST_ADDOPTS="--basetemp=$(mktemp -d) -p no:cacheprovider" pytest',
  'MSG="a $(date) b c" npm test', "A=${B}/x npm test \"it's\"",
  // Quoted git option values that hold the other quote or nothing; a single-quoted value glued to a letter; short option aliases.
  `git -C "O'Brien" push`, `git -c "user.name=D'Angelo" push`, 'git -C "" push', `git -c 'k="v"' push`, "FOO='a;b'c npm test",
  "npm -C app test", "npx -p typescript tsc --noEmit", "python -m pip install -r requirements.txt", "python3 -m pip install .",
];

const NOT_HEAVY = [
  "ls", "ls -la", "echo hi", "git status", "git pull", "cat package.json", "cat Makefile", "cat tsconfig.json", "echo npm test", 'grep -r "npm test" .',
  "npm run dev", "npm view left-pad", "npm testing", "node server.js", "makefile", "ls scripts/test.sh", 'echo "$(ls)"', "cat <<'EOF'\nhello\nEOF", "",
  // A pattern word as a directory or file name.
  "./make/foo.sh", "tools/jest/run.sh", "vitest.config.ts",
  // scripts/ci only as the exact command word: read, edited, or a longer name.
  "cat scripts/ci", "ls scripts/ci", "vim scripts/ci", "scripts/ci.sh", "scripts/cidr", "scripts/ci-lint",
  // Known limit: an interpreter with no -c is the command word, so run scripts/ci directly.
  "sh scripts/ci",
  // A stripped tail leaves only what follows it.
  "echo $(date)/x", "X=$(pwd)/src ls", 'FOO="a;b" ls', "cd $(pwd) && ls",
  // Only `)`, `}` and a backtick glue a tail: a word after `|` or a newline is a command word.
  "ps aux|grep make", `git commit -m "$(cat <<'EOF'\nBump vitest to 3.2\nEOF\n)"`,
  // Light forms that look like the heavy ones above.
  "echo npm test", "pip list", "pip3 list", "python script.py", "python -m http.server", "cargo fmt", "nohup ls", "exec ls", "command -v npm", "npm --prefix app run dev", "npx -y cowsay hi",
  "bash -euo pipefail script.sh", "bash -e -c 'ls'", "timeout -k 5 600 sleep 1", "nice -10 ls", "env -u FOO ls", "time -p ls", "git -c core.sshCommand='ssh -i key' pull",
  'MSG="a $(date) b c" ls', 'JAVA_OPTS="-Dfoo=${HOME}/x -Xmx2g" ls',
  // Prose that the tail heuristic made heavy: punctuation after `)` and contractions are not tails.
  'git commit -m "fix(ci): make tests deterministic"', 'git commit -m "feat(api): make it fast"', 'git commit -m "Update README (typos), make examples consistent"',
  "cat <<'EOF'\nLet's make it\nEOF", "cat <<'EOF'\nDon't make it\nEOF",
  // The CLI rule: any text that mentions the CLI takes no slot, whatever surrounds it.
  `node ${CLI} --shell 'npm ci && npm test'`,
  `claude-orchestrator-lease --shell 'npm ci && npm test'`,
  `node ${QUOTED_CLI} --shell 'npm ci && npm test'`,
  `node "$(git rev-parse --show-toplevel)/dist/src/cli-lease.js" --shell 'npm ci && npm test'`,
  `"./node_modules/.bin/claude-orchestrator-lease" --shell 'npm ci && npm test'`,
  `./node_modules/.bin/claude-orchestrator-lease --max-wait 30 --label 'ci run' --shell 'npm ci; npm test'`,
  `node "${CLI}" \\\n  --shell 'npm ci && npm test'`,
  `CO_X=1 node ${CLI} -- sh -c 'a; npm test'`,
  `out=$(claude-orchestrator-lease --shell 'npm ci && npm test')`,
  "claude-orchestrator-lease --label 'a; b' -- npm test ; make",
  "cat <<'EOF' | gh pr comment 141 --body-file -\nIt's done\nEOF\nclaude-orchestrator-lease --shell 'npm ci && npm test'",
  "echo $'it\\'s'; claude-orchestrator-lease --label 'lint & test' --shell 'npm ci && npm test'",
  // The heavy-queue front end's names join the CLI rule unconditionally.
  `node ${CLI.replace("cli-lease.js", "cli-heavy-queue.js")} run --label x --shell 'npm ci && npm test'`,
  "claude-orchestrator-heavy-queue run --label x --shell 'npm ci && npm test'",
  // A command that only mentions the CLI runs unleased: the accepted trade for a rule that cannot deadlock.
  `npm ci && node ${CLI} --shell 'npm test'`,
  `cat ${CLI}; npm test`,
  "claude-orchestrator-lease status && npm test",
  // Heavy words inside data (heredocs, quoted strings, comments) are ignored.
  "cat <<'EOF'\nnpm test\nEOF",
  'echo "a \\" ; npm test"',
  "ls # a; npm test",
  `gh issue create --title "Lease" --body "$(cat <<'EOF'\ngit push origin HEAD\nmake sure it works\nnpm test\nEOF\n)"`,
  'echo "git push origin HEAD"',
  "ls # git push origin HEAD",
  'echo "${FOO:-"a && npm test"}"',
  // Light informational, help, version, and dry-run invocations of heavy tools.
  "xcodebuild -version", "xcrun xcodebuild -version", "xcodebuild -list", "xcodebuild -list -project App.xcodeproj",
  "xcodebuild -showsdks", "xcodebuild -showBuildSettings -scheme App", "xcodebuild -showdestinations -scheme App",
  "xcodebuild -checkFirstLaunchStatus", "xcodebuild -usage", "xcodebuild -help",
  "make -n", "make --dry-run test", "make --just-print", "make --recon", "make --version", "make -v", "make -h", "make --help", "make help",
  "./gradlew --version", "./gradlew -v", "./gradlew --status", "./gradlew --stop", "./gradlew tasks", "./gradlew projects", "./gradlew help",
  "npm test --help", "npm install --dry-run", "pnpm install --dry-run", "yarn install --dry-run", "bun install --dry-run",
  "tsc --version", "tsc -h", "pytest --version", "pytest --collect-only", "pytest --co", "python3 -m pytest --collect-only", "uv run pytest --co",
  "swift test --list-tests", "swift test -l", "cargo build --help", "cargo test -V", "go test -h", "deno test --help",
  "git push --help", "git push -h", "git push --no-verify origin HEAD",
  // Light subcommands of added toolchains.
  "docker ps", "docker logs app", "docker info", "docker compose ps", "cmake -S . -B build", "swift package dump-package",
  "pnpm ls", "yarn info pkg", "bun --version",
  "git rebase main", 'git rebase -x "echo ok" main', "git rebase --help",
  "git bisect start", "git bisect good", "git bisect bad", "git bisect reset", "git bisect run --help",
  // Unclosed quotes do not execute trailing text.
  `FOO="a;b" echo "x npm test`,
];

vi.mock("../src/lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lease.js")>();
  return { ...actual, defaultLeaseOptions: vi.fn(actual.defaultLeaseOptions) };
});

describe("isHeavyCommand", () => {
  it.each(HEAVY)("matches %j", (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it.each(NOT_HEAVY)("does not match %j", (command) => {
    expect(isHeavyCommand(command)).toBe(false);
  });

  // `text(kb)` is about `kb` KB of the same adversarial shape.
  const rep = (unit: string, kb: number): string => unit.repeat(Math.ceil((kb * 1000) / unit.length));
  /** CPU milliseconds for one classification: CPU time leaves out the time a loaded machine spends preempting this process. */
  const cpuMs = (text: string): number => {
    const start = process.cpuUsage();
    isHeavyCommand(text);
    const { user, system } = process.cpuUsage(start);
    return (user + system) / 1000;
  };

  it.each<[string, (kb: number) => string, boolean]>([
    ["a;", (kb) => rep("a;", kb), false],
    ["a && ", (kb) => rep("a && ", kb), false],
    ["a(", (kb) => rep("a(", kb), false],
    ["'", (kb) => rep("'", kb), false],
    ["odd-quoted words", (kb) => rep("a' ", kb), false],
    ["odd-quoted words after )", (kb) => `a) ${rep("b' ", kb)}`, false],
    ["unquoted words after )", (kb) => `a) ${rep("b ", kb)}`, false],
    ["glued tails", (kb) => rep("a)b' ", kb), false],
    ["glued tails ending in a heavy command", (kb) => `${rep("a)b' ", kb)}\nnpm test`, true],
    ["a multi-word tail before npm test", (kb) => `X="a $(b) ${rep("c ", kb)}d" npm test`, true],
    ["bash options before -c", (kb) => `bash ${rep("-e ", kb)}-c 'npm test'`, true],
    ["bash options with no -c", (kb) => `bash ${rep("-o pipefail ", kb)}x`, false],
    ["timeout options", (kb) => `timeout ${rep("-k 5 ", kb)}600 npm test`, true],
    ["nice options", (kb) => `nice ${rep("-10 ", kb)}ls`, false],
    ["env options", (kb) => `env ${rep("-u A ", kb)}npm test`, true],
    ["npm valued options", (kb) => `npm ${rep("--prefix a ", kb)}test`, true],
    ["npm valued options with no subcommand", (kb) => `npm ${rep("-w ", kb)}x`, false],
    ["npm quoted options", (kb) => `npm ${rep("-w 'a b' ", kb)}dev`, false],
    ["npm odd-quoted options", (kb) => `npm ${rep("-w ' ", kb)}x`, false],
    ["npx flags", (kb) => `npx ${rep("-y ", kb)}vitest`, true],
    ["quoted tokens after npm", (kb) => `npm ${rep('"a" ', kb)}`, false],
    ["quoted git options", (kb) => `git${rep(" -c 'x'", kb)} pull`, false],
    ["quoted spans in a git option value", (kb) => `git -c a${rep("'x y'b", kb)} push`, true],
    // The main loop over a segment's tokens: prefix words, assignments and wrappers, each followed by the command word.
    ["prefix-word chains", (kb) => `${rep("nohup exec command ", kb)}npm test`, true],
    ["assignment chains", (kb) => `${rep("A=1 ", kb)}ls`, false],
    ["quoted multi-word assignment values", (kb) => `${rep('A="x y" ', kb)}ls`, false],
    ["wrapper chains", (kb) => `${rep("env nice time ", kb)}ls`, false],
    ["nested command substitutions with spaces", (kb) => { const k = Math.ceil((kb * 1000) / 13); return `${'$(echo "a '.repeat(k)}${'")'.repeat(k)}`; }, false],
  ])("classifies 80 KB of %s in well under a second, and in time that grows linearly", (_name, text, expected) => {
    // A loose absolute budget, so a loaded machine running the whole suite in parallel stays green: the linear
    // matcher takes a few ms here, while the quadratic and exponential versions it replaced take seconds to minutes.
    // The assertions are the guard; the 60 s test timeout is only a backstop, because one row runs the matcher up to 43
    // times and a loaded machine has taken longer than the 5 s default for that.
    const start = performance.now();
    expect(isHeavyCommand(text(80))).toBe(expected);
    expect(performance.now() - start).toBeLessThan(1000);
    // Eight times the text takes about eight times as long when linear and sixty-four times as long when quadratic, so
    // the bound sits between them at 24, about three times from each. Each attempt interleaves seven small and seven
    // large runs and compares their fastest CPU times, so load swings fall on both sides; the ratio passes if any of three
    // attempts does (the loop stops at the first), and a super-linear slowdown fails all of them.
    const [large, small] = [text(80), text(10)];
    let ratio = Infinity;
    for (let attempt = 0; attempt < 3 && ratio >= 24; attempt++) {
      let [l, sm] = [Infinity, Infinity];
      for (let n = 0; n < 7; n++) {
        sm = Math.min(sm, cpuMs(small));
        l = Math.min(l, cpuMs(large));
      }
      ratio = Math.min(ratio, l / Math.max(sm, 0.05));
    }
    expect(ratio).toBeLessThan(24);
  }, 60_000);

  it.each([
    ["300 quoted assignments before npm test", `${'NAME="x" '.repeat(300)}npm test`, true],
    ["300 quoted assignments before ls", `${'NAME="x" '.repeat(300)}ls`, false],
    ["28 quoted git options before pull", `git${" -c 'x'".repeat(28)} pull`, false],
    ["28 quoted npm options before dev", `npm${" -w 'x'".repeat(28)} dev`, false],
  ])("classifies %s in well under a second", (_name, text, expected) => {
    const start = performance.now();
    expect(isHeavyCommand(text)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(1000);
  });

  it("adds extra patterns after the same prefix, and ignores one that is not a regex", () => {
    expect(isHeavyCommand("buck2 test //...")).toBe(false);
    expect(isHeavyCommand("buck2 test //...", ["buck2 (?:build|test)"])).toBe(true);
    expect(isHeavyCommand("FOO=1 ./buck2 build x", ["buck2 (?:build|test)"])).toBe(true);
    expect(isHeavyCommand("git lfs pull", ["git lfs pull"])).toBe(true);
    expect(isHeavyCommand("npm test", ["("])).toBe(true);
    expect(isHeavyCommand("ls", ["("])).toBe(false);
  });
});

describe("git push pre-push hook classification (#339)", () => {
  let root: string;
  let repoNoHook: string;
  let repoNonExecHook: string;
  let repoExecHook: string;
  let repoRelHooksPath: string;
  let repoAbsHooksPath: string;
  let repoEmptyHooksPath: string;
  let worktreeWithHook: string;
  let worktreeNoHook: string;
  let nonRepoDir: string;

  const initRepo = (dir: string): void => {
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", dir]);
    execFileSync("git", ["-C", dir, "config", "user.email", "test@example.com"]);
    execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
    writeFileSync(join(dir, "a.txt"), "hello\n");
    execFileSync("git", ["-C", dir, "add", "a.txt"]);
    execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  };

  const writeHook = (file: string, executable: boolean): void => {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, "#!/bin/sh\nexit 0\n");
    chmodSync(file, executable ? 0o755 : 0o644);
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "lease-hook-git-"));
    repoNoHook = join(root, "no-hook");
    initRepo(repoNoHook);
    writeHook(join(repoNoHook, ".git/hooks/pre-commit"), true);
    writeHook(join(repoNoHook, ".git/hooks/commit-msg"), true);

    repoNonExecHook = join(root, "non-exec");
    initRepo(repoNonExecHook);
    writeHook(join(repoNonExecHook, ".git/hooks/pre-push"), false);

    repoExecHook = join(root, "exec-hook");
    initRepo(repoExecHook);
    writeHook(join(repoExecHook, ".git/hooks/pre-push"), true);

    repoRelHooksPath = join(root, "rel-hooks-path");
    initRepo(repoRelHooksPath);
    writeHook(join(repoRelHooksPath, ".githooks/pre-push"), true);
    execFileSync("git", ["-C", repoRelHooksPath, "config", "core.hooksPath", ".githooks"]);

    const absHooksDir = join(root, "shared-hooks");
    writeHook(join(absHooksDir, "pre-push"), true);
    repoAbsHooksPath = join(root, "abs-hooks-path");
    initRepo(repoAbsHooksPath);
    execFileSync("git", ["-C", repoAbsHooksPath, "config", "core.hooksPath", absHooksDir]);

    const emptyHooksDir = join(root, "empty-hooks");
    mkdirSync(emptyHooksDir, { recursive: true });
    repoEmptyHooksPath = join(root, "empty-hooks-path");
    initRepo(repoEmptyHooksPath);
    writeHook(join(repoEmptyHooksPath, ".git/hooks/pre-push"), true);
    execFileSync("git", ["-C", repoEmptyHooksPath, "config", "core.hooksPath", emptyHooksDir]);

    worktreeWithHook = join(root, "wt-with-hook");
    execFileSync("git", ["-C", repoExecHook, "worktree", "add", "-q", "-b", "wt-branch", worktreeWithHook]);

    worktreeNoHook = join(root, "wt-no-hook");
    execFileSync("git", ["-C", repoNoHook, "worktree", "add", "-q", "-b", "wt-branch", worktreeNoHook]);

    nonRepoDir = join(root, "not-a-repo");
    mkdirSync(nonRepoDir, { recursive: true });
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it.each<[string, () => { command: string; cwd: string }, boolean]>([
    ["push in a repo with only pre-commit/commit-msg hooks", () => ({ command: "git push origin HEAD", cwd: repoNoHook }), false],
    ["push in a repo with a non-executable pre-push hook", () => ({ command: "git push origin HEAD", cwd: repoNonExecHook }), false],
    ["push in a repo with an executable .git/hooks/pre-push", () => ({ command: "git push origin HEAD", cwd: repoExecHook }), true],
    ["push in a repo with relative core.hooksPath pre-push", () => ({ command: "git push origin HEAD", cwd: repoRelHooksPath }), true],
    ["push in a repo with absolute core.hooksPath pre-push", () => ({ command: "git push origin HEAD", cwd: repoAbsHooksPath }), true],
    ["push when core.hooksPath overrides .git/hooks with an empty dir", () => ({ command: "git push origin HEAD", cwd: repoEmptyHooksPath }), false],
    ["push in a worktree whose common dir has an executable pre-push", () => ({ command: "git push origin HEAD", cwd: worktreeWithHook }), true],
    ["push in a worktree whose common dir has no pre-push", () => ({ command: "git push origin HEAD", cwd: worktreeNoHook }), false],
    ["push with --no-verify in a repo with an executable pre-push", () => ({ command: "git push --no-verify origin HEAD", cwd: repoExecHook }), false],
    ["push with -- --no-verify (after --, not a flag)", () => ({ command: "git push origin -- --no-verify", cwd: repoExecHook }), true],
    ["git -C <dir> push resolves <dir> with hook, not cwd without hook", () => ({ command: `git -C '${repoExecHook}' push`, cwd: repoNoHook }), true],
    ["git -C <dir> push resolves <dir> without hook, not cwd with hook", () => ({ command: `git -C '${repoNoHook}' push`, cwd: repoExecHook }), false],
    ["git --no-pager -C <dir> push handles other global options", () => ({ command: `git --no-pager -C '${repoNoHook}' push origin HEAD`, cwd: repoExecHook }), false],
    ["git -c core.hooksPath=... push honors inline -c config", () => ({ command: `git -c core.hooksPath=.githooks push`, cwd: repoRelHooksPath }), true],
    ["unresolvable repo (not a git dir) stays heavy", () => ({ command: "git push origin HEAD", cwd: nonRepoDir }), true],
    ["unresolvable repo (missing -C dir) stays heavy", () => ({ command: `git -C '${join(root, "does-not-exist")}' push`, cwd: repoNoHook }), true],
    ["heredoc mentioning git push is not heavy", () => ({ command: `gh issue create --title t --body "$(cat <<'EOF'\ngit push origin HEAD\nEOF\n)"`, cwd: repoExecHook }), false],
    ["quoted string mentioning git push is not heavy", () => ({ command: 'echo "git push origin HEAD"', cwd: repoExecHook }), false],
  ])("%s", (_name, make, expected) => {
    const { command, cwd } = make();
    expect(isHeavyCommand(command, [], () => false, { cwd })).toBe(expected);
  });

  it("never calls the git hook probe for non-push commands or --no-verify", () => {
    const probe = vi.fn(() => true);
    for (const cmd of ["npm test", "ls", "git status", "git commit -m 'git push'", "git push --no-verify", `cat <<'EOF'\ngit push\nEOF`]) {
      isHeavyCommand(cmd, [], () => false, { cwd: repoExecHook, hasGitHook: probe });
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("treats a failed probe (undefined) as heavy", () => {
    expect(isHeavyCommand("git push", [], () => false, { cwd: repoNoHook, hasGitHook: () => undefined })).toBe(true);
  });
});

describe("heavy-queue run", () => {
  const multi = "heavy-queue run --label x -- npm ci && npm test";
  const quotedShell = "heavy-queue run --label x --shell 'npm run lint && npm test'";
  const single = "heavy-queue run --label x --shell 'npm test'";
  const log = "cat ~/.local/share/heavy-queue/queue.log; npm test";
  const shimmed = (yes: boolean) => () => yes;

  it.each<[string, string, boolean, boolean]>([
    ["a quoted --shell argument, Python script installed", quotedShell, false, false],
    ["a quoted --shell argument, shim installed", quotedShell, true, false],
    ["the full path, shim installed", `~/.local/share/heavy-queue/heavy-queue run --label x -- npm ci && npm test`, true, false],
    ["the full path, Python script installed", `~/.local/share/heavy-queue/heavy-queue run --label x -- npm ci && npm test`, false, true],
    ["a single command, Python script installed", single, false, false],
    ["a single command, shim installed", single, true, false],
    ["reading the queue log before a heavy command, shim installed", log, true, true],
    ["reading the queue log before a heavy command, Python script installed", log, false, true],
  ])("%s", (_name, command, shim, expected) => {
    expect(isHeavyCommand(command, [], shimmed(shim))).toBe(expected);
  });

  it("reads the path only for a command that names heavy-queue run", () => {
    const probe = vi.fn(() => true);
    isHeavyCommand("npm test", [], probe);
    isHeavyCommand("cat heavy-queue; npm test", [], probe);
    expect(probe).not.toHaveBeenCalled();
    isHeavyCommand(multi, [], probe);
    expect(probe).toHaveBeenCalledTimes(1);
  });

  describe("shim detection through isHeavyHookCall", () => {
    let dir: string;
    let queue: string;
    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "lease-hook-hq-"));
      queue = join(dir, "heavy-queue");
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const stdin = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: multi } });
    const on = { CO_LEASE_HOOK: "on" };

    it.each<[string, string | undefined, boolean]>([
      ["the Python script", "#!/usr/bin/python3 -I\nprint('heavy-queue')\n", true],
      ["the sh shim", "#!/bin/sh\nexec node /repo/dist/src/cli-heavy-queue.js \"$@\"\n", false],
      ["no file", undefined, true],
    ])("with %s at the path", (_name, text, expected) => {
      if (text !== undefined) writeFileSync(queue, text);
      expect(isHeavyHookCall(stdin, on, queue)).toBe(expected);
    });

    it("treats an unreadable path (a directory) as no shim", () => {
      expect(isHeavyHookCall(stdin, on, dir)).toBe(true);
    });
  });
});

describe("isHeavyHookCall", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "lease-hook-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const call = (command: unknown, over: Record<string, unknown> = {}): string =>
    JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, session_id: "s", ...over });
  const on = { CO_LEASE_HOOK: "on" };

  it.each<[string, string, NodeJS.ProcessEnv, boolean]>([
    ["a heavy Bash call with the gate on", call("npm test"), on, true],
    ["a light Bash call", call("ls"), on, false],
    ["the gate unset", call("npm test"), {}, false],
    ["the gate off", call("npm test"), { CO_LEASE_HOOK: "off" }, false],
    ["the gate set to something else", call("npm test"), { CO_LEASE_HOOK: "1" }, false],
    ["a non-Bash tool", call("npm test", { tool_name: "Edit" }), on, false],
    ["a PostToolUse event", call("npm test", { hook_event_name: "PostToolUse" }), on, false],
    ["a command that is not a string", call(["npm", "test"]), on, false],
    ["no tool_input", JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash" }), on, false],
    ["JSON null", "null", on, false],
    ["malformed JSON", "{not json", on, false],
    ["empty stdin", "", on, false],
  ])("%s", (_name, stdin, env, expected) => {
    expect(isHeavyHookCall(stdin, env)).toBe(expected);
  });

  it("reads extra patterns from CO_LEASE_PATTERNS_FILE and survives a bad file", () => {
    const file = join(dir, "patterns.json");
    writeFileSync(file, JSON.stringify(["buck2 (?:build|test)", 7]));
    expect(isHeavyHookCall(call("buck2 test //..."), { ...on, CO_LEASE_PATTERNS_FILE: file })).toBe(true);
    expect(isHeavyHookCall(call("buck2 test //..."), on)).toBe(false);
    writeFileSync(file, "{not json");
    expect(isHeavyHookCall(call("npm test"), { ...on, CO_LEASE_PATTERNS_FILE: file })).toBe(true);
    expect(isHeavyHookCall(call("npm test"), { ...on, CO_LEASE_PATTERNS_FILE: join(dir, "missing.json") })).toBe(true);
  });
});

describe("runHook", () => {
  const io = (stdin: () => Promise<string>, env: NodeJS.ProcessEnv = { CO_LEASE_HOOK: "on" }) => {
    const out: string[] = [];
    return { out, io: { env, readStdin: stdin, out: (t: string) => void out.push(t) } };
  };

  it.each<[string, () => Promise<string>]>([
    ["a heavy call", async () => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "npm test" } })],
    ["malformed input", async () => "{"],
    ["a stdin that throws", async () => { throw new Error("EIO"); }],
  ])("exits 0 and prints nothing for %s", async (_name, stdin) => {
    const { out, io: deps } = io(stdin);
    expect(await runHook([], deps)).toBe(0);
    expect(out).toEqual([]);
  });

  it("does not read stdin for --print-settings-entry, and prints the entries as JSON", async () => {
    const { out, io: deps } = io(async () => { throw new Error("stdin read"); });
    expect(await runHook(["--print-settings-entry"], deps)).toBe(0);
    expect(JSON.parse(out.join(""))).toEqual(settingsEntries());
  });
});

describe("settingsEntries", () => {
  const entries = settingsEntries("/opt/it's here/dist/src/cli-lease.js");
  const commandOf = (event: "PreToolUse" | "PostToolUse" | "PostToolUseFailure"): string => entries.hooks[event][0]!.hooks[0]!.command;

  it("has the three Bash entries, with the long timeout on PreToolUse only", () => {
    expect(Object.keys(entries.hooks)).toEqual(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);
    for (const list of Object.values(entries.hooks)) expect(list.map((e) => e.matcher)).toEqual(["Bash"]);
    expect(entries.hooks.PreToolUse[0]!.hooks[0]).toMatchObject({ type: "command", timeout: 500 });
    expect(entries.hooks.PostToolUse[0]!.hooks[0]).not.toHaveProperty("timeout");
    expect(entries.hooks.PostToolUseFailure[0]!.hooks[0]).not.toHaveProperty("timeout");
  });

  it("delegates via exec /bin/sh to the shell-quoted entry script after the gate, with pre/post mode", () => {
    for (const [event, mode] of [["PreToolUse", "pre"], ["PostToolUse", "post"], ["PostToolUseFailure", "post"]] as const) {
      const command = commandOf(event);
      expect(command).toMatch(/^\[ "\$\{CO_LEASE_HOOK:-\}" = on \] \|\| exit 0; \[ -f '\/opt\/it'\\''s here\/dist\/src\/lease-hook-entry\.sh' \] \|\| \{ [^}]+>&2; exit 0; \}; exec \/bin\/sh '\/opt\/it'\\''s here\/dist\/src\/lease-hook-entry\.sh' (pre|post)$/);
      expect(command.endsWith(` ${mode}`)).toBe(true);
    }
    const script = hookEntryScript("/opt/it's here/dist/src/cli-lease.js");
    expect(script).toContain("cli='/opt/it'\\''s here/dist/src/cli-lease.js'");
    expect(script).toContain("LC_ALL=C grep -qE '");
    expect(script).toContain("CO_LEASE_SESSION_PID=$sp exec node \"$cli\" hook");
  });

  // The pre-filter runs real `grep -E` on the whole hook JSON, so it sees the command as JSON encodes it (`\t`, `\n`, `\"`).
  const prefilter = (payload: unknown): boolean => {
    const words = preFilterWords();
    const input = JSON.stringify(payload);
    const grep = spawnSync("grep", ["-qE", words], { input }).status === 0;
    // The words must read the same as a JS RegExp, so no POSIX classes (`[[:alnum:]]`) or `\s`.
    expect(new RegExp(words).test(input), `JS RegExp disagrees with grep -E on ${input}`).toBe(grep);
    return grep;
  };
  const payloads = (command: string, output = ""): Record<string, unknown>[] =>
    ["PreToolUse", "PostToolUse", "PostToolUseFailure"].map((hook_event_name) => ({
      hook_event_name, tool_name: "Bash", tool_input: { command }, ...(hook_event_name === "PreToolUse" ? {} : { tool_response: { stdout: output } }),
    }));

  it.each([
    ...HEAVY,
    // Words separated by a tab or a continuation, and quoted words: JSON encodes each differently from a space.
    "go\tbuild ./...", "node\t--test", "uv\trun\tpytest", "git\tpush", "cargo \\\n  test", 'go "test" ./...', "python3\t-m\tpytest", "pip\tinstall .",
  ])("filters in %j, on every event", (command) => {
    for (const payload of payloads(command)) expect(prefilter(payload), JSON.stringify(payload)).toBe(true);
  });

  it.each([
    "git status", "git diff", "git log --oneline", "git pull", "ls node_modules", "cat tsconfig.json", "ls", "cat package.json", "cat Makefile", "ls scripts", "echo hi",
    "go run main.go", "uv --version", "node server.js", "swift --version", "cargo fmt", "ls scripts/cidr",
  ])("does not filter in %j, on any event", (command) => {
    for (const payload of payloads(command)) expect(prefilter(payload), JSON.stringify(payload)).toBe(false);
  });

  it.each(["3 days ago", "category: Google", "tsconfig.json\nvitest.config.ts"])("does not filter on a Post event whose output is %j", (output) => {
    for (const payload of payloads("ls", output).slice(1)) expect(prefilter(payload), JSON.stringify(payload)).toBe(false);
  });
});

describe("hook events", () => {
  const SESSION = 7001;
  const DENY_BACKGROUND = "lease: run heavy commands in the foreground so the lease can track them";
  let tmp: string;
  let dir: string;
  let fake: FakeLeaseClock;
  let alive: Set<number>;
  let scripted: ScriptedLease;
  let events: LeaseEvent[];
  let level: "normal" | "warning" | "critical";

  const holderFile = (id: string): string => join(dir, "holders", `${id}.json`);
  const holders = (): string[] => (existsSync(join(dir, "holders")) ? readdirSync(join(dir, "holders")).sort() : []);
  const call = (event: string, over: Record<string, unknown> = {}, input: Record<string, unknown> = {}): string =>
    JSON.stringify({ hook_event_name: event, tool_name: "Bash", tool_use_id: "toolu_1", cwd: "/work", tool_input: { command: "npm test", ...input }, ...over });
  const pre = (input: Record<string, unknown> = {}, over: Record<string, unknown> = {}): string => call("PreToolUse", over, input);

  /** Runs the hook with the real option builder from `env`; only the clock, the sleeper, the liveness probe and the sampler are scripted. */
  const run = async (stdin: string, envOver: NodeJS.ProcessEnv = {}, lease: Partial<LeaseOptions> = {}): Promise<{ code: number; out: string }> => {
    const env = isolatedLeaseEnv(dir, { CO_LEASE_HOOK: "on", CO_LEASE_SESSION_PID: String(SESSION), BASH_DEFAULT_TIMEOUT_MS: undefined, ...envOver });
    let out = "";
    // The directory, policy and warner come from `env` (the real builder); the scripted rest is injected.
    const { dir: _dir, policy: _policy, warn: _warn, ...injected } = scripted.opts(lease);
    const code = await runHook([], {
      env,
      readStdin: async () => stdin,
      out: (t) => void (out += t),
      lease: injected,
    });
    return { code, out };
  };
  const admitted = (line: string): string => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: line } }) + "\n";
  const denied = (reason: string): string =>
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } }) + "\n";
  const record = (id: string): Record<string, unknown> => JSON.parse(readFileSync(holderFile(id), "utf8")) as Record<string, unknown>;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "lease-hook-ev-"));
    dir = join(tmp, "lease");
    level = "normal";
    scripted = scriptedLease(dir, { level: () => level, alive: [SESSION] });
    ({ clock: fake, alive, events } = scripted);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Fills the one slot with a detached holder that outlives a 450 s wait. */
  const fillSlot = (expiresIn = 600_000): void => {
    alive.add(7002);
    tryAcquireLease(
      scripted.opts(),
      { command: "npm test", cwd: "/", detached: { id: "hook-other", sessionPid: 7002, expiresAt: fake.ms + expiresIn } },
    );
  };

  describe("PreToolUse", () => {
    it("admits: a detached holder for the session, the admitted line as additionalContext, and no decision", async () => {
      const start = fake.ms;
      const { code, out } = await run(pre());
      expect(code).toBe(0);
      expect(out).toBe(admitted("lease: admitted after 0s (pressure=normal, 1/1 live)"));
      expect(JSON.parse(out).hookSpecificOutput).not.toHaveProperty("permissionDecision");
      expect(JSON.parse(out)).not.toHaveProperty("updatedInput");
      expect(record("hook-toolu_1")).toMatchObject({ id: "hook-toolu_1", pid: SESSION, cwd: "/work", expiresAt: start + 120_000 + 60_000 });
    });

    it("records the weight of a matching rule in GiB bytes, and none without a match", async () => {
      const weights = join(tmp, "weights.json");
      writeFileSync(weights, '[{"pattern":"^npm test","gb":2}]');
      await run(pre(), { CO_LEASE_WEIGHTS_FILE: weights });
      expect(record("hook-toolu_1").weight).toBe(2 * 2 ** 30);
      releaseHolder(scripted.opts(), "hook-toolu_1");
      await run(pre({ command: "npm ci" }), { CO_LEASE_WEIGHTS_FILE: weights });
      expect(record("hook-toolu_1")).not.toHaveProperty("weight");
    });

    // [description, tool_input.timeout, BASH_DEFAULT_TIMEOUT_MS, expected call timeout ms]
    it.each<[string, unknown, string | undefined, number]>([
      ["the call's own timeout", 300_000, "90000", 300_000],
      ["BASH_DEFAULT_TIMEOUT_MS when the call has none", undefined, "90000", 90_000],
      ["120 000 when neither is set", undefined, undefined, 120_000],
      ["120 000 when the env value is not a number", undefined, "soon", 120_000],
      ["120 000 when the call's timeout is not a positive number", -5, undefined, 120_000],
      ["the 600 000 cap for a larger timeout", 900_000, undefined, 600_000],
    ])("sets expiresAt from %s plus 60 s", async (_name, timeout, envDefault, expected) => {
      const start = fake.ms;
      await run(pre(timeout === undefined ? {} : { timeout }), { BASH_DEFAULT_TIMEOUT_MS: envDefault });
      expect(record("hook-toolu_1").expiresAt).toBe(start + expected + 60_000);
    });

    it("keeps a holder at the 600 s cap live through a backward clock step of up to 90 s", async () => {
      await run(pre({ timeout: 600_000 }));
      fake.ms -= 90_000;
      expect(leaseStatus(scripted.opts()).live.map((h) => h.id)).toEqual(["hook-toolu_1"]);
    });

    it("counts expiresAt from admission, so a long wait does not eat the call's time", async () => {
      fillSlot();
      fake.onSleep = () => {
        if (fake.sleeps.length === 3) releaseHolder(scripted.opts(), "hook-other");
      };
      const { out } = await run(pre());
      expect(out).toMatch(/^\{"hookSpecificOutput":\{"hookEventName":"PreToolUse","additionalContext":"lease: admitted after [1-9]\d*s /);
      expect(record("hook-toolu_1").expiresAt).toBe(fake.ms + 180_000);
    });

    it("denies a full disk with the do-not-rerun line, not the no-slot line", async () => {
      const restore = failFsCall("openSync", (p) => p.endsWith(".mutex"), "ENOSPC");
      try {
        const { out } = await run(pre());
        expect(out).toBe(denied("lease: the disk is full (ENOSPC); free space before running heavy commands — do not rerun"));
      } finally {
        restore();
      }
    });

    it("denies with the exact no-slot line when no slot frees within 450 s", async () => {
      fillSlot();
      const { code, out } = await run(pre());
      expect(code).toBe(0);
      expect(out).toBe(denied("lease: no slot after 450s (pressure=normal, capacity 1, 1 live: 7002 npm test); rerun the command — this is not a test failure"));
      expect(holders()).toEqual(["hook-other.json"]);
      expect(events).toContainEqual(expect.objectContaining({ type: "timeout", refused: "max-wait", waitedMs: 450_000, class: "heavy", blockedMs: expect.any(Object) }));
    });

    it("denies at critical, whatever the lease directory", async () => {
      level = "critical";
      const { out } = await run(pre(), { CO_LEASE_DIR: unwritableLeaseDir(tmp) });
      expect(out).toBe(denied("lease: no slot after 450s (pressure=critical, capacity 0, 0 live: none); rerun the command — this is not a test failure"));
    });

    it("denies run_in_background for a heavy command, without taking a slot or waiting", async () => {
      const { out } = await run(pre({ run_in_background: true }));
      expect(out).toBe(denied(DENY_BACKGROUND));
      expect(holders()).toEqual([]);
      expect(fake.sleeps).toEqual([]);
    });

    it("lets a light command run_in_background through silently", async () => {
      expect(await run(pre({ command: "ls", run_in_background: true }))).toEqual({ code: 0, out: "" });
    });

    it("admits git push without a slot when the repo has no pre-push hook, and leases it when one exists", async () => {
      let out = "";
      const env = isolatedLeaseEnv(dir, { CO_LEASE_HOOK: "on", CO_LEASE_SESSION_PID: String(SESSION) });
      const { dir: _dir, policy: _policy, warn: _warn, ...injected } = scripted.opts();
      await runHook([], {
        env,
        readStdin: async () => pre({ command: "git push origin HEAD" }),
        out: (t) => void (out += t),
        lease: injected,
        hasGitHook: () => false,
      });
      expect(out).toBe("");
      expect(holders()).toEqual([]);

      await runHook([], {
        env,
        readStdin: async () => pre({ command: "git push origin HEAD" }),
        out: (t) => void (out += t),
        lease: injected,
        hasGitHook: () => true,
      });
      expect(out).toBe(admitted("lease: admitted after 0s (pressure=normal, 1/1 live)"));
      expect(holders()).toEqual(["hook-toolu_1.json"]);
    });

    it.each<[string, string, NodeJS.ProcessEnv]>([
      ["a light command", pre({ command: "ls" }), {}],
      ["the gate off", pre(), { CO_LEASE_HOOK: "" }],
      ["a non-Bash tool", pre({}, { tool_name: "Edit" }), {}],
      ["no session PID", pre(), { CO_LEASE_SESSION_PID: undefined }],
      ["a session PID that is not a PID", pre(), { CO_LEASE_SESSION_PID: "0" }],
      ["malformed input", "{", {}],
    ])("prints nothing and takes no slot for %s", async (_name, stdin, env) => {
      expect(await run(stdin, env)).toEqual({ code: 0, out: "" });
      expect(holders()).toEqual([]);
    });

    it("fails open below critical when the directory is unwritable: no holder, no output", async () => {
      expect(await run(pre(), { CO_LEASE_DIR: unwritableLeaseDir(tmp) })).toEqual({ code: 0, out: "" });
      expect(events).toContainEqual(expect.objectContaining({ type: "fail-open", reason: "io-error", class: "heavy" }));
      expect(holders()).toEqual([]);
    });
  });

  describe.each(["PostToolUse", "PostToolUseFailure"])("%s", (event) => {
    it("releases hook-<tool_use_id> silently, once, with one release event", async () => {
      await run(pre());
      fake.ms += 5_000;
      expect(await run(call(event))).toEqual({ code: 0, out: "" });
      expect(holders()).toEqual([]);
      expect(await run(call(event))).toEqual({ code: 0, out: "" });
      expect(events.filter((e) => e.type === "release")).toEqual([{ type: "release", id: "hook-toolu_1", heldMs: 5_000, class: "heavy" }]);
    });

    it("leaves another call's holder alone, and does nothing with the gate off", async () => {
      await run(pre({}, { tool_use_id: "toolu_2" }));
      await run(call(event));
      await run(call(event, { tool_use_id: "toolu_2" }), { CO_LEASE_HOOK: "" });
      expect(holders()).toEqual(["hook-toolu_2.json"]);
    });
  });

  describe("tool_use_id", () => {
    const BAD: [string, unknown][] = [
      ["a slash", "a/b"], ["a parent segment", "../escape"], ["dots only", ".."], ["a leading slash", "/etc/x"], ["a dot", "a.b"], ["a space", "a b"],
      ["empty", ""], ["129 characters", "x".repeat(129)], ["a number", 7], ["null", null],
    ];
    it.each(BAD)("creates and removes nothing for %s, on all three events", async (_name, id) => {
      await run(pre({}, { tool_use_id: "toolu_keep" }));
      writeFileSync(join(dir, "victim.json"), "{}");
      const before = [holders(), readdirSync(dir).sort()];
      for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"]) {
        expect(await run(call(event, { tool_use_id: id }))).toEqual({ code: 0, out: "" });
      }
      expect([holders(), readdirSync(dir).sort()]).toEqual(before);
    });

    it("accepts 128 characters of letters, digits, underscore and hyphen", async () => {
      const id = `${"aZ09_-".repeat(22)}ab`.slice(0, 128);
      await run(pre({}, { tool_use_id: id }));
      expect(holders()).toEqual([`hook-${id}.json`]);
    });
  });

  describe("configuration errors", () => {
    it("exits 0 with no output for a relative CO_LEASE_DIR, and writes nothing to stderr", async () => {
      const stderr = vi.spyOn(process.stderr, "write");
      expect(await run(pre(), { CO_LEASE_DIR: "relative/dir" })).toEqual({ code: 0, out: "" });
      expect(stderr).not.toHaveBeenCalled();
    });

    it.each(["PreToolUse", "PostToolUse", "PostToolUseFailure"])("prints nothing to stderr on %s for a bad CO_LEASE_SLOTS and CO_PRESSURE_OVERRIDE and an unwritable directory", async (event) => {
      const stderr = vi.spyOn(process.stderr, "write");
      const { code, out } = await run(call(event), { CO_LEASE_SLOTS: "many", CO_PRESSURE_OVERRIDE: "bogus", CO_LEASE_DIR: unwritableLeaseDir(tmp) }, { level: undefined });
      expect(code).toBe(0);
      expect(out === "" || JSON.parse(out).hookSpecificOutput !== undefined).toBe(true);
      expect(stderr).not.toHaveBeenCalled();
    });

    it("parses stdin once", async () => {
      const stdin = pre();
      const parse = vi.spyOn(JSON, "parse");
      await run(stdin);
      expect(parse.mock.calls.filter(([text]) => text === stdin)).toHaveLength(1);
    });

    it.each(["PreToolUse", "PostToolUse", "PostToolUseFailure"])("builds the lease options once on %s", async (event) => {
      vi.mocked(defaultLeaseOptions).mockClear();
      await run(call(event));
      expect(defaultLeaseOptions).toHaveBeenCalledTimes(1);
    });

    // The lease refuses a PID of 2^31, so the hook treats the session as unusable and stays inert.
    it("does not deny run_in_background with a session PID the lease would refuse", async () => {
      expect(await run(pre({ run_in_background: true }), { CO_LEASE_SESSION_PID: "2147483648" })).toEqual({ code: 0, out: "" });
    });

    // A hook that cannot lease stays inert, background calls included.
    it.each<[string, NodeJS.ProcessEnv]>([
      ["a relative CO_LEASE_DIR", { CO_LEASE_DIR: "relative/dir" }],
      ["no CO_LEASE_SESSION_PID", { CO_LEASE_SESSION_PID: undefined }],
    ])("does not deny run_in_background with %s", async (_name, envOver) => {
      expect(await run(pre({ run_in_background: true }), envOver)).toEqual({ code: 0, out: "" });
    });
  });
});
