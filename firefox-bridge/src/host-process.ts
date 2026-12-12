import { LineSplitter } from "./framing.ts";
import type { Runtime } from "./windows.ts";

const PID_PREFIX = "FIREFOX_BRIDGE_PID=";
const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));
const TASKKILL_NOT_FOUND = 128;

export interface HostProcess {
  send(line: string): void;
  onLine(cb: (line: string) => void): void;
  onStderr(cb: (line: string) => void): void;
  winPid: Promise<number>;
  exited: Promise<number>;
  closeStdin(): void;
}

export interface SpawnHostOptions {
  runtime: Runtime;
  hostWin: string;
  args: string[];
  env: Record<string, string>;
  cwdWsl: string;
}

export function parsePidLine(line: string): number | null {
  if (!line.startsWith(PID_PREFIX)) return null;
  const digits = line.slice(PID_PREFIX.length).trim();
  return /^\d+$/.test(digits) ? Number(digits) : null;
}

async function pump(stream: ReadableStream<Uint8Array>, onLine: (line: string) => void): Promise<void> {
  const splitter = new LineSplitter();
  const decoder = new TextDecoder();
  for await (const chunk of stream) {
    for (const line of splitter.push(decoder.decode(chunk, { stream: true }))) onLine(line);
  }
}

// Async pipe errors such as EPIPE would otherwise surface as unhandled rejections.
function swallow(result: unknown): void {
  if (result && typeof (result as PromiseLike<unknown>).then === "function") {
    Promise.resolve(result).catch(() => {});
  }
}

export function spawnHost(o: SpawnHostOptions): HostProcess {
  const proc = Bun.spawn([o.runtime.exeWsl, o.hostWin, ...o.args], {
    cwd: o.cwdWsl,
    env: { ...process.env, ...o.env },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  let hasExited = false;
  const listeners: Array<(line: string) => void> = [];
  const early: string[] = [];
  const stderrListeners: Array<(line: string) => void> = [];
  let resolvePid!: (pid: number) => void;
  let rejectPid!: (err: Error) => void;
  let pidSeen = false;
  const winPid = new Promise<number>((resolve, reject) => {
    resolvePid = resolve;
    rejectPid = reject;
  });
  winPid.catch(() => {});

  const onStdout = (line: string) => {
    if (listeners.length === 0) early.push(line);
    else for (const cb of listeners) cb(line);
  };
  const onStderr = (line: string) => {
    const pid = pidSeen ? null : parsePidLine(line);
    if (pid === null) {
      process.stderr.write(`${line}\n`);
      for (const cb of stderrListeners) {
        try {
          cb(line);
        } catch (e) {
          process.stderr.write(`[firefox-bridge] stderr listener failed: ${describe(e)}\n`);
        }
      }
      return;
    }
    pidSeen = true;
    resolvePid(pid);
  };

  const exited = (async () => {
    const drained = Promise.all([pump(proc.stdout, onStdout), pump(proc.stderr, onStderr)]);
    await proc.exited;
    hasExited = true;
    await drained.catch(() => {});
    const code = proc.exitCode ?? -1;
    if (!pidSeen) rejectPid(new Error(`Windows host exited before reporting its PID (exit ${code})`));
    return code;
  })();

  return {
    winPid,
    exited,
    send(line) {
      if (hasExited) return;
      try {
        proc.stdin.write(line.endsWith("\n") ? line : `${line}\n`);
        swallow(proc.stdin.flush());
      } catch {
        // A sync throw means the pipe is gone and the exit path reports it.
      }
    },
    onLine(cb) {
      listeners.push(cb);
      if (listeners.length === 1) for (const line of early.splice(0)) cb(line);
    },
    onStderr(cb) {
      stderrListeners.push(cb);
    },
    closeStdin() {
      if (hasExited) return;
      try {
        swallow(proc.stdin.end());
      } catch {
        // Already closed.
      }
    },
  };
}

const KILL_WAIT_MS = 5000;
const SWEEP_WAIT_MS = 8000;

export type RunResult = { code: number; stdout: string; stderr: string };
export type WinRunner = (argv: string[], options: { cwd?: string; env: Record<string, string | undefined> }, timeoutMs: number) => Promise<RunResult>;

// Runs a Windows tool and kills it when it outlasts the timeout.
export const runBounded: WinRunner = async (argv, options, timeoutMs) => {
  const name = argv[0]!;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, { ...options, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  } catch (err) {
    throw new Error(`Could not run ${name}: ${(err as Error).message}`);
  }
  const done = Promise.all([
    proc.exited,
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
  ]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      proc.kill();
      reject(new Error(`${name} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  try {
    const [code, stdout, stderr] = await Promise.race([done, timeout]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
};

export async function killWinTree(pid: number, timeoutMs = KILL_WAIT_MS, run: WinRunner = runBounded): Promise<void> {
  const { code, stderr } = await run(["taskkill.exe", "/T", "/F", "/PID", String(pid)], { env: process.env }, timeoutMs);
  if (code === 0 || code === TASKKILL_NOT_FOUND) return;
  throw new Error(`taskkill.exe exited with ${code}: ${stderr.trim()}`);
}

export const SWEEP_ENV = "FIREFOX_BRIDGE_SWEEP_PROFILE";

// Lists firefox.exe pids whose command line contains the profile path from the environment followed by a backslash.
export const SWEEP_SCRIPT = [
  `$p = $env:${SWEEP_ENV}`,
  "if (-not $p) { exit 2 }",
  `Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($p + '\\', [System.StringComparison]::OrdinalIgnoreCase) -ge 0 } | ForEach-Object { $_.ProcessId }`,
].join("; ");

// Copies the environment and adds one variable that WSL forwards to Windows tools.
export function forwardEnv(base: Record<string, string | undefined>, name: string, value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, v] of Object.entries(base)) if (v !== undefined) env[key] = v;
  const forwarded = (env.WSLENV ?? "").split(":").filter(Boolean);
  if (!forwarded.includes(name)) forwarded.push(name);
  env.WSLENV = forwarded.join(":");
  env[name] = value;
  return env;
}

export function sweepCommand(profileWin: string, base: Record<string, string | undefined>): { argv: string[]; env: Record<string, string> } {
  if (profileWin.trim() === "") throw new Error("refusing to sweep with an empty profile path");
  return { argv: ["powershell.exe", "-NoProfile", "-Command", SWEEP_SCRIPT], env: forwardEnv(base, SWEEP_ENV, profileWin) };
}

export function parsePidList(text: string): number[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number)
    .filter((pid) => pid > 0);
}

export async function killProfileFirefox(profileWin: string, timeoutMs = KILL_WAIT_MS, run: WinRunner = runBounded): Promise<void> {
  const { argv, env } = sweepCommand(profileWin, process.env);
  const { code, stdout, stderr } = await run(argv, { cwd: "/mnt/c", env }, timeoutMs);
  if (code !== 0) throw new Error(`Firefox sweep exited with ${code}: ${stderr.trim()}`);
  let firstError: unknown = null;
  for (const pid of parsePidList(stdout)) {
    try {
      await killWinTree(pid, timeoutMs, run);
    } catch (e) {
      firstError ??= e;
    }
  }
  if (firstError !== null) throw firstError;
}

const PID_WAIT_MS = 2000;
const EXIT_WAIT_MS = 3000;

export interface StopHostDeps {
  winPid: Promise<number>;
  exited: Promise<number>;
  closeStdin(): void;
  killTree(pid: number): Promise<void>;
  sweep(): Promise<void>;
  log(message: string): void;
  pidWaitMs?: number;
  exitWaitMs?: number;
  killWaitMs?: number;
  sweepWaitMs?: number;
}

// Resolves with the value, or null on timeout or rejection.
async function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => (timer = setTimeout(() => resolve(null), ms)));
  try {
    return await Promise.race([p.catch(() => null), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

// Resolves with the value, or rejects when it fails or outlasts the timeout.
export async function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms)));
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}


// Kills the tree while the host is alive, since the host can exit first and orphan Firefox.
export async function stopHost(d: StopHostDeps): Promise<void> {
  const pid = await within(d.winPid, d.pidWaitMs ?? PID_WAIT_MS);
  if (pid !== null) {
    try {
      await bounded(d.killTree(pid), d.killWaitMs ?? KILL_WAIT_MS);
    } catch (e) {
      d.log(`failed to kill Windows process tree ${pid}: ${describe(e)}`);
    }
  }
  d.closeStdin();
  await within(d.exited, d.exitWaitMs ?? EXIT_WAIT_MS);
  try {
    await bounded(d.sweep(), d.sweepWaitMs ?? SWEEP_WAIT_MS);
  } catch (e) {
    d.log(`failed to sweep bridge Firefox processes: ${describe(e)}`);
  }
}

interface Emitter {
  on(event: string, cb: (...args: any[]) => void): unknown;
}

// A closed terminal sends SIGHUP, and Bun's default for it would skip the cleanup.
export const SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

// Runs shutdown on a signal or a broken stdout pipe, so neither ends the process before cleanup.
export function watchShutdown(proc: Emitter, stdout: Emitter, shutdown: () => void, log: (message: string) => void): void {
  for (const signal of SHUTDOWN_SIGNALS) proc.on(signal, () => shutdown());
  stdout.on("error", (e: unknown) => {
    log(`stdout failed: ${describe(e)}`);
    shutdown();
  });
}
