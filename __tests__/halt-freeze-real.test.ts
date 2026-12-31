import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeHalt } from "../src/halt.js";
import { freezeJobs, resumeJobs, type HaltProcessDeps } from "../src/halt-freeze.js";
import type { HolderInfo } from "../src/lease.js";
import { processStart, procStart, ps, PS_START_ENV } from "../src/ps.js";

/**
 * The freeze against real process trees (#390). Every tree is spawned here and prints the pid of each process it starts;
 * `kill` refuses any pid or group that is not one of them, so nothing else can be signaled.
 */
let dir: string;
let roots: ChildProcess[];
let ours: Set<number>;

beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), "halt-real-")), "lease");
  writeHalt(dir, "test", Date.now());
  roots = [];
  ours = new Set();
});
afterEach(() => {
  // Stop each root first, so it forks no more, then take its children from the table: a pid line may not have been read yet.
  for (const root of roots) {
    try {
      process.kill(root.pid!, "SIGSTOP");
    } catch {}
    for (const line of execFileSync("ps", ["-axo", "ppid=,pid="], { encoding: "utf8" }).split("\n")) {
      const [ppid, pid] = line.trim().split(/\s+/).map(Number);
      if (ppid === root.pid) ours.add(pid!);
    }
  }
  for (const signal of ["SIGCONT", "SIGKILL"] as const) {
    for (const pid of ours) {
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, signal);
        } catch {}
      }
    }
  }
  rmSync(join(dir, ".."), { recursive: true, force: true });
});

/** Spawns `node -e script` leading its own group; every number it prints on a line of its own is a process of its tree. */
function tree(script: string): ChildProcess {
  const child = spawn(process.execPath, ["-e", script], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  ours.add(child.pid!);
  let rest = "";
  child.stdout!.on("data", (chunk) => {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) if (/^\d+$/.test(line)) ours.add(Number(line));
  });
  roots.push(child);
  return child;
}

async function until(what: string, ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const field = (pid: number, name: string): string => {
  try {
    return execFileSync("ps", ["-o", `${name}=`, "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
const stopped = (pid: number): boolean => field(pid, "stat").startsWith("T");

const deps = (over: Partial<HaltProcessDeps> = {}): HaltProcessDeps => ({
  ps: (args) => ps(args, { timeoutMs: 10_000, env: PS_START_ENV }),
  ...(process.platform === "linux" && { stableStart: procStart }),
  kill: (pid, signal) => {
    if (!ours.has(Math.abs(pid))) throw new Error(`test refused to signal ${pid}`);
    process.kill(pid, signal);
  },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  now: Date.now,
  pid: process.pid,
  uid: process.getuid?.(),
  ...over,
});

const holder = (child: ChildProcess): HolderInfo => ({ id: "a", pid: process.pid, childPid: child.pid, pgid: child.pid, childStart: processStart(child.pid!), command: "s: tests", cwd: "/", startedAt: Date.now(), level: "normal", ageSec: 1 });
const input = (child: ChildProcess, over: Partial<HaltProcessDeps> = {}) => ({ dir, holders: () => [holder(child)], deps: deps(over) });

const SLEEPER = `spawn("sleep", ["60"], { detached: true, stdio: "ignore" })`;
const PREAMBLE = `const { spawn } = require("node:child_process"); setInterval(() => {}, 1000);`;

describe("with real processes", () => {
  it("freezes and continues a child in a group of its own", async () => {
    const root = tree(`${PREAMBLE} console.log(${SLEEPER}.pid);`);
    await until("the child", () => ours.size === 2);
    const [, child] = [...ours];
    await until("the child's group", () => field(child!, "pgid") === String(child));
    const report = await freezeJobs(input(root));
    expect(report.unfrozen).toEqual([]);
    expect(report.frozen).toMatchObject([{ groups: 2 }]);
    await until("both stopped", () => stopped(root.pid!) && stopped(child!));
    expect(resumeJobs(input(root))).toMatchObject({ failed: [], gone: [], continued: [{ groups: 2 }] });
    await until("both running", () => !stopped(root.pid!) && !stopped(child!));
  }, 30_000);

  it("leaves running a child that changes group between the scan and the signal", async () => {
    const perl = `$SIG{USR1} = sub { setpgrp(0, 0) }; $| = 1; print "$$\\n"; sleep 1 while 1`;
    const root = tree(`${PREAMBLE} spawn("perl", ["-e", ${JSON.stringify(perl)}], { stdio: ["ignore", "inherit", "inherit"] });`);
    await until("the child", () => ours.size === 2);
    const [, child] = [...ours];
    let moved = false;
    const kill: HaltProcessDeps["kill"] = (pid, signal) => {
      if (!moved && signal === "SIGSTOP") {
        moved = true;
        process.kill(child!, "SIGUSR1");
        const end = Date.now() + 10_000;
        while (field(child!, "pgid") !== String(child)) if (Date.now() > end) throw new Error("the child did not move");
      }
      deps().kill(pid, signal);
    };
    const report = await freezeJobs(input(root, { kill }));
    expect(moved).toBe(true);
    expect(report.unfrozen).toEqual([]);
    await until("both stopped", () => stopped(root.pid!) && stopped(child!));
    resumeJobs(input(root));
    await until("both running", () => !stopped(root.pid!) && !stopped(child!));
  }, 30_000);

  it("converges on a process that forks repeatedly", async () => {
    const root = tree(`${PREAMBLE} let n = 0; const t = setInterval(() => { console.log(${SLEEPER}.pid); if (++n === 200) clearInterval(t); }, 10);`);
    await until("some children", () => ours.size > 5);
    // A child can be spawned and stopped before its pid line is read, so a group whose leader is a child of the root is the test's too.
    const kill: HaltProcessDeps["kill"] = (pid, signal) => {
      if (field(Math.abs(pid), "ppid") === String(root.pid)) ours.add(Math.abs(pid));
      deps().kill(pid, signal);
    };
    const report = await freezeJobs(input(root, { kill }));
    expect(report.unfrozen).toEqual([]);
    const children = () => execFileSync("ps", ["-axo", "ppid=,pid=,stat="], { encoding: "utf8" }).split("\n").map((l) => l.trim().split(/\s+/)).filter(([ppid]) => ppid === String(root.pid));
    await until("every child stopped", () => children().every(([, pid, stat]) => (ours.add(Number(pid)), stat!.startsWith("T") || stat!.startsWith("Z"))));
    resumeJobs(input(root, { kill }));
    await until("every child running", () => children().every(([, , stat]) => !stat!.startsWith("T")));
  }, 60_000);
});
