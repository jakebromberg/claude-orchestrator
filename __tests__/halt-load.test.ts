import { describe, expect, it } from "vitest";
import { backupRunning, parseCpuTime, SAMPLE_SEC, sampleLoad } from "../src/halt-load.js";

describe("parseCpuTime", () => {
  it.each<[string, number]>([
    ["0:01.50", 1.5],
    ["123:45.00", 7425],
    ["00:00:07", 7],
    ["01:02:03", 3723],
    ["2-00:00:01", 172_801],
    ["-", NaN],
  ])("%s", (text, seconds) => expect(parseCpuTime(text)).toBe(seconds));
});

describe("sampleLoad", () => {
  const readings = [
    "1 0:00.00 init\n10 0:10.00 node server.js\n11 0:05.00 idle thing\n12 0:01.00 cc\n99 0:00.00 halt\n",
    "1 0:00.00 init\n10 0:12.00 node server.js\n11 0:05.00 idle thing\n12 0:11.00 cc\n13 0:09.00 born later\n99 0:04.00 halt\n",
  ];
  const run = async (cpuTimes?: () => { idle: number; total: number }) => {
    let n = 0;
    const slept: number[] = [];
    const report = await sampleLoad({ cpu: () => readings[n++]!, cpuTimes, sleep: async (ms) => void slept.push(ms), pid: 99 });
    return { report, slept };
  };

  it("measures each process over the interval, busiest first, leaving out itself and the idle", async () => {
    let n = 0;
    const { report, slept } = await run(() => [{ idle: 100, total: 200 }, { idle: 175, total: 300 }][n++]!);
    expect(slept).toEqual([SAMPLE_SEC * 1000]);
    expect(report).toEqual({ sampleSec: SAMPLE_SEC, idlePct: 75, top: [{ pid: 12, cpuPct: 200, command: "cc" }, { pid: 10, cpuPct: 40, command: "node server.js" }] });
  });

  it("has no idle figure without the counters", async () => {
    expect((await run()).report).not.toHaveProperty("idlePct");
  });
});

describe("backupRunning", () => {
  it.each<[string, boolean]>([
    ["Backup session status:\n{\n    ClientID = x;\n    Running = 1;\n}", true],
    ["Backup session status:\n{\n    Running = 0;\n}", false],
    ["", false],
  ])("%j", (text, running) => expect(backupRunning(text)).toBe(running));
});
