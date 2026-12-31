import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HALT_RULES_FILE, readHaltRules } from "../src/halt-rules.js";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), "halt-rules-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const read = () => {
  const { leave, freeze, problems } = readHaltRules(dir);
  return { leave: leave.map((r) => r.source), freeze: freeze.map((r) => r.source), problems };
};
const put = (text: string): void => writeFileSync(join(dir, HALT_RULES_FILE), text);

describe("halt-rules.json", () => {
  it("is empty when there is none", () => {
    expect(read()).toEqual({ leave: [], freeze: [], problems: [] });
  });

  it("holds both lists, each optional", () => {
    put(JSON.stringify({ leave: ["merge"], freeze: ["file-watch"] }));
    expect(read()).toEqual({ leave: ["merge"], freeze: ["file-watch"], problems: [] });
    put(JSON.stringify({ freeze: ["x"] }));
    expect(read()).toEqual({ leave: [], freeze: ["x"], problems: [] });
  });

  it.each<[string, string]>([
    ["is not JSON", "{nope"],
    ["is not an object", "[1]"],
    ["is null", "null"],
  ])("is ignored and reported when it %s", (_name, text) => {
    put(text);
    const got = read();
    expect(got).toMatchObject({ leave: [], freeze: [] });
    expect(got.problems).toEqual([expect.stringContaining(HALT_RULES_FILE)]);
  });

  it("is ignored and reported when it is a symlink", () => {
    writeFileSync(join(dir, "elsewhere"), JSON.stringify({ leave: ["x"] }));
    symlinkSync(join(dir, "elsewhere"), join(dir, HALT_RULES_FILE));
    expect(read()).toMatchObject({ leave: [], problems: [expect.stringContaining("regular file")] });
  });

  it("drops a bad entry and keeps the rest", () => {
    put(JSON.stringify({ leave: ["(", 4, "ok", ""], freeze: "x" }));
    const got = read();
    expect(got.leave).toEqual(["ok"]);
    expect(got.freeze).toEqual([]);
    expect(got.problems).toHaveLength(4);
  });

  it.each(["", ".*", "a*", "^", "x|"])("drops %j, which matches the empty string, from either list", (pattern) => {
    put(JSON.stringify({ leave: [pattern], freeze: [pattern, "ok"] }));
    const got = read();
    expect(got.leave).toEqual([]);
    expect(got.freeze).toEqual(["ok"]);
    expect(got.problems).toHaveLength(2);
  });
});
