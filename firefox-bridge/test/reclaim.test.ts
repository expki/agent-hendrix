import { describe, expect, test } from "bun:test";
import type { RunResult, WinRunner } from "../src/host-process.ts";
import { CHECK_PID_ENV, COMMAND_LINE_SCRIPT, commandLineQuery, isBridgeHost, lookupCommandLine, reclaimOrphan, type ReclaimDeps } from "../src/reclaim.ts";

const HOST = "C:\\Users\\ruben\\AppData\\Local\\firefox-bridge\\mcp\\0.11.2\\host.mjs";
const HOST_LINE = `"C:\\Users\\ruben\\.bun\\bin\\bun.exe" c:\\users\\RUBEN\\appdata\\local\\FIREFOX-BRIDGE\\mcp\\0.11.2\\HOST.MJS --firefox-path "C:\\Program Files\\Firefox Developer Edition\\firefox.exe"`;
const FOREIGN_LINE = `"C:\\Program Files\\Mozilla Firefox\\firefox.exe" -contentproc --channel=1234`;

describe("isBridgeHost", () => {
  test("matches the host.mjs path case insensitively", () => {
    expect(isBridgeHost(HOST_LINE, HOST)).toBe(true);
  });

  test("rejects a foreign command line, an empty one and an empty host path", () => {
    expect(isBridgeHost(FOREIGN_LINE, HOST)).toBe(false);
    expect(isBridgeHost("C:\\Windows\\explorer.exe", HOST)).toBe(false);
    expect(isBridgeHost("", HOST)).toBe(false);
    expect(isBridgeHost(HOST_LINE, "")).toBe(false);
  });
});

describe("commandLineQuery", () => {
  test("runs the fixed script and passes the pid only through the environment", () => {
    const { argv, env } = commandLineQuery(4242, { WSLENV: "FOO/p", PATH: "/bin" });
    expect(argv).toEqual(["powershell.exe", "-NoProfile", "-Command", COMMAND_LINE_SCRIPT]);
    expect(COMMAND_LINE_SCRIPT).not.toContain("4242");
    expect(env[CHECK_PID_ENV]).toBe("4242");
    expect(env.WSLENV).toBe(`FOO/p:${CHECK_PID_ENV}`);
    expect(env.PATH).toBe("/bin");
  });

  test("the script reads the pid from the environment and checks it is digits", () => {
    expect(COMMAND_LINE_SCRIPT).toContain(`$env:${CHECK_PID_ENV}`);
    expect(COMMAND_LINE_SCRIPT).toContain("'^[0-9]+$'");
    expect(COMMAND_LINE_SCRIPT).toContain("Win32_Process");
    expect(COMMAND_LINE_SCRIPT).toContain("ProcessId=$id");
  });

  test("refuses a pid that is not a positive integer", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(() => commandLineQuery(bad, {})).toThrow(/pid/);
  });
});

describe("lookupCommandLine", () => {
  function runner(result: RunResult) {
    const calls: { argv: string[]; cwd?: string; env: Record<string, string | undefined>; timeoutMs: number }[] = [];
    const run: WinRunner = async (argv, options, timeoutMs) => {
      calls.push({ argv, ...options, timeoutMs });
      return result;
    };
    return { run, calls };
  }

  test("returns the trimmed command line from the runner", async () => {
    const { run, calls } = runner({ code: 0, stdout: `${HOST_LINE}\r\n`, stderr: "" });
    expect(await lookupCommandLine(7, 250, run)).toBe(HOST_LINE);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv[0]).toBe("powershell.exe");
    expect(calls[0]!.env[CHECK_PID_ENV]).toBe("7");
    expect(calls[0]!.cwd).toBe("/mnt/c");
    expect(calls[0]!.timeoutMs).toBe(250);
  });

  test("rejects when the lookup fails", async () => {
    const { run } = runner({ code: 1, stdout: "", stderr: "cim broke" });
    await expect(lookupCommandLine(7, 250, run)).rejects.toThrow(/cim broke/);
  });
});

describe("reclaimOrphan", () => {
  function deps(lookup: (pid: number) => Promise<string>, extra: Partial<ReclaimDeps> = {}) {
    const events: string[] = [];
    const logs: string[] = [];
    const d: ReclaimDeps = {
      hostWin: HOST,
      lookupCommandLine: (pid) => (events.push(`lookup ${pid}`), lookup(pid)),
      killTree: async (pid) => void events.push(`kill ${pid}`),
      sweep: async () => void events.push("sweep"),
      log: (m) => void logs.push(m),
      ...extra,
    };
    return { d, events, logs };
  }

  test("a foreign command line means no kill, and the profile is still swept", async () => {
    const { d, events, logs } = deps(async () => FOREIGN_LINE);
    await reclaimOrphan(4242, d);
    expect(events).toEqual(["lookup 4242", "sweep"]);
    expect(logs).toEqual(["left Windows pid 4242 alone because it no longer runs the bridge host"]);
  });

  test("a process that is gone means no kill", async () => {
    const { d, events } = deps(async () => "");
    await reclaimOrphan(4242, d);
    expect(events).toEqual(["lookup 4242", "sweep"]);
  });

  test("a host.mjs command line means a kill, then a sweep", async () => {
    const { d, events, logs } = deps(async () => HOST_LINE);
    await reclaimOrphan(4242, d);
    expect(events).toEqual(["lookup 4242", "kill 4242", "sweep"]);
    expect(logs).toEqual([]);
  });

  test("a lookup failure means no kill", async () => {
    const { d, events, logs } = deps(async () => {
      throw new Error("cim broke");
    });
    await reclaimOrphan(4242, d);
    expect(events).toEqual(["lookup 4242", "sweep"]);
    expect(logs).toEqual(["left Windows pid 4242 alone because its command line could not be read: cim broke"]);
  });

  test("a lookup timeout means no kill", async () => {
    const { d, events, logs } = deps(() => new Promise<string>(() => {}), { lookupWaitMs: 20 });
    await reclaimOrphan(4242, d);
    expect(events).toEqual(["lookup 4242", "sweep"]);
    expect(logs).toEqual(["left Windows pid 4242 alone because its command line could not be read: timed out after 20 ms"]);
  });

  test("a failed kill still sweeps and then reports the failure", async () => {
    const { d, events } = deps(async () => HOST_LINE, {
      killTree: async () => {
        events.push("kill");
        throw new Error("denied");
      },
    });
    await expect(reclaimOrphan(4242, d)).rejects.toThrow(/denied/);
    expect(events).toEqual(["lookup 4242", "kill", "sweep"]);
  });
});
