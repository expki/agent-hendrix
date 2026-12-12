import { describe, expect, test } from "bun:test";
import { ensureInstalled, installCommand, patchEntry, PATCH_FROM, PATCH_TO, type InstallDeps } from "../src/install.ts";
import type { Runtime } from "../src/windows.ts";

const BUN: Runtime = { kind: "bun", exeWin: "C:\\b\\bun.exe", exeWsl: "/mnt/c/b/bun.exe" };
const NODE: Runtime = {
  kind: "node",
  exeWin: "C:\\Program Files\\nodejs\\node.exe",
  exeWsl: "/mnt/c/Program Files/nodejs/node.exe",
};
const INSTALL_WIN = "C:\\L\\firefox-bridge\\mcp\\0.11.2";
const DIR = "/mnt/c/L/firefox-bridge/mcp/0.11.2";
const DIST = `${DIR}/node_modules/@mozilla/firefox-mcp/dist/index.js`;
const HOST_SRC = "/plugin/host/host.mjs";

function fake(seed: Record<string, string> = {}, exit = 0) {
  const files = new Map(Object.entries(seed));
  const runs: { exe: string; args: string[]; cwd: string }[] = [];
  const copies: [string, string][] = [];
  const order: string[] = [];
  const deps: InstallDeps = {
    log: (m) => void order.push(`log ${m}`),
    exists: (p) => files.has(p),
    readText: (p) => {
      const s = files.get(p);
      if (s === undefined) throw new Error(`missing ${p}`);
      return s;
    },
    writeText: (p, s) => void files.set(p, s),
    mkdirp: () => {},
    copy: (from, to) => void copies.push([from, to]),
    run: async (exe, args, cwd) => {
      runs.push({ exe, args, cwd });
      order.push("run");
      if (exit === 0 && !files.has(DIST)) files.set(DIST, `head\n${PATCH_FROM}.catch(e=>{})\n`);
      return exit;
    },
  };
  return { deps, files, runs, copies, order };
}

describe("patchEntry", () => {
  test("replaces the switch exactly once", () => {
    const src = `x\n${PATCH_FROM}.catch(e=>{})\n`;
    expect(patchEntry(src, "0.11.2")).toBe(`x\n${PATCH_TO}.catch(e=>{})\n`);
  });

  test("refuses when the text is missing or repeated", () => {
    expect(() => patchEntry("nothing", "0.11.2")).toThrow(/0\.11\.2.*patch needs updating/);
    expect(() => patchEntry(PATCH_FROM + PATCH_FROM, "0.11.2")).toThrow(/patch needs updating/);
  });
});

describe("installCommand", () => {
  test("bun uses add with an exact pin", () => {
    expect(installCommand(BUN)).toEqual({ exe: "/mnt/c/b/bun.exe", args: ["add", "--exact", "@mozilla/firefox-mcp@0.11.2"] });
  });

  test("node runs npm-cli.js beside node.exe", () => {
    expect(installCommand(NODE)).toEqual({
      exe: "/mnt/c/Program Files/nodejs/node.exe",
      args: [
        "C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js",
        "install",
        "--save-exact",
        "--no-fund",
        "--no-audit",
        "@mozilla/firefox-mcp@0.11.2",
      ],
    });
  });
});

describe("ensureInstalled", () => {
  test("installs, patches, copies host and marks done", async () => {
    const { deps, files, runs, copies } = fake();
    const host = await ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.cwd).toBe(DIR);
    expect(files.get(`${DIR}/package.json`)).toBe('{"name":"firefox-bridge-host","private":true,"type":"module"}');
    expect(files.get(DIST)).toContain(PATCH_TO);
    expect(files.get(DIST)).not.toContain(PATCH_FROM);
    expect(files.get(`${DIR}/.patched`)).toContain("0.11.2");
    expect(copies).toEqual([[HOST_SRC, `${DIR}/host.mjs`]]);
    expect(host).toBe("C:\\L\\firefox-bridge\\mcp\\0.11.2\\host.mjs");
  });

  test("says it is installing before the installer runs", async () => {
    const { deps, order } = fake();
    await ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps);
    expect(order).toEqual(["log installing @mozilla/firefox-mcp@0.11.2 (first run, may take a minute)", "run"]);
  });

  test("skips install when .patched exists but still refreshes host.mjs", async () => {
    const { deps, runs, copies, order } = fake({ [`${DIR}/.patched`]: "0.11.2" });
    await ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps);
    expect(runs).toHaveLength(0);
    expect(copies).toHaveLength(1);
    expect(order).toEqual([]);
  });

  test("reinstalls after an interrupted install", async () => {
    const { deps, files, runs } = fake({ [`${DIR}/package.json`]: "{}" });
    await ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps);
    expect(runs).toHaveLength(1);
    expect(files.get(DIST)).toContain(PATCH_TO);
  });

  test("recovers when the entry is already patched but .patched is missing", async () => {
    const patched = `head\n${PATCH_TO}.catch(e=>{})\n`;
    const { deps, files } = fake({ [DIST]: patched });
    await ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps);
    expect(files.get(DIST)).toBe(patched);
    expect(files.get(DIST)!.split(PATCH_TO)).toHaveLength(2);
    expect(files.get(`${DIR}/.patched`)).toContain("0.11.2");
  });

  test("fails when the installer exits non-zero", async () => {
    const { deps, files } = fake({}, 3);
    await expect(ensureInstalled(BUN, INSTALL_WIN, HOST_SRC, deps)).rejects.toThrow(/failed with exit code 3/);
    expect(files.has(`${DIR}/.patched`)).toBe(false);
  });
});
