import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { isHeavyCommand, isSimulatorHookCommand, runsOnSimulator, settingsEntries } from "../src/lease-hook.js";

const SIM = "platform=iOS Simulator,name=iPhone 17";

/** Commands that run tests or apps on an iOS simulator: each takes the simulator slot and, since it is heavy too, a heavy slot. */
const SIMULATOR = [
  // xcodebuild with a test action and a simulator destination.
  `xcodebuild test -scheme App -destination '${SIM}'`,
  `xcrun xcodebuild test -scheme X -destination "${SIM},OS=latest"`,
  `xcodebuild test-without-building -xctestrun a.xctestrun -destination 'platform=iOS Simulator,id=ABCD-1234'`,
  `xcodebuild build-for-testing test -scheme X -destination '${SIM}'`,
  `xcodebuild clean test -scheme X -destination '${SIM}'`,
  `xcodebuild -scheme X -destination '${SIM}' test`,
  `xcodebuild test -destination 'generic/platform=iOS Simulator'`,
  `xcodebuild test -destination 'name=iPhone 17,platform=iOS Simulator'`,
  `xcodebuild test -destination=${SIM.replace(" ", "\\ ")}`,
  "xcodebuild test -destination platform=iOS\\ Simulator,name=iPhone",
  // An argv joined with spaces has lost its quotes.
  `xcodebuild test -destination ${SIM}`,
  // A bare id= destination is treated as a simulator.
  "xcodebuild -scheme X -destination 'id=1234-ABCD' test",
  "xcodebuild -scheme X -destination id=1234-ABCD test",
  'xcodebuild test -destination "id=1234-ABCD"',
  "xcodebuild test -sdk iphonesimulator -scheme X",
  // Around the command: wrappers, paths, assignments, pipes, redirects, other segments, shells.
  `NSUnbufferedIO=YES xcodebuild test -destination '${SIM}' | xcbeautify`,
  `set -o pipefail; xcodebuild test -destination '${SIM}' 2>&1 | tee log`,
  `cd app && xcodebuild test -destination '${SIM}'`,
  `env FOO=1 xcodebuild test -destination '${SIM}'`,
  `time xcrun xcodebuild test -destination '${SIM}'`,
  `/usr/bin/xcodebuild test -destination '${SIM}'`,
  `bash -c "xcodebuild test -destination '${SIM}'"`,
  `xcodebuild test \\\n  -scheme X \\\n  -destination '${SIM}'`,
  `if xcodebuild test -destination '${SIM}'; then echo ok; fi`,
  // A repo's own iOS test wrapper script.
  "scripts/ios-unit-tests.sh",
  "./scripts/ios-unit-tests.sh /logs/run",
  "bash scripts/ios-unit-tests.sh LOG_DIR",
  "scripts/ios-unit-tests.sh --filter FooTests",
  "cd /repo && scripts/ios-unit-tests.sh LOG",
  "/Users/me/project/scripts/ios-unit-tests.sh LOG",
  // A destination given through a variable is taken as a simulator.
  'xcodebuild test -scheme X -destination "$DEST"',
  "xcodebuild test -scheme X -destination $DEST",
  `DEST='${SIM}'; xcodebuild test -destination "$DEST"`,
  'xcodebuild test -destination "${DEST}"',
  // taskpolicy, alone and with the options that take an argument.
  "taskpolicy -b scripts/ios-unit-tests.sh LOG",
  `taskpolicy -b xcodebuild test -scheme X -destination '${SIM}'`,
  `/usr/sbin/taskpolicy -b -t 5 -c utility xcodebuild test -destination '${SIM}'`,
  "taskpolicy -l 3 -d throttle -g all xcrun simctl boot ABCD",
  // Booting a simulator.
  "xcrun simctl boot ABCD-1234",
  "simctl boot ABCD",
  'echo hi && xcrun simctl boot "iPhone 17"',
];

const NOT_SIMULATOR = [
  // A Mac destination is not a simulator command, whatever else it names.
  "xcodebuild test -scheme X -destination 'platform=macOS'",
  "xcodebuild test -scheme X -destination 'platform=macOS,arch=arm64'",
  "xcodebuild test -scheme X -destination 'platform=macOS,id=ABCD-1234'",
  "xcodebuild test -scheme X -destination 'platform=macOS,variant=Mac Catalyst'",
  "taskpolicy -b xcodebuild test -scheme X -destination 'platform=macOS'",
  // An option's value named test is not the action.
  `xcodebuild -scheme test -destination '${SIM}' build`,
  `xcodebuild -testPlan test -destination '${SIM}' build`,
  // A device is not a simulator.
  "xcodebuild test -scheme X -destination 'platform=iOS,name=My iPhone'",
  "xcodebuild test -scheme X -destination 'platform=iOS,id=00008110-0001'",
  // No test action: the build does not run on a simulator.
  `xcodebuild build -scheme X -destination '${SIM}'`,
  `xcodebuild build-for-testing -scheme X -destination '${SIM}'`,
  `xcodebuild archive -scheme X -destination '${SIM}'`,
  "xcodebuild -showBuildSettings",
  "xcodebuild test -scheme X",
  "xcodebuild test -destination-timeout 30 -scheme X",
  // Other tools and other simctl verbs.
  "swift test",
  "npm test",
  "xcrun simctl list",
  "xcrun simctl shutdown all",
  "xcrun simctl install booted App.app",
  "xcrun simctl bootstatus ABCD",
  // A script name is matched at the command word only.
  "scripts/ios-unit-tests.shx",
  "echo scripts/ios-unit-tests.sh",
  "git log -- scripts/ios-unit-tests.sh",
  "cat scripts/ios-unit-tests.sh",
  "scripts/ios-unit-tests.sh.bak",
  "",
  "ls",
];

describe("runsOnSimulator", () => {
  it.each(SIMULATOR)("matches %j", (command) => {
    expect(runsOnSimulator(command)).toBe(true);
  });

  it.each(NOT_SIMULATOR)("does not match %j", (command) => {
    expect(runsOnSimulator(command)).toBe(false);
  });

  it("stays linear on an adversarial command", () => {
    const text = `xcodebuild test ${"-destination x ".repeat(5000)}`;
    const start = process.cpuUsage();
    runsOnSimulator(text);
    const { user, system } = process.cpuUsage(start);
    expect((user + system) / 1000).toBeLessThan(500);
  });
});

describe("isSimulatorHookCommand", () => {
  it.each(SIMULATOR)("matches %j", (command) => {
    expect(isSimulatorHookCommand(command)).toBe(true);
  });

  it.each(NOT_SIMULATOR)("does not match %j", (command) => {
    expect(isSimulatorHookCommand(command)).toBe(false);
  });

  it.each([
    `claude-orchestrator-lease status; xcodebuild test -destination '${SIM}'`,
    "node dist/src/cli-lease.js --label x -- true; scripts/ios-unit-tests.sh LOG",
    "claude-orchestrator-heavy-queue status; scripts/ios-unit-tests.sh LOG",
  ])("is not a hook match for a command that names the CLI, though runsOnSimulator sees it: %j", (command) => {
    expect(isSimulatorHookCommand(command)).toBe(false);
    expect(runsOnSimulator(command)).toBe(true);
  });

  it("skips heavy-queue run only while the shim is installed", () => {
    const command = "heavy-queue run --label x -- scripts/ios-unit-tests.sh LOG; scripts/ios-unit-tests.sh LOG2";
    expect(isSimulatorHookCommand(command, () => true)).toBe(false);
    expect(isSimulatorHookCommand(command, () => false)).toBe(true);
  });
});

describe("isHeavyCommand with simulator commands", () => {
  it.each(SIMULATOR)("is heavy: %j", (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it.each(["xcodebuild build -scheme X", "npm test"])("keeps %j heavy", (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it.each(["xcrun simctl list", "xcrun simctl shutdown all", "scripts/ios-unit-tests.shx", "cat scripts/ios-unit-tests.sh"])("leaves %j light", (command) => {
    expect(isHeavyCommand(command)).toBe(false);
  });
});

describe("taskpolicy as a wrapper", () => {
  it.each(["taskpolicy -b npm test", "taskpolicy -t 5 -b swift test", "/usr/sbin/taskpolicy -b -c utility make", "taskpolicy -b scripts/ios-unit-tests.sh LOG"])("is heavy: %j", (command) => {
    expect(isHeavyCommand(command)).toBe(true);
  });

  it.each(["taskpolicy -b ls", "taskpolicy -p 123", "taskpolicy -b", "taskpolicy"])("is light: %j", (command) => {
    expect(isHeavyCommand(command)).toBe(false);
    expect(runsOnSimulator(command)).toBe(false);
  });
});

describe("the shell pre-filter", () => {
  const words = /grep -qE '([^']+)'/.exec(settingsEntries("/opt/co/dist/src/cli-lease.js").hooks.PreToolUse[0].hooks[0].command)![1]!;
  const filtered = (command: string): boolean => {
    const input = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } });
    const grep = spawnSync("grep", ["-qE", words], { input }).status === 0;
    expect(new RegExp(words).test(input), `JS RegExp disagrees with grep -E on ${input}`).toBe(grep);
    return grep;
  };

  it.each(SIMULATOR)("lets %j through to node", (command) => {
    expect(filtered(command)).toBe(true);
  });

  it.each(["xcrun simctl\tboot ABCD", "scripts/ios-unit-tests.sh\tLOG", "xcrun \\\n simctl boot X"])("lets the whitespace form %j through", (command) => {
    expect(filtered(command)).toBe(true);
  });

  it.each(["xcrun simctl list", "cat scripts/ios-unit-tests.shx", "ls scripts"])("does not filter in %j", (command) => {
    expect(filtered(command)).toBe(false);
  });
});
