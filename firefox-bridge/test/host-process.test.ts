import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SWEEP_ENV, SWEEP_SCRIPT, killProfileFirefox, killWinTree, parsePidLine, parsePidList, runBounded, watchShutdown, spawnHost, stopHost, sweepCommand, type RunResult, type WinRunner } from "../src/host-process.ts";
import type { Runtime } from "../src/windows.ts";

const runtime: Runtime = { kind: "bun", exeWsl: process.execPath, exeWin: process.execPath };

let dir: string;
let savedPath: string | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fb-host-"));
  savedPath = process.env.PATH;
});

afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(dir, { recursive: true, force: true });
});

function script(body: string): string {
  const file = join(dir, "host.mjs");
  writeFileSync(file, body);
  return file;
}

function host(body: string, env: Record<string, string> = {}) {
  return spawnHost({ runtime, hostWin: script(body), args: [], env, cwdWsl: dir });
}

const ECHO = `
console.error("FIREFOX_BRIDGE_PID=77");
process.stdin.on("data", (d) => process.stdout.write(d));
`;

describe("parsePidLine", () => {
  test("parses the pid marker", () => {
    expect(parsePidLine("FIREFOX_BRIDGE_PID=1234")).toBe(1234);
    expect(parsePidLine("FIREFOX_BRIDGE_PID=abc")).toBeNull();
    expect(parsePidLine("other")).toBeNull();
  });
});

describe("spawnHost", () => {
  test("resolves winPid and relays stdout lines", async () => {
    const h = host(ECHO);
    const lines: string[] = [];
    h.onLine((l) => lines.push(l));
    expect(await h.winPid).toBe(77);
    h.send('{"a":1}');
    await Bun.sleep(300);
    expect(lines).toEqual(['{"a":1}']);
    h.closeStdin();
    expect(await h.exited).toBe(0);
  });

  test("rejects winPid when the host exits first", async () => {
    const h = host("process.exit(3);");
    await expect(h.winPid).rejects.toThrow(/exited before reporting its PID \(exit 3\)/);
    expect(await h.exited).toBe(3);
  });

  test("buffers early lines for the first listener and fans out to all", async () => {
    const h = host(`
      console.error("FIREFOX_BRIDGE_PID=5");
      console.log("early");
      process.stdin.on("data", (d) => process.stdout.write(d));
    `);
    await h.winPid;
    await Bun.sleep(200);
    const a: string[] = [];
    const b: string[] = [];
    h.onLine((l) => a.push(l));
    h.onLine((l) => b.push(l));
    expect(a).toEqual(["early"]);
    expect(b).toEqual([]);
    h.send("later");
    await Bun.sleep(300);
    expect(a).toEqual(["early", "later"]);
    expect(b).toEqual(["later"]);
    h.closeStdin();
    await h.exited;
  });

  test("a closed child stdin never causes an unhandled rejection", async () => {
    const seen: unknown[] = [];
    const spy = (reason: unknown) => seen.push(reason);
    process.on("unhandledRejection", spy);
    try {
      const h = host(`
        console.error("FIREFOX_BRIDGE_PID=5");
        process.stdin.destroy();
        setTimeout(() => {}, 1500);
      `);
      await h.winPid;
      await Bun.sleep(200);
      const payload = "x".repeat(64 * 1024);
      for (let i = 0; i < 20; i++) {
        h.send(payload);
        await Bun.sleep(10);
      }
      h.closeStdin();
      await h.exited;
      await Bun.sleep(100);
    } finally {
      process.off("unhandledRejection", spy);
    }
    expect(seen).toEqual([]);
  });

  test("passes env to the child", async () => {
    const h = host(
      `console.error("FIREFOX_BRIDGE_PID=5"); console.log(process.env.FB_TEST);`,
      { FB_TEST: "hello" },
    );
    const lines: string[] = [];
    h.onLine((l) => lines.push(l));
    await h.exited;
    expect(lines).toEqual(["hello"]);
  });

  test("send is a silent no-op after exit", async () => {
    const h = host("process.exit(0);");
    await h.exited;
    expect(() => h.send("late")).not.toThrow();
  });

  test("onStderr receives non-PID lines", async () => {
    const h = host(`
      console.error("FIREFOX_BRIDGE_PID=5");
      console.error("[firefox-mcp] Firefox instance reset - will reconnect on next tool call");
      console.error("FIREFOX_BRIDGE_PID=6");
    `);
    const lines: string[] = [];
    h.onStderr((l) => lines.push(l));
    const copied: unknown[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: any) => (copied.push(chunk), true));
    try {
      await h.exited;
    } finally {
      spy.mockRestore();
    }
    expect(await h.winPid).toBe(5);
    expect(lines).toEqual(["[firefox-mcp] Firefox instance reset - will reconnect on next tool call", "FIREFOX_BRIDGE_PID=6"]);
    expect(copied).toEqual(lines.map((l) => `${l}\n`));
  });

  test("a throwing stderr listener is logged and the pump keeps going", async () => {
    const h = host(`
      console.error("FIREFOX_BRIDGE_PID=5");
      console.error("one");
      console.error("two");
    `);
    const lines: string[] = [];
    h.onStderr((l) => {
      lines.push(l);
      throw new Error("listener broke");
    });
    const copied: unknown[] = [];
    const spy = spyOn(process.stderr, "write").mockImplementation((chunk: any) => (copied.push(chunk), true));
    try {
      await h.exited;
    } finally {
      spy.mockRestore();
    }
    expect(lines).toEqual(["one", "two"]);
    expect(copied).toEqual(["one\n", "[firefox-bridge] stderr listener failed: listener broke\n", "two\n", "[firefox-bridge] stderr listener failed: listener broke\n"]);
  });

  test("exited resolves -1 when killed by a signal", async () => {
    const h = host(`process.kill(process.pid, "SIGKILL");`);
    expect(await h.exited).toBe(-1);
  });
});

// Kill tests run every Windows tool through a fake runner with an empty PATH, so a real taskkill.exe can never start.
function fakeRunner(answer: (argv: string[]) => RunResult | Promise<RunResult> = () => ok("")) {
  const calls: { argv: string[]; cwd?: string; env: Record<string, string | undefined>; timeoutMs: number }[] = [];
  const run: WinRunner = async (argv, options, timeoutMs) => {
    calls.push({ argv, ...options, timeoutMs });
    return answer(argv);
  };
  return { run, calls };
}

const ok = (stdout: string): RunResult => ({ code: 0, stdout, stderr: "" });

describe("runBounded", () => {
  test("returns the exit code, stdout and stderr", async () => {
    expect(await runBounded(["/bin/sh", "-c", "echo out; echo err >&2; exit 3"], { env: process.env }, 2000)).toEqual({ code: 3, stdout: "out\n", stderr: "err\n" });
  });

  test("kills a hung tool after the timeout", async () => {
    const started = Date.now();
    await expect(runBounded(["/bin/sh", "-c", "exec sleep 5"], { env: process.env }, 100)).rejects.toThrow(/\/bin\/sh timed out after 100 ms/);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("rejects when the tool is missing", async () => {
    process.env.PATH = dir;
    await expect(runBounded(["fb-missing-tool.exe"], { env: process.env }, 2000)).rejects.toThrow(/fb-missing-tool.exe/);
  });
});

describe("killWinTree", () => {
  beforeEach(() => void (process.env.PATH = dir));

  test("runs taskkill with the tree flags and pid through the runner", async () => {
    const { run, calls } = fakeRunner();
    await killWinTree(42, 1234, run);
    expect(calls.map((c) => [c.argv, c.timeoutMs])).toEqual([[["taskkill.exe", "/T", "/F", "/PID", "42"], 1234]]);
  });

  test("ignores exit 128", async () => {
    const { run } = fakeRunner(() => ({ code: 128, stdout: "", stderr: "" }));
    await killWinTree(42, 100, run);
  });

  test("rejects other failures with stderr", async () => {
    const { run } = fakeRunner(() => ({ code: 1, stdout: "", stderr: "access denied\n" }));
    await expect(killWinTree(42, 100, run)).rejects.toThrow(/taskkill.exe exited with 1: access denied/);
  });

  test("passes a runner failure on", async () => {
    const { run } = fakeRunner(() => Promise.reject(new Error("taskkill.exe timed out after 100 ms")));
    await expect(killWinTree(42, 100, run)).rejects.toThrow(/taskkill.exe timed out after 100 ms/);
  });
});

const PROFILE = "C:\\Users\\o'neil\\AppData\\Local\\firefox-bridge\\profile [1]";

describe("sweepCommand", () => {
  test("runs the fixed script and passes the profile only through the environment", () => {
    const { argv, env } = sweepCommand(PROFILE, { WSLENV: "FOO/p", PATH: "/bin" });
    expect(argv).toEqual(["powershell.exe", "-NoProfile", "-Command", SWEEP_SCRIPT]);
    expect(SWEEP_SCRIPT).not.toContain("o'neil");
    expect(env[SWEEP_ENV]).toBe(PROFILE);
    expect(env.WSLENV).toBe(`FOO/p:${SWEEP_ENV}`);
    expect(env.PATH).toBe("/bin");
  });

  test("does not repeat the variable in WSLENV", () => {
    expect(sweepCommand(PROFILE, { WSLENV: SWEEP_ENV }).env.WSLENV).toBe(SWEEP_ENV);
    expect(sweepCommand(PROFILE, {}).env.WSLENV).toBe(SWEEP_ENV);
  });

  test("matches firefox.exe by a literal case insensitive command line search", () => {
    expect(SWEEP_SCRIPT).toContain("Name='firefox.exe'");
    expect(SWEEP_SCRIPT).toContain(`$env:${SWEEP_ENV}`);
    expect(SWEEP_SCRIPT).toContain("OrdinalIgnoreCase");
    expect(SWEEP_SCRIPT).not.toContain("-like");
  });

  test("matches the profile path only when a backslash follows it", () => {
    expect(SWEEP_SCRIPT).toContain("IndexOf($p + '\\', [System.StringComparison]::OrdinalIgnoreCase)");
  });

  test("refuses an empty profile path", () => {
    expect(() => sweepCommand("", {})).toThrow(/profile/);
    expect(() => sweepCommand("   ", {})).toThrow(/profile/);
  });
});

describe("parsePidList", () => {
  test("reads one pid per line and skips blanks and noise", () => {
    expect(parsePidList("11\r\n22\n\n  33 \nwarning\n0\n")).toEqual([11, 22, 33]);
  });
});

describe("killProfileFirefox", () => {
  beforeEach(() => void (process.env.PATH = dir));

  const taskkills = (calls: { argv: string[] }[]) => calls.filter((c) => c.argv[0] === "taskkill.exe").map((c) => c.argv.join(" "));

  test("kills the tree of every pid the sweep finds", async () => {
    const { run, calls } = fakeRunner((argv) => ok(argv[0] === "powershell.exe" ? "11\r\n22\r\n" : ""));
    await killProfileFirefox(PROFILE, 100, run);
    expect(calls[0]!.argv).toEqual(["powershell.exe", "-NoProfile", "-Command", SWEEP_SCRIPT]);
    expect(calls[0]!.env[SWEEP_ENV]).toBe(PROFILE);
    expect(calls[0]!.cwd).toBe("/mnt/c");
    expect(taskkills(calls)).toEqual(["taskkill.exe /T /F /PID 11", "taskkill.exe /T /F /PID 22"]);
  });

  test("does nothing when no process matches", async () => {
    const { run, calls } = fakeRunner();
    await killProfileFirefox(PROFILE, 100, run);
    expect(taskkills(calls)).toEqual([]);
  });

  test("passes the timeout to the sweep and to each kill", async () => {
    const { run, calls } = fakeRunner((argv) => ok(argv[0] === "powershell.exe" ? "11\r\n" : ""));
    await killProfileFirefox(PROFILE, 321, run);
    expect(calls.map((c) => c.timeoutMs)).toEqual([321, 321]);
  });

  test("carries on to the remaining pids after one kill fails", async () => {
    const { run, calls } = fakeRunner((argv) => {
      if (argv[0] === "powershell.exe") return ok("11\r\n22\r\n");
      if (argv[4] === "11") return Promise.reject(new Error("taskkill.exe timed out after 100 ms"));
      return ok("");
    });
    await expect(killProfileFirefox(PROFILE, 100, run)).rejects.toThrow(/taskkill.exe timed out after 100 ms/);
    expect(taskkills(calls)).toEqual(["taskkill.exe /T /F /PID 11", "taskkill.exe /T /F /PID 22"]);
  });

  test("rejects when the sweep fails", async () => {
    const { run, calls } = fakeRunner(() => ({ code: 1, stdout: "", stderr: "cim broke\n" }));
    await expect(killProfileFirefox(PROFILE, 100, run)).rejects.toThrow(/cim broke/);
    expect(taskkills(calls)).toEqual([]);
  });
});

describe("stopHost", () => {
  function fakeHost(o: { pid?: Promise<number>; exitsOnStdinClose?: boolean; killFails?: boolean } = {}) {
    const events: string[] = [];
    const logs: string[] = [];
    let exit!: (code: number) => void;
    const exited = new Promise<number>((r) => (exit = r));
    const deps = {
      winPid: o.pid ?? Promise.resolve(42),
      exited,
      closeStdin: () => {
        events.push("closeStdin");
        if (o.exitsOnStdinClose !== false) exit(0);
      },
      killTree: async (pid: number) => {
        events.push(`killTree ${pid}`);
        if (o.killFails) throw new Error("denied");
      },
      sweep: async () => void events.push("sweep"),
      log: (m: string) => void logs.push(m),
      pidWaitMs: 20,
      exitWaitMs: 20,
    };
    return { deps, events, logs };
  }

  test("kills the tree before closing stdin, then sweeps", async () => {
    const { deps, events } = fakeHost();
    await stopHost(deps);
    expect(events).toEqual(["killTree 42", "closeStdin", "sweep"]);
  });

  test("still closes stdin and sweeps when the pid never arrives", async () => {
    const { deps, events } = fakeHost({ pid: new Promise<number>(() => {}) });
    await stopHost(deps);
    expect(events).toEqual(["closeStdin", "sweep"]);
  });

  test("still closes stdin and sweeps when the pid was rejected", async () => {
    const pid = Promise.reject(new Error("no pid"));
    pid.catch(() => {});
    const { deps, events } = fakeHost({ pid });
    await stopHost(deps);
    expect(events).toEqual(["closeStdin", "sweep"]);
  });

  test("logs a failed tree kill and carries on", async () => {
    const { deps, events, logs } = fakeHost({ killFails: true });
    await stopHost(deps);
    expect(events).toEqual(["killTree 42", "closeStdin", "sweep"]);
    expect(logs).toEqual(["failed to kill Windows process tree 42: denied"]);
  });

  test("bounds the wait for exit", async () => {
    const { deps, events } = fakeHost({ exitsOnStdinClose: false });
    await stopHost(deps);
    expect(events).toEqual(["killTree 42", "closeStdin", "sweep"]);
  });

  test("bounds a hung tree kill and carries on", async () => {
    const { deps, events, logs } = fakeHost();
    await stopHost({ ...deps, killWaitMs: 20, killTree: (pid) => (events.push(`killTree ${pid}`), new Promise<void>(() => {})) });
    expect(events).toEqual(["killTree 42", "closeStdin", "sweep"]);
    expect(logs).toEqual(["failed to kill Windows process tree 42: timed out after 20 ms"]);
  });

  test("bounds a hung sweep", async () => {
    const { deps, logs } = fakeHost();
    await stopHost({ ...deps, sweepWaitMs: 20, sweep: () => new Promise<void>(() => {}) });
    expect(logs).toEqual(["failed to sweep bridge Firefox processes: timed out after 20 ms"]);
  });

  test("logs a failed sweep", async () => {
    const { deps, logs } = fakeHost();
    await stopHost({ ...deps, sweep: async () => { throw new Error("cim broke"); } });
    expect(logs).toEqual(["failed to sweep bridge Firefox processes: cim broke"]);
  });
});

describe("watchShutdown", () => {
  function setup() {
    const proc = new EventEmitter();
    const stdout = new EventEmitter();
    const events: string[] = [];
    watchShutdown(proc, stdout, () => void events.push("shutdown"), (m) => void events.push(m));
    return { proc, stdout, events };
  }

  test("a closing terminal, Ctrl+C and a kill each shut down", () => {
    for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
      const { proc, events } = setup();
      proc.emit(signal);
      expect(events).toEqual(["shutdown"]);
    }
  });

  test("a broken stdout pipe is logged and shuts down instead of crashing", () => {
    const { stdout, events } = setup();
    expect(() => stdout.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))).not.toThrow();
    expect(events).toEqual(["stdout failed: write EPIPE", "shutdown"]);
  });
});
