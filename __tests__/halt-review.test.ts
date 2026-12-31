import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryLockOnce } from "../src/file-lock.js";
import { removeHalt, writeHalt } from "../src/halt.js";
import { freezeJobs, HALT_LOCK, HALT_LOCK_STALE_MS, resumeJobs, withHaltLock, type FreezeReport, type ResumeReport } from "../src/halt-freeze.js";
import { programOf } from "../src/left-running.js";
import { leaseStatus, tryAcquireLease } from "../src/lease.js";
import { processStart, procStart, ps } from "../src/ps.js";
import { parseSuspensionArgs, readSuspensions, writeSuspension, type SuspensionRecord } from "../src/suspensions.js";
import { CALLER, FakeMachine, STARTED } from "./helpers/fake-machine.js";
import { scriptedLease } from "./helpers/lease.js";

/** Scenarios where a freeze or a resume could signal the wrong group, lose one, or wedge the queue (#390). */
let dir: string;
let m: FakeMachine;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "halt-review-")), "lease");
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
/** A job whose child (200) has a child in its own group (210). */
function tree(): void {
  m.job("a", "s: tests", 150, 200);
  m.add({ pid: 210, ppid: 200, pgid: 210, command: "compile" });
}
const frozenTree = async (): Promise<void> => {
  tree();
  await freeze();
  m.signals = [];
};

describe("the recorded child is checked before its group is signaled", () => {
  it.each<[string, () => void]>([
    ["its pid now belongs to another process", () => Object.assign(m.proc(200), { start: STARTED + 60_000, ppid: 1 })],
    ["the record has no start time and the front end is gone", () => {
      m.holders = [{ ...m.holders[0]!, childStart: undefined }];
      m.remove(150);
      m.proc(200).ppid = 1;
    }],
    ["the record has no start time and the front end is not its parent", () => {
      m.holders = [{ ...m.holders[0]!, childStart: undefined }];
      m.proc(200).ppid = 1;
    }],
  ])("signals nothing when %s", async (_name, arrange) => {
    tree();
    arrange();
    const report = await freeze();
    expect(m.signals).toEqual([]);
    expect(report.unfrozen).toEqual([expect.objectContaining({ label: "s: tests", pgid: 200, why: expect.stringContaining("child") })]);
  });

  it("accepts a record with no start time whose child the live front end started", async () => {
    tree();
    m.holders = [{ ...m.holders[0]!, childStart: undefined }];
    await freeze();
    expect(stops()).toEqual([200, 210]);
  });

  it("signals nothing when the leader changes between the scan and the signal", async () => {
    tree();
    m.afterScan = () => void (m.proc(200).start = STARTED + 60_000);
    await freeze();
    expect(stops()).not.toContain(200);
    expect(recorded()).not.toContain(200);
  });

  it("records the child's start time on the holder", () => {
    const lease = scriptedLease(join(dir, "..", "holders-lease"));
    const opts = lease.opts({ processStart: () => 1234 });
    const got = tryAcquireLease(opts, { command: "npm test", cwd: "/" })!;
    got.setChildPid(4321, 4321);
    expect(leaseStatus(opts).live[0]).toMatchObject({ childPid: 4321, childStart: 1234 });
    got.release();
  });
});

describe("zombies", () => {
  it.each([[undefined], ["EPERM"]])("counts a group with only zombies as gone (kill %s)", async (code) => {
    await frozenTree();
    m.proc(210).stat = "Z";
    m.beforeSignal = (pid) => {
      if (code && pid === -210) throw Object.assign(new Error(code), { code });
    };
    const report = resume();
    expect(report.failed).toEqual([]);
    expect(report.gone).toEqual([{ label: "s: tests", groups: 1 }]);
    expect(recorded()).toEqual([]);
  });
});

describe("one halt or resume at a time", () => {
  const held = (): string => join(dir, HALT_LOCK);

  it("stops nothing, and continues what it stopped, when the halt is lifted during a scan", async () => {
    tree();
    m.afterScan = () => void removeHalt(dir);
    await freeze();
    expect(stops()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("continues what it stopped when the halt is lifted during a pass with nothing left to stop", async () => {
    tree();
    m.afterScan = () => {
      if (m.stopped().length > 0) removeHalt(dir);
    };
    await expect(freeze()).resolves.toMatchObject({ lifted: true, frozen: [] });
    expect(m.stopped()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("holds a resume out while it scans and signals", async () => {
    tree();
    let other: Promise<unknown> | undefined;
    let at: number | undefined;
    m.afterScan = () => {
      other ??= withHaltLock(dir, m.deps(), () => void (at = m.signals.length));
    };
    await freeze();
    await other;
    expect(at).toBe(2);
  });

  it("waits for the lock before it signals", async () => {
    tree();
    const lock = tryLockOnce(held(), { staleAfterMs: HALT_LOCK_STALE_MS })!;
    const before: number[] = [];
    const deps = m.deps();
    const sleep = async (ms: number): Promise<void> => {
      before.push(m.signals.length);
      lock.release();
      await deps.sleep(ms);
    };
    await freezeJobs({ ...input(), deps: { ...deps, sleep } });
    expect(before[0]).toBe(0);
    expect(stops()).toEqual([200, 210]);
  });

  it("does not continue a group that changed between the scan and the signal", async () => {
    await frozenTree();
    m.afterScan = () => void (m.proc(210).start = STARTED + 60_000);
    const report = resume();
    expect(conts()).not.toContain(210);
    expect(report.failed).toEqual([expect.objectContaining({ pgid: 210, why: expect.stringContaining("changed") })]);
  });

  it("sends nothing in a pass whose lock was taken over", async () => {
    tree();
    let scans = 0;
    m.afterScan = () => {
      if (++scans === 1) writeFileSync(held(), "another");
    };
    const deps = m.deps();
    const sent: number[] = [];
    const sleep = async (ms: number): Promise<void> => {
      sent.push(m.signals.length);
      rmSync(held(), { force: true });
      await deps.sleep(ms);
    };
    await freezeJobs({ ...input(), deps: { ...deps, sleep } });
    expect(sent[0]).toBe(0);
    expect(stops()).toEqual([200, 210]);
  });

  const lockedBy = (token: string, ageMs = 0): void => {
    writeFileSync(held(), token);
    const at = (Date.now() - ageMs) / 1000;
    utimesSync(held(), at, at);
  };

  it.each<[string, string]>([
    ["is gone", "999999-1-x"],
    ["has a reused pid", `${CALLER.shell}-${STARTED - 60_000}-x`],
  ])("takes over at once a lock whose owner %s", async (_name, token) => {
    lockedBy(token);
    const from = m.now;
    await expect(withHaltLock(dir, m.deps(), () => "ran")).resolves.toBe("ran");
    expect(m.now).toBe(from);
    expect(existsSync(held())).toBe(false);
  });

  it("does not take over from a live owner that is only slow", async () => {
    const token = `${CALLER.shell}-${STARTED}-x`;
    lockedBy(token, 30_000);
    await expect(withHaltLock(dir, m.deps(), () => "ran")).rejects.toThrow("still running");
    expect(readFileSync(held(), "utf8")).toBe(token);
  });

  it("takes over from a live owner after a minute without a refresh", async () => {
    expect(HALT_LOCK_STALE_MS).toBe(60_000);
    lockedBy(`${CALLER.shell}-${STARTED}-x`, HALT_LOCK_STALE_MS + 1_000);
    await expect(withHaltLock(dir, m.deps(), () => "ran")).resolves.toBe("ran");
  });

  it("keeps a resume's records when the lock is taken over during its second scan", async () => {
    await frozenTree();
    let scans = 0;
    m.beforeScan = () => {
      if (++scans === 2) writeFileSync(held(), "another");
    };
    const report = await withHaltLock(dir, m.deps(), (lock) => resumeJobs({ ...input(), lock }));
    expect(report.failed.map((f) => f.why)).toEqual([expect.stringContaining("took over"), expect.stringContaining("took over")]);
    expect(recorded()).toEqual([200, 210]);
  });

  it("sends nothing, and removes no record, when the lock is taken over during the lookup before a signal", async () => {
    tree();
    let taken = false;
    m.beforeLookup = (pid) => {
      if (pid !== 200 || taken) return;
      taken = true;
      writeFileSync(held(), "another");
    };
    const deps = m.deps();
    const seen: [number, number[]][] = [];
    const sleep = async (ms: number): Promise<void> => {
      seen.push([m.signals.length, recorded()]);
      rmSync(held(), { force: true });
      await deps.sleep(ms);
    };
    await freezeJobs({ ...input(), deps: { ...deps, sleep } });
    expect(seen[0]).toEqual([0, [200]]);
    expect(stops()).toEqual([200, 210]);
  });

  it("continues nothing when the lock is taken over during the lookup before a signal", async () => {
    await frozenTree();
    const report = await withHaltLock(dir, m.deps(), (lock) => {
      m.beforeLookup = () => void writeFileSync(held(), "another");
      return resumeJobs({ ...input(), lock });
    });
    expect(conts()).toEqual([]);
    expect(report.failed.map((f) => f.why)).toContainEqual(expect.stringContaining("took over"));
    expect(recorded()).toEqual([200, 210]);
  });

  it("goes on without the lock when it cannot be made", async () => {
    tree();
    const why: string[] = [];
    const tryLock = (): never => {
      throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
    };
    await freezeJobs({ ...input(), deps: { ...m.deps(), tryLock }, notes: { unlocked: (w) => void why.push(w) } });
    expect(stops()).toEqual([200, 210]);
    expect(why[0]).toContain("ENOSPC");
  });

  it("does not hold the lock between passes", async () => {
    tree();
    const deps = m.deps();
    const free: boolean[] = [];
    const sleep = async (ms: number): Promise<void> => {
      free.push(!existsSync(held()));
      await deps.sleep(ms);
    };
    await freezeJobs({ ...input(), deps: { ...deps, sleep } });
    expect(free).not.toContain(false);
    expect(free.length).toBeGreaterThan(0);
  });
});

describe("a group whose identity does not match", () => {
  it("is not signaled, keeps its record, and is reported while it has stopped members", async () => {
    await frozenTree();
    m.proc(210).start = STARTED + 60_000;
    const report = resume();
    expect(conts()).not.toContain(210);
    expect(report.unverified).toEqual([{ label: "s: tests", pgid: 210 }]);
    expect(report.failed).toEqual([]);
    expect(recorded()).toEqual([210]);
  });

  it("is identified through a source that a clock step does not shift", async () => {
    m.stableStart = (pid) => (m.procs.some((p) => p.pid === pid) ? pid * 1000 : undefined);
    m.holders = [];
    tree();
    m.holders = [{ ...m.holders[0]!, childStart: 200_000 }];
    await freeze();
    expect(m.stopped()).toEqual([200, 210]);
    for (const p of m.procs) p.start = STARTED + 5_000;
    const report = resume();
    expect(report.unverified).toEqual([]);
    expect(m.stopped()).toEqual([]);
  });

  it.each(["halt", "lease"])("`suspend --by %s` is refused", (by) => {
    expect(() => parseSuspensionArgs(["suspend", "200", "--by", by, "--reason", "x"])).toThrow("reserved");
  });
});

describe("every live holder is in exactly one list", () => {
  it("says why a job nested in one left running is left too", async () => {
    tree();
    m.add({ pid: 220, ppid: 210, pgid: 210, command: "node cli-heavy-queue.js run" }, { pid: 230, ppid: 220, pgid: 230, command: "inner" }, { pid: 240, ppid: 200, pgid: 200, command: "docker build ." });
    m.holders.push({ ...m.holders[0]!, id: "n", pid: 220, childPid: 230, pgid: 230, command: "s: nested" });
    const report = await freeze();
    expect(report.left.map((l) => [l.label, l.why])).toEqual([["s: tests", "docker"], ["s: nested", "inside a job that is left running"]]);
    expect(m.signals).toEqual([]);
  });

  const lists = (r: FreezeReport): string[] => [...r.frozen, ...r.left, ...r.unfrozen, ...r.suspended].map((e) => e.label).sort();

  it("lists a running group under another's record as not frozen, and a stopped one as suspended", async () => {
    m.job("a", "s: running", 150, 200);
    m.job("b", "s: stopped", 160, 300);
    writeSuspension(dir, theirs(200, "lease"));
    writeSuspension(dir, theirs(300, "me"));
    m.proc(300).stat = "T";
    const report = await freeze();
    expect(report.unfrozen).toEqual([expect.objectContaining({ label: "s: running", pgid: 200, why: expect.stringContaining("lease") })]);
    expect(report.suspended).toEqual([{ label: "s: stopped", pgid: 300, by: "me" }]);
    expect(lists(report)).toEqual(["s: running", "s: stopped"]);
  });

  it.each<[string, () => void]>([
    ["a group partly refused", () => m.add({ pid: 215, ppid: 200, pgid: 60, command: "mine" })],
    ["a child that has exited", () => m.remove(200, 210)],
    ["a child that is a zombie", () => void ((m.proc(200).stat = "Z"), (m.proc(210).stat = "Z"))],
    ["a job nested in another", () => {
      m.add({ pid: 220, ppid: 210, pgid: 210, command: "node cli-heavy-queue.js run" }, { pid: 230, ppid: 220, pgid: 230, command: "inner" });
      m.holders.push({ ...m.holders[0]!, id: "n", pid: 220, childPid: 230, pgid: 230, command: "s: nested" });
    }],
    ["a job left running around another", () => {
      m.add({ pid: 220, ppid: 210, pgid: 210, command: "node cli-heavy-queue.js run" }, { pid: 230, ppid: 220, pgid: 230, command: "inner" }, { pid: 240, ppid: 200, pgid: 200, command: "docker build ." });
      m.holders.push({ ...m.holders[0]!, id: "n", pid: 220, childPid: 230, pgid: 230, command: "s: nested" });
    }],
  ])("holds with %s", async (_name, arrange) => {
    tree();
    arrange();
    const report = await freeze();
    expect([...new Set(lists(report))]).toEqual(m.holders.map((h) => h.command).sort());
    const where = [report.frozen, report.left, report.unfrozen, report.suspended].map((l) => new Set<string>(l.map((e) => e.label)));
    for (const h of m.holders) expect(where.filter((s) => s.has(h.command))).toHaveLength(1);
  });
});

describe("the process table", () => {
  it("is read whole past one megabyte", () => {
    writeFileSync(join(dir, "..", "big"), "x".repeat(3 * 1024 * 1024));
    writeFileSync(join(dir, "..", "ps"), `#!/bin/sh\ncat "${join(dir, "..", "big")}"\n`);
    chmodSync(join(dir, "..", "ps"), 0o755);
    expect(ps([], { env: { PATH: `${join(dir, "..")}:${process.env.PATH}` } })).toHaveLength(3 * 1024 * 1024);
  });

  it("is read without commands by a resume", async () => {
    await frozenTree();
    m.scans = [];
    resume();
    expect(m.scans.flat().join(" ")).not.toContain("command=");
  });

  it("reads a process's start from /proc where there is one, and from ps elsewhere", () => {
    const stat = `42 (a) b) S 1 42 42 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 12345 0 0`;
    expect(procStart(42, () => stat)).toBe(123_450);
    expect(procStart(42, () => { throw new Error("gone"); })).toBeUndefined();
    const own = processStart(process.pid)!;
    expect(own).toBeGreaterThan(0);
    expect(processStart(process.pid)).toBe(own);
    expect(processStart(999_999_999)).toBeUndefined();
  });
});

describe("a resume that cannot finish its walk", () => {
  it("keeps its records when the second scan fails, so a retry continues the strays", async () => {
    await frozenTree();
    m.add({ pid: 240, ppid: 210, pgid: 240, stat: "T", command: "stray" });
    let n = 0;
    m.beforeScan = () => {
      if (++n === 2) throw new Error("ps timed out");
    };
    expect(resume().failed).not.toEqual([]);
    expect(recorded()).toEqual([200, 210]);
    m.beforeScan = () => {};
    expect(resume().strays).toEqual([240]);
    expect(m.stopped()).toEqual([]);
    expect(recorded()).toEqual([]);
  });

  it("walks for stopped groups with no record when it rolls a job back, children first", async () => {
    m.job("a", "s: tests", 150, 200);
    m.beforeSignal = (pid, signal) => {
      if (signal !== "SIGSTOP" || pid !== -200) return;
      m.add({ pid: 210, ppid: 200, pgid: 210, stat: "T", command: "stray" }, { pid: 220, ppid: 210, pgid: 220, stat: "T", command: "stray child" }, { pid: 230, ppid: 200, pgid: 230, command: "docker run x" });
    };
    await freeze();
    expect(m.stopped()).toEqual([]);
    expect(conts().indexOf(220)).toBeLessThan(conts().indexOf(210));
  });
});

describe("what is left running", () => {
  const under = (command: string): void => {
    m.job("a", "s: tests", 150, 200);
    m.add({ pid: 210, ppid: 200, pgid: 200, command });
  };

  it.each<[string, string]>([
    ["/usr/local/bin/docker build .", "docker"],
    ["docker-compose up", "docker-compose"],
    // Its arguments would read as an `xcodebuild` that only compiles.
    ["podman build", "podman"],
    ["/Applications/Xcode beta.app/Contents/Developer/usr/bin/xcodebuild test", "xcodebuild"],
    ["/usr/bin/xcodebuild test TEST_HOST=/d/App.app/Contents/MacOS/App", "xcodebuild"],
    ["/opt/sbin/docker cp box:/d/App.app/Contents/x .", "docker"],
    ["/Applications/Docker.app/Contents/MacOS/docker cp box:/d/App.app/Contents/x .", "docker"],
    // Folders with spaces on the way to the executable, inside an app bundle and before it.
    ["/Volumes/My Disk/Xcode beta.app/Contents/Developer/usr/bin/xcodebuild test", "xcodebuild"],
    ["/Applications/Xcode.app/Contents/Developer/My Tools/Other.app/Contents/Developer/usr/bin/xcodebuild test", "xcodebuild"],
    ["git push origin main", "git push"],
    // An empty argument, which `ps` shows as two spaces.
    ["git -C  push", "git push"],
    ["git -C /r  push", "git push"],
    ["gh -R  pr merge 1", "gh pr merge"],
    ["gh pr  merge 1", "gh pr merge"],
    ["/usr/bin/git -C /r -c a=b push", "git push"],
    ["git-receive-pack '/r'", "git-receive-pack"],
    ["gh pr merge 1 --rebase", "gh pr merge"],
    ["gh -R o/r pr merge 1", "gh pr merge"],
    ["ssh build-box make", "ssh"],
    ["ssh git@host git-receive-pack 'o/r.git'", "ssh"],
    ["ssh build-box git-upload-pack 'r' && make", "ssh"],
  ])("leaves %s running", async (command, why) => {
    under(command);
    const report = await freeze();
    expect(m.signals).toEqual([]);
    expect(report.left).toEqual([expect.objectContaining({ why })]);
  });

  it("reads a very long argument in linear time", () => {
    const start = performance.now();
    expect(programOf(`/opt/x/foo ${"a".repeat(100_000)}`).name).toBe("foo");
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  it.each(["grep -r docker src", "echo ssh xcodebuild", "git log --grep push", "git commit -m push", "gh pr view 1", "node merge.js git push", "/bin/sh -c git push origin main"])("freezes %s", async (command) => {
    under(command);
    await freeze();
    expect(stops()).toEqual([200]);
  });
});

describe("an xcodebuild under a job (#396)", () => {
  const XCODEBUILD = "/Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild";
  const under = (command: string): void => {
    m.job("a", "s: tests", 150, 200);
    m.add({ pid: 210, ppid: 200, pgid: 200, command });
  };

  it.each<[string, "frozen" | "left"]>([
    // Compiling only, the default action included.
    ["", "frozen"],
    ["build -jobs 4", "frozen"],
    ["-project App.xcodeproj -scheme App -destination generic/platform=iOS Simulator -derivedDataPath /d build -jobs 4", "frozen"],
    ["-workspace My App.xcworkspace -scheme My App -destination platform=iOS Simulator,name=iPhone 16 Pro build", "frozen"],
    ["clean build-for-testing", "frozen"],
    ["-scheme App analyze", "frozen"],
    ["-scheme App archive -archivePath /d/App.xcarchive", "frozen"],
    ["clean", "frozen"],
    ["docbuild -scheme App", "frozen"],
    // A value is not an action.
    ["-scheme test build", "frozen"],
    ["-scheme App -target build", "frozen"],
    ["-target install -configuration Debug", "frozen"],
    ["-only-testing test build-for-testing", "frozen"],
    ["-only-testing:AppTests/My Suite build-for-testing", "frozen"],
    ["-resultBundlePath test -testPlan install build", "frozen"],
    // Settings are not actions.
    ["build CODE_SIGN_IDENTITY=Apple Development OTHER=test", "frozen"],
    ["CODE_SIGNING_ALLOWED=NO ARCHS[sdk=iphonesimulator*]=arm64", "frozen"],
    ["-IDEBuildOperationMaxNumberOfConcurrentCompileTasks=4 -skipMacroValidation -quiet build", "frozen"],
    // Printing information only.
    ["-list -json", "frozen"],
    ["-showBuildSettings -scheme App", "frozen"],
    ["-showsdks", "frozen"],
    ["-version", "frozen"],
    ["-sdk iphoneos -version ProductBuildVersion", "frozen"],
    // Tests and installs.
    ["test", "left"],
    ["-scheme App -destination platform=iOS Simulator,name=iPhone 16 test", "left"],
    ["build test", "left"],
    ["-xctestrun /d/App.xctestrun test-without-building", "left"],
    ["-scheme My test build", "left"],
    ["install DSTROOT=/d", "left"],
    ["installsrc SRCROOT=/d", "left"],
    ["-scheme App installhdrs", "left"],
    // `ps` shows an empty value as two spaces, and the word after it is still an action.
    ["-scheme App -testPlan  test", "left"],
    ["-configuration  test", "left"],
    ["-xcconfig  test-without-building", "left"],
    ["-scheme App -testPlan  build", "frozen"],
    // A later `.app/Contents/` path is an argument, not the program.
    ["test TEST_HOST=/d/App.app/Contents/MacOS/App", "left"],
    ["install DSTROOT=/d/App.app/Contents/x", "left"],
    ["build TEST_HOST=/d/App.app/Contents/MacOS/App", "frozen"],
    // Options that are not a build.
    ["-exportArchive -archivePath /d/a.xcarchive -exportPath /d", "left"],
    ["-exportNotarizedApp -archivePath /d/a.xcarchive", "left"],
    ["-exportLocalizations -project App.xcodeproj", "left"],
    ["-importLocalizations -localizationPath /d/fr.xliff", "left"],
    ["-downloadPlatform iOS", "left"],
    ["-downloadAllPlatforms", "left"],
    ["-downloadComponent MetalToolchain", "left"],
    ["-runFirstLaunch", "left"],
    ["-create-xcframework -output /d/A.xcframework", "left"],
    // What cannot be classified.
    ["frobnicate", "left"],
    ["-scheme App build frobnicate", "left"],
    ["-frobnicate build", "left"],
    ["-scheme App -frobnicate build", "left"],
    ["-quiet Simulator", "left"],
  ])("with arguments '%s' is %s", async (args, outcome) => {
    under(`${XCODEBUILD} ${args}`.trim());
    const report = await freeze();
    expect(stops()).toEqual(outcome === "frozen" ? [200] : []);
    expect(report.left.map((l) => [l.why, l.cancel])).toEqual(outcome === "frozen" ? [] : [["xcodebuild", true]]);
  });

  it("is read the same way through xcrun", async () => {
    under("xcrun -sdk iphonesimulator xcodebuild -scheme App build");
    await freeze();
    expect(stops()).toEqual([200]);
  });

  it("keeps an empty value when it is run through xcrun", async () => {
    under("xcrun xcodebuild -scheme App -testPlan  test");
    const report = await freeze();
    expect(report.left.map((l) => l.why)).toEqual(["xcodebuild"]);
  });

  it("does not freeze a job that also runs simctl", async () => {
    under(`${XCODEBUILD} build`);
    m.add({ pid: 215, ppid: 200, pgid: 200, command: "xcrun simctl boot x" });
    const report = await freeze();
    expect(m.signals).toEqual([]);
    expect(report.left.map((l) => l.why)).toEqual(["simctl"]);
  });

  it("continues what it froze of a script whose build is followed by tests", async () => {
    under(`${XCODEBUILD} build`);
    m.beforeSignal = (pid, signal) => {
      if (signal === "SIGSTOP" && pid === -200) m.add({ pid: 230, ppid: 200, pgid: 230, command: `${XCODEBUILD} test` });
    };
    const report = await freeze();
    expect(stops()).toContain(200);
    expect(m.stopped()).toEqual([]);
    expect(recorded()).toEqual([]);
    expect(report.frozen).toEqual([]);
    expect(report.left.map((l) => l.why)).toEqual(["xcodebuild"]);
  });
});

describe("a fetch over ssh", () => {
  const FETCH = "ssh -o SendEnv=GIT_PROTOCOL git@host git-upload-pack 'o/r.git'";
  const fetching = (): void => {
    tree();
    m.add({ pid: 215, ppid: 210, pgid: 210, command: FETCH });
  };

  it("is waited for, then the job is frozen; other jobs are frozen at once", async () => {
    fetching();
    m.job("b", "s: other", 160, 300);
    const deps = m.deps();
    let waits = 0;
    const early: number[][] = [];
    const sleep = async (ms: number): Promise<void> => {
      early.push(stops());
      if (++waits === 30) m.remove(215);
      await deps.sleep(ms);
    };
    const report = await freezeJobs({ ...input(), deps: { ...deps, sleep } });
    expect(early[0]).toEqual([300]);
    expect(stops()).toEqual([300, 200, 210]);
    expect(report.left).toEqual([]);
    expect(report.unfrozen).toEqual([]);
  });

  it("is frozen at the time bound if it has not ended", async () => {
    fetching();
    const from = m.now;
    const report = await freeze();
    expect(stops()).toEqual([200, 210]);
    expect(m.now - from).toBeGreaterThanOrEqual(30_000);
    expect(report.frozen).toHaveLength(1);
  });
});

describe("what could not be continued is never dropped", () => {
  const refuse = (pgid: number): never => {
    throw Object.assign(new Error(`kill EPERM ${pgid}`), { code: "EPERM" });
  };

  it("lists a job being rolled back as not frozen, not as left running", async () => {
    m.job("a", "s: tests", 150, 200);
    m.beforeSignal = (pid, signal) => {
      if (signal === "SIGCONT") refuse(pid);
      if (pid === -200) m.add({ pid: 230, ppid: 200, pgid: 230, command: "docker run x" });
    };
    const report = await freeze();
    expect(report.left).toEqual([]);
    expect(report.unfrozen).toEqual([expect.objectContaining({ label: "s: tests", pgid: 200, why: expect.stringContaining("could not be continued") })]);
  });

  it("names what stays stopped when the halt is lifted part way", async () => {
    tree();
    m.beforeSignal = (pid, signal) => {
      if (signal === "SIGCONT") refuse(pid);
      if (pid === -200) removeHalt(dir);
    };
    await expect(freeze()).resolves.toMatchObject({ lifted: true, stuck: [{ label: "s: tests", pgid: 200, why: "kill EPERM -200" }] });
  });
});

describe("the holder's child", () => {
  it("is written before its start is read, so a front end killed meanwhile keeps its slot", () => {
    const lease = scriptedLease(join(dir, "..", "holders-lease"));
    const during: unknown[] = [];
    let starts = [1234];
    const opts = lease.opts({ processStart: () => (during.push(leaseStatus(opts).live[0]), starts.shift()) });
    const got = tryAcquireLease(opts, { command: "npm test", cwd: "/" })!;
    got.setChildPid(4321, 4321);
    expect(during[0]).toMatchObject({ childPid: 4321, pgid: 4321 });
    expect((during[0] as { childStart?: number }).childStart).toBeUndefined();
    got.setChildPid(4322, 4322);
    expect((during[1] as { childStart?: number }).childStart).toBeUndefined();
    expect(leaseStatus(opts).live[0]!.childStart).toBeUndefined();
    got.release();
  });
});
