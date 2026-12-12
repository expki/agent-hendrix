import { describe, expect, test } from "bun:test";
import { findFirefox, findRuntime, getWindowsDirs, type WinProbe } from "../src/windows.ts";

function probe(o: { exists?: string[]; where?: Record<string, string>; cmd?: string }): WinProbe {
  const exists = new Set(o.exists ?? []);
  return {
    exists: (p) => exists.has(p),
    cmd: () => o.cmd ?? "",
    where: (exe) => o.where?.[exe] ?? null,
  };
}

const dirs = { localAppData: "C:\\Users\\ruben\\AppData\\Local", userProfile: "C:\\Users\\ruben" };
const BUN = "/mnt/c/Users/ruben/.bun/bin/bun.exe";
const NODE = "/mnt/c/Program Files/nodejs/node.exe";

describe("findRuntime", () => {
  test("prefers bun in the user profile", () => {
    expect(findRuntime(probe({ exists: [BUN, NODE] }), dirs, {})).toEqual({
      kind: "bun",
      exeWin: "C:\\Users\\ruben\\.bun\\bin\\bun.exe",
      exeWsl: BUN,
    });
  });

  test("env override forces node", () => {
    expect(findRuntime(probe({ exists: [BUN, NODE] }), dirs, { FIREFOX_BRIDGE_RUNTIME: "node" }).kind).toBe("node");
  });

  test("falls back to the default node path", () => {
    expect(findRuntime(probe({ exists: [NODE] }), dirs, {}).exeWin).toBe("C:\\Program Files\\nodejs\\node.exe");
  });

  test("falls back to bun on PATH", () => {
    expect(findRuntime(probe({ where: { "bun.exe": "D:\\tools\\bun.exe" } }), dirs, {}).exeWsl).toBe("/mnt/d/tools/bun.exe");
  });

  test("falls back to node on PATH last", () => {
    expect(findRuntime(probe({ where: { "node.exe": "D:\\n\\node.exe" } }), dirs, {})).toEqual({
      kind: "node",
      exeWin: "D:\\n\\node.exe",
      exeWsl: "/mnt/d/n/node.exe",
    });
  });

  test("bun on PATH wins over default node", () => {
    const p = probe({ exists: [NODE], where: { "bun.exe": "D:\\tools\\bun.exe" } });
    expect(findRuntime(p, dirs, {}).kind).toBe("bun");
  });

  test("throws install hint when nothing is found", () => {
    expect(() => findRuntime(probe({}), dirs, {})).toThrow(/irm bun\.sh\/install\.ps1 \| iex/);
    expect(() => findRuntime(probe({}), dirs, {})).toThrow(/nodejs\.org/);
  });

  test("forced kind searches only that kind and names it on failure", () => {
    expect(() => findRuntime(probe({ exists: [NODE] }), dirs, { FIREFOX_BRIDGE_RUNTIME: "bun" })).toThrow(/bun/);
    expect(() => findRuntime(probe({ exists: [BUN] }), dirs, { FIREFOX_BRIDGE_RUNTIME: "node" })).toThrow(/node/);
  });

  test("forced bun finds bun on PATH", () => {
    const p = probe({ exists: [NODE], where: { "bun.exe": "D:\\tools\\bun.exe" } });
    expect(findRuntime(p, dirs, { FIREFOX_BRIDGE_RUNTIME: "bun" }).exeWin).toBe("D:\\tools\\bun.exe");
  });
});

describe("findFirefox", () => {
  const DEV = "/mnt/c/Program Files/Firefox Developer Edition/firefox.exe";
  const STABLE = "/mnt/c/Program Files/Mozilla Firefox/firefox.exe";
  const NIGHTLY = "/mnt/c/Program Files/Firefox Nightly/firefox.exe";

  test("prefers Developer Edition", () => {
    expect(findFirefox(probe({ exists: [DEV, STABLE] }), {})).toBe("C:\\Program Files\\Firefox Developer Edition\\firefox.exe");
  });

  test("falls back to Mozilla Firefox then Nightly", () => {
    expect(findFirefox(probe({ exists: [STABLE, NIGHTLY] }), {})).toBe("C:\\Program Files\\Mozilla Firefox\\firefox.exe");
    expect(findFirefox(probe({ exists: [NIGHTLY] }), {})).toBe("C:\\Program Files\\Firefox Nightly\\firefox.exe");
  });

  test("env override wins", () => {
    expect(findFirefox(probe({ exists: [DEV] }), { FIREFOX_BRIDGE_FIREFOX_PATH: "E:\\ff\\firefox.exe" })).toBe("E:\\ff\\firefox.exe");
  });

  test("throws naming the override variable", () => {
    expect(() => findFirefox(probe({}), {})).toThrow(/FIREFOX_BRIDGE_FIREFOX_PATH/);
  });
});

describe("getWindowsDirs", () => {
  test("parses the single cmd call", () => {
    expect(getWindowsDirs(probe({ cmd: "C:\\Users\\ruben\\AppData\\Local|C:\\Users\\ruben" }))).toEqual(dirs);
  });

  test("throws on unexpected output", () => {
    expect(() => getWindowsDirs(probe({ cmd: "garbage" }))).toThrow();
  });
});
