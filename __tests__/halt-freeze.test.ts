import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { removeHalt, writeHalt } from "../src/halt.js";
import { FREEZE_MAX_PASSES, freezeJobs, HALT_LOCK, hasHaltRecords, resumeJobs, type FreezeReport, type ResumeReport } from "../src/halt-freeze.js";
import { readSuspensions, suspensionFile, suspensionOf, writeSuspension, type SuspensionRecord } from "../src/suspensions.js";
import { CALLER, FakeMachine, STARTED, type FakeProc } from "./helpers/fake-machine.js";

/** What a halt freezes and a resume continues, on a scripted process table (#390). */
let dir: string;
let m: FakeMachine;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "halt-freeze-")), "lease");
  m = new FakeMachine();
  writeHalt(dir, "video call", m.now);
});
afterEach(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

const input = () => ({ dir, holders: () => m.holders, deps: m.deps() });
const freeze = (): Promise<FreezeReport> => freezeJobs(input());
const resume = (): ResumeReport => resumeJobs(input());
const recorded = (): number[] => readSuspensions(dir).map((r) => r.pgid).sort((a, b) => a - b);
const stops = (): number[] => m.signals.filter(([, s]) => s === "SIGSTOP").map(([p]) => -p);
const conts = (): number[] => m.signals.filter(([, s]) => s === "SIGCONT").map(([p]) => -p);
const theirs = (pgid: number, by: string): SuspensionRecord => ({ pgid, by, reason: "x", at: new Date(m.now).toISOString(), remindAt: new Date(m.now).toISOString(), leader: null });

/** A job whose child (200) has a child in its own group (210), which has another (220); 205 shares the root group. */
function tree(): void {
  m.job("a", "s: tests", 150, 200);
  m.add({ pid: 205, ppid: 200, pgid: 200, command: "node runner" }, { pid: 210, ppid: 205, pgid: 210, command: "compile" }, { pid: 220, ppid: 210, pgid: 220, command: "linker" });
}

describe("freeze", () => {
  it("stops every group of a job's tree, parents first, and leaves its front end", async () => {
    tree();
    const report = await freeze();
    expect(stops()).toEqual([200, 210, 220]);
    expect(recorded()).toEqual([200, 210, 220]);
    expect(m.stopped()).toEqual([200, 205, 210, 220]);
    expect(report).toEqual({ frozen: [{ label: "s: tests", job: "a", ageSec: 90, groups: 3 }], left: [], unfrozen: [], suspended: [] });
  });

  it("writes each record, with its members and their start times, before its signal", async () => {
    tree();
    const seen: unknown[] = [];
    m.beforeSignal = (pid) => void seen.push(suspensionOf(dir, -pid));
    await freeze();
    expect(seen[0]).toMatchObject({ pgid: 200, by: "halt", reason: "video call", job: "a", label: "s: tests", leader: "/bin/sh -c npm test", members: [{ pid: 200, start: STARTED }, { pid: 205, start: STARTED }] });
    expect(seen).not.toContain(undefined);
  });

  it.each(["governor", "owner"])("leaves a group with a record of the %s's alone, and still freezes its descendants", async (who) => {
    tree();
    writeSuspension(dir, theirs(200, who === "governor" ? "lease" : "me"));
    await freeze();
    expect(stops()).toEqual([210, 220]);
    expect(suspensionOf(dir, 200)!.by).toBe(who === "governor" ? "lease" : "me");
    resume();
    expect(conts()).toEqual([220, 210]);
  });

  it("finds a child that changed group between the scan and the signal", async () => {
    tree();
    m.beforeSignal = (pid) => {
      if (pid === -200) m.proc(205).pgid = 205;
    };
    await freeze();
    expect(recorded()).toEqual([200, 205, 210, 220]);
    expect(m.stopped()).toEqual([200, 205, 210, 220]);
    resume();
    expect(m.stopped()).toEqual([]);
  });

  it("converges on a tree that forks between passes", async () => {
    m.job("a", "s: tests", 150, 200);
    let n = 0;
    m.afterScan = () => {
      if (n < 3 && !m.proc(200).stat) m.add({ pid: 300 + n, ppid: 200, pgid: 300 + n++, command: "worker" });
    };
    const report = await freeze();
    expect(report.unfrozen).toEqual([]);
    expect(recorded()).toEqual([200, 300]);
    expect(m.stopped()).toEqual([200, 300]);
  });

  it("stops at the bound and reports a group that will not stop", async () => {
    tree();
    let scans = 0;
    m.beforeScan = () => {
      scans++;
      m.proc(210).stat = "U";
    };
    const report = await freeze();
    expect(scans).toBeLessThanOrEqual(FREEZE_MAX_PASSES + 1);
    expect(report.unfrozen).toEqual([{ label: "s: tests", pgid: 210, why: "still running after the last pass" }]);
  });

  it("reads the holders again, so a child recorded late is frozen", async () => {
    m.job("a", "s: tests", 150, 200);
    const late = m.holders[0]!;
    m.holders = [{ ...late, childPid: undefined, pgid: undefined }];
    let scans = 0;
    m.afterScan = () => {
      if (++scans === 2) m.holders = [late];
    };
    await freeze();
    expect(stops()).toEqual([200]);
  });

  it("does nothing once the halt is lifted", async () => {
    tree();
    removeHalt(dir);
    await freeze();
    expect(m.signals).toEqual([]);
  });

  it("stops freezing when the halt is lifted part way, and continues what it stopped", async () => {
    tree();
    m.beforeSignal = (pid) => {
      if (pid !== -200) return;
      removeHalt(dir);
      m.add({ pid: 230, ppid: 205, pgid: 230, command: "new" });
    };
    await freeze();
    expect(stops()).not.toContain(230);
    expect(m.stopped()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("freezes again what a second halt finds running, and re-records nothing else", async () => {
    tree();
    await freeze();
    m.signals = [];
    await freeze();
    expect(m.signals).toEqual([]);
    m.add({ pid: 230, ppid: 210, pgid: 230, command: "new" });
    m.proc(220).stat = "S";
    await freeze();
    expect(stops()).toEqual([220, 230]);
  });

  it.each<[string, (ms: FakeMachine) => void]>([
    ["is this command's own group", (ms) => void (ms.proc(210).pgid = 60)],
    ["is an ancestor's group", (ms) => void (ms.proc(210).pgid = 50)],
    ["has another user's member", (ms) => ms.add({ pid: 211, ppid: 210, pgid: 210, uid: 0, command: "sudo x" })],
    ["holds the job's front end", (ms) => void (ms.proc(210).pgid = 150)],
  ])("never signals a group that %s", async (_name, arrange) => {
    tree();
    arrange(m);
    const report = await freeze();
    expect(stops()).toContain(200);
    expect(stops().filter((g) => [50, 60, 150, 210].includes(g))).toEqual([]);
    expect(report.unfrozen.map((u) => u.label)).toContain("s: tests");
  });

  it("refuses to signal anything when its own ancestry cannot be read", async () => {
    tree();
    m.remove(CALLER.shell);
    await expect(freeze()).rejects.toThrow("ancestry");
    expect(m.signals).toEqual([]);
  });

  it.each([["ESRCH"], ["EPERM"]])("does not report a group that vanished (%s)", async (code) => {
    tree();
    m.beforeSignal = (pid) => {
      if (pid !== -210) return;
      m.proc(210).stat = "Z";
      if (code === "ESRCH") m.remove(210);
      throw Object.assign(new Error(code), { code });
    };
    const report = await freeze();
    expect(report.unfrozen).toEqual([]);
    expect(recorded()).toEqual([200, 220]);
  });

  it("reports a signal that is refused, and keeps no record for it", async () => {
    tree();
    m.beforeSignal = (pid) => {
      if (pid === -210) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    };
    const report = await freeze();
    expect(report.unfrozen).toEqual([{ label: "s: tests", pgid: 210, why: "kill EPERM" }]);
    expect(recorded()).toEqual([200, 220]);
  });

  it.each<[string, string, boolean]>([
    ["xcodebuild", "/usr/bin/xcodebuild test", true],
    ["simctl", "xcrun simctl boot x", true],
    ["docker", "docker build .", true],
    ["podman", "/usr/local/bin/podman run x", true],
    ["ssh", "ssh build-box make", false],
  ])("leaves a job with a %s descendant running", async (tool, command, cancel) => {
    tree();
    m.job("b", "s: other", 160, 400);
    m.add({ pid: 410, ppid: 400, pgid: 410, command });
    const report = await freeze();
    expect(stops()).toEqual([200, 210, 220]);
    expect(report.left).toEqual([{ label: "s: other", ageSec: 90, pid: 160, why: tool, cancel }]);
  });

  it("continues what it froze of a job that turns out to run a tool it leaves alone", async () => {
    m.job("a", "s: tests", 150, 200);
    m.beforeSignal = (pid, signal) => {
      if (signal === "SIGSTOP" && pid === -200) m.add({ pid: 210, ppid: 200, pgid: 210, command: "docker run x" });
    };
    const report = await freeze();
    expect(m.stopped()).toEqual([]);
    expect(recorded()).toEqual([]);
    expect(report.frozen).toEqual([]);
    expect(report.left.map((l) => l.why)).toEqual(["docker"]);
  });

  it.each<[string, object, string]>([
    ["a hook command", { expiresAt: 1, pgid: undefined, childPid: undefined }, "hook command"],
    ["a run without its own process group", { pgid: undefined }, "not started by heavy-queue run"],
  ])("leaves %s running and lists it", async (_name, over, why) => {
    m.job("a", "s: hook", 150, 200);
    m.holders = [{ ...m.holders[0]!, ...over }];
    const report = await freeze();
    expect(m.signals).toEqual([]);
    expect(report.left).toEqual([{ label: "s: hook", ageSec: 90, pid: 150, why, cancel: false }]);
  });

  it("replaces a halt record left for an earlier group of the same id", async () => {
    tree();
    writeSuspension(dir, { ...theirs(210, "halt"), at: new Date(0).toISOString(), members: [{ pid: 210, start: STARTED - 60_000 }] });
    await freeze();
    expect(stops()).toContain(210);
    expect(Date.parse(suspensionOf(dir, 210)!.at)).toBeGreaterThan(STARTED);
    expect(suspensionOf(dir, 210)!.members).toEqual([{ pid: 210, start: STARTED }]);
  });
});

describe("resume", () => {
  const frozen = async (): Promise<void> => {
    tree();
    await freeze();
    m.signals = [];
    m.now += 120_000;
  };

  it("continues children before parents, removes each record and says how long", async () => {
    await frozen();
    expect(hasHaltRecords(dir)).toBe(true);
    const report = resume();
    expect(conts()).toEqual([220, 210, 200]);
    expect(recorded()).toEqual([]);
    expect(hasHaltRecords(dir)).toBe(false);
    expect(report).toMatchObject({ continued: [{ label: "s: tests", groups: 3, frozenSec: 120 }], gone: [], failed: [], strays: [] });
  });

  it("signals before it removes the record", async () => {
    await frozen();
    const had: boolean[] = [];
    m.beforeSignal = (pid) => void had.push(existsSync(suspensionFile(dir, -pid)));
    resume();
    expect(had).toEqual([true, true, true]);
  });

  it("does not signal a reused process group", async () => {
    await frozen();
    // Another process under the same id, outside the job's tree.
    Object.assign(m.proc(220), { start: STARTED + 60_000, ppid: 1, stat: "S" });
    const report = resume();
    expect(conts()).toEqual([210, 200]);
    expect(recorded()).toEqual([]);
    expect(report.gone).toEqual([{ label: "s: tests", groups: 1 }]);
  });

  it("reports a job that ended during the halt as gone", async () => {
    await frozen();
    m.remove(150, 200, 205, 210, 220);
    m.holders = [];
    const report = resume();
    expect(m.signals).toEqual([]);
    expect(report).toMatchObject({ continued: [], gone: [{ label: "s: tests", groups: 3 }] });
    expect(recorded()).toEqual([]);
  });

  it("continues a group whose leader has gone and whose other member remains", async () => {
    await frozen();
    m.remove(200);
    resume();
    expect(conts()).toEqual([220, 210, 200]);
  });

  it("continues a recorded member that was moved to another group", async () => {
    await frozen();
    // Its parent gone too, so only its record leads to it.
    Object.assign(m.proc(220), { pgid: 225, ppid: 1 });
    resume();
    expect(m.stopped()).toEqual([]);
  });

  it("keeps the record of a group it cannot continue, and a second run finishes", async () => {
    await frozen();
    m.beforeSignal = (pid) => {
      if (pid === -210) throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
    };
    expect(resume().failed).toEqual([{ label: "s: tests", pgid: 210, why: "kill EPERM" }]);
    expect(recorded()).toEqual([210]);
    m.beforeSignal = () => {};
    expect(resume().failed).toEqual([]);
    expect(recorded()).toEqual([]);
    expect(m.stopped()).toEqual([]);
  });

  it("finishes after a crash between a signal and the record's removal", async () => {
    await frozen();
    m.proc(220).stat = "S";
    expect(resume().continued).toHaveLength(1);
    expect(recorded()).toEqual([]);
  });

  it("finishes after a crash between a record and its signal", async () => {
    tree();
    writeSuspension(dir, { ...theirs(200, "halt"), job: "a", label: "s: tests", members: [{ pid: 200, start: STARTED }] });
    resume();
    expect(conts()).toEqual([200]);
    expect(recorded()).toEqual([]);
  });

  it("continues a stopped descendant group that has no record, and no group with one", async () => {
    await frozen();
    m.add({ pid: 240, ppid: 210, pgid: 240, stat: "T", command: "stray" }, { pid: 250, ppid: 210, pgid: 250, stat: "T", command: "held" }, { pid: 260, ppid: 1, pgid: 260, stat: "T", command: "unrelated" });
    writeSuspension(dir, theirs(250, "me"));
    const report = resume();
    expect(report.strays).toEqual([240]);
    expect(m.stopped()).toEqual([250, 260]);
  });

  it("leaves a governor's group stopped", async () => {
    tree();
    writeSuspension(dir, theirs(200, "lease"));
    m.proc(200).stat = "T";
    await freeze();
    m.signals = [];
    resume();
    expect(conts()).toEqual([220, 210]);
    expect(m.stopped()).toContain(200);
  });
});

describe("the owner's rules", () => {
  const rules = (over: { leave?: RegExp[]; freeze?: RegExp[] }) => ({ leave: [], freeze: [], problems: [], ...over });
  const freezeWith = (over: { leave?: RegExp[]; freeze?: RegExp[] }) => freezeJobs({ ...input(), rules: rules(over) });

  it.each<[string, RegExp]>([
    ["label", /^s: tests$/],
    ["command of a descendant", /linker/],
  ])("leaves a job running whose %s matches a leave rule", async (_name, leave) => {
    tree();
    const report = await freezeWith({ leave: [leave] });
    expect(m.signals).toEqual([]);
    expect(report.left).toEqual([{ label: "s: tests", ageSec: 90, pid: 150, why: "matches a leave rule", cancel: false }]);
  });

  it("freezes and records the group of a process a freeze rule names, and resume continues it", async () => {
    m.add({ pid: 300, ppid: 1, pgid: 300, command: "/opt/bin/file-watch --all" }, { pid: 301, ppid: 300, pgid: 300, command: "helper" });
    const report = await freezeWith({ freeze: [/file-watch/] });
    expect(stops()).toEqual([300]);
    expect(report.frozen).toEqual([{ label: "file-watch (freeze rule)", ageSec: 3600, groups: 1 }]);
    expect(suspensionOf(dir, 300)).toMatchObject({ by: "halt", label: "file-watch (freeze rule)", members: [{ pid: 300, start: STARTED }, { pid: 301, start: STARTED }] });
    resume();
    expect(conts()).toEqual([300]);
  });

  it.each<[string, (ms: FakeMachine) => void, string]>([
    ["a shell", (ms) => ms.add({ pid: 301, ppid: 300, pgid: 300, command: "/bin/sh -c x" }), "its group has a shell"],
    ["a login shell", (ms) => ms.add({ pid: 301, ppid: 300, pgid: 300, command: "-zsh" }), "its group has a shell"],
    ["a terminal", (ms) => ms.add({ pid: 301, ppid: 300, pgid: 300, command: "/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal" }), "its group has a terminal"],
    ["a waiting lease front end", (ms) => ms.add({ pid: 301, ppid: 300, pgid: 300, command: "node /x/dist/src/cli-heavy-queue.js run -- file-watch" }), "its group has a lease front end"],
    ["the caller's ancestor", (ms) => void (ms.proc(300).pgid = 50), "it is this command's own group or an ancestor's"],
    ["the caller itself", (ms) => void (ms.proc(300).pgid = 60), "it is this command's own group or an ancestor's"],
  ])("never freezes by rule a group with %s", async (_name, arrange, why) => {
    m.add({ pid: 300, ppid: 1, pgid: 300, command: "file-watch" });
    arrange(m);
    const report = await freezeWith({ freeze: [/file-watch/] });
    expect(m.signals).toEqual([]);
    expect(report.left).toContainEqual({ label: "file-watch (freeze rule)", ageSec: 3600, pid: 300, why, cancel: false });
    expect(report.unfrozen).toEqual([]);
  });

  it("ignores another user's process, and one a leave rule also names", async () => {
    m.add({ pid: 300, ppid: 1, pgid: 300, uid: 0, command: "file-watch" }, { pid: 310, ppid: 1, pgid: 310, command: "file-watch --keep" });
    const report = await freezeWith({ freeze: [/file-watch/], leave: [/--keep/] });
    expect(m.signals).toEqual([]);
    expect(report).toEqual({ frozen: [], left: [], unfrozen: [], suspended: [] });
  });

  it("does not take a process inside a job for a rule's", async () => {
    tree();
    m.job("b", "s: docker", 160, 400);
    m.add({ pid: 410, ppid: 400, pgid: 410, command: "docker run file-watch" });
    await freezeWith({ freeze: [/linker|file-watch/] });
    expect(stops()).toEqual([200, 210, 220]);
  });
});

describe("what a freeze rule may never touch", () => {
  const rules = (freeze: RegExp[], leave: RegExp[] = []) => ({ leave, freeze, problems: [] });
  const freezeWith = (freeze: RegExp[], over: object = {}) => freezeJobs({ ...input(), rules: rules(freeze), ...over });
  const holder = (over: object) => ({ id: "h", pid: 500, command: "s: hook", cwd: "/", startedAt: m.now, level: "normal" as const, ageSec: 1, ...over });

  it.each<[string, () => void]>([
    ["a hook holder's session", () => {
      m.add({ pid: 500, ppid: 1, pgid: 500, command: "claude" }, { pid: 510, ppid: 500, pgid: 510, command: "file-watch" });
      m.holders.push(holder({ expiresAt: m.now + 60_000 }));
    }],
    ["a job heavy-queue did not start", () => {
      m.add({ pid: 500, ppid: 1, pgid: 500, command: "node engine" }, { pid: 510, ppid: 500, pgid: 510, command: "file-watch" });
      m.holders.push(holder({}));
    }],
    ["a job left running", () => {
      m.job("b", "s: docker", 500, 505);
      m.add({ pid: 506, ppid: 505, pgid: 505, command: "docker build ." }, { pid: 510, ppid: 505, pgid: 510, command: "file-watch" });
    }],
  ])("is a process of %s", async (_name, arrange) => {
    arrange();
    await freezeWith([/file-watch/]);
    expect(stops()).not.toContain(510);
  });

  it("is a process of a holder outside the heavy class", async () => {
    m.add({ pid: 500, ppid: 1, pgid: 500, command: "node engine" }, { pid: 510, ppid: 500, pgid: 510, command: "file-watch" });
    await freezeWith([/file-watch/], { others: () => [holder({})] });
    expect(m.signals).toEqual([]);
  });

  it("is a group that shares a member with a holder's tree", async () => {
    m.add({ pid: 500, ppid: 1, pgid: 500, command: "node engine" }, { pid: 510, ppid: 500, pgid: 300, command: "helper" }, { pid: 300, ppid: 1, pgid: 300, command: "file-watch" });
    m.holders.push(holder({}));
    await freezeWith([/file-watch/]);
    expect(m.signals).toEqual([]);
  });

  it.each<[string, Partial<FakeProc>[]]>([
    ["claude", [{ command: "/u/bin/claude -p file-watch" }]],
    ["agy", [{ command: "agy --resume file-watch" }]],
    ["codex run by node", [{ command: "node /opt/bin/codex file-watch" }]],
    ["codex run by node after an empty argument", [{ command: "node --title  /opt/bin/codex file-watch" }]],
    ["an agent's child", [{ pid: 299, pgid: 299, command: "claude" }, { ppid: 299, command: "file-watch" }]],
    ["tmux", [{ command: "tmux: server file-watch" }]],
    ["screen", [{ command: "SCREEN -S file-watch" }]],
    ["zellij", [{ command: "zellij --server file-watch" }]],
    ["iTermServer", [{ command: "/u/Library/iTermServer-3.5.0 file-watch" }]],
    ["ssh", [{ command: "ssh host file-watch" }]],
    ["a macOS system process", [{ command: "/System/Library/CoreServices/file-watch" }]],
    ["the watchdog", [{ command: "node /x/dist/src/cli-watchdog.js file-watch" }]],
  ])("is %s", async (_name, procs) => {
    m.add(...procs.map((p) => ({ pid: 300, ppid: 1, pgid: 300, command: "", ...p })));
    const report = await freezeWith([/file-watch/]);
    expect(m.signals).toEqual([]);
    expect(report.frozen).toEqual([]);
  });

  it("is anything, for a pattern that matches more than 10 process groups", async () => {
    for (let i = 0; i < 11; i++) m.add({ pid: 300 + i, ppid: 1, pgid: 300 + i, command: "worker" });
    m.add({ pid: 400, ppid: 1, pgid: 400, command: "file-watch" });
    const report = await freezeWith([/worker/, /file-watch/]);
    expect(stops()).toEqual([400]);
    expect(report.problems).toEqual([expect.stringMatching(/worker.*11/)]);
  });

  it("matches only the first 512 characters of a command", async () => {
    m.add({ pid: 300, ppid: 1, pgid: 300, command: `tool ${"x".repeat(600)} file-watch` });
    await freezeWith([/file-watch/]);
    expect(m.signals).toEqual([]);
  });

  it("matches what it can before it takes the lock", async () => {
    const held: boolean[] = [];
    class Spy extends RegExp {
      override test(text: string): boolean {
        held.push(existsSync(join(dir, HALT_LOCK)));
        return super.test(text);
      }
    }
    tree();
    m.add({ pid: 300, ppid: 1, pgid: 300, command: "file-watch" });
    await freezeWith([new Spy("file-watch")]);
    expect(held.length).toBeGreaterThan(0);
    expect(held).not.toContain(true);
    expect(stops()).toContain(300);
  });
});
