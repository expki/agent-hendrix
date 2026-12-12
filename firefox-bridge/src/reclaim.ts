import { bounded, forwardEnv, runBounded, type WinRunner } from "./host-process.ts";

export const CHECK_PID_ENV = "FIREFOX_BRIDGE_CHECK_PID";
const LOOKUP_WAIT_MS = 5000;

const describe = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Prints the command line of the process whose id comes from the environment.
export const COMMAND_LINE_SCRIPT = [
  `$id = $env:${CHECK_PID_ENV}`,
  "if ($id -notmatch '^[0-9]+$') { exit 2 }",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  `$p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"`,
  "if ($p) { $p.CommandLine }",
].join("; ");

export function commandLineQuery(pid: number, base: Record<string, string | undefined>): { argv: string[]; env: Record<string, string> } {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`refusing to look up pid ${pid}`);
  return { argv: ["powershell.exe", "-NoProfile", "-Command", COMMAND_LINE_SCRIPT], env: forwardEnv(base, CHECK_PID_ENV, String(pid)) };
}

// Resolves with the command line, or an empty string when the process is gone.
export async function lookupCommandLine(pid: number, timeoutMs = LOOKUP_WAIT_MS, run: WinRunner = runBounded): Promise<string> {
  const { argv, env } = commandLineQuery(pid, process.env);
  const { code, stdout, stderr } = await run(argv, { cwd: "/mnt/c", env }, timeoutMs);
  if (code !== 0) throw new Error(`command line lookup exited with ${code}: ${stderr.trim()}`);
  return stdout.trim();
}

export function isBridgeHost(commandLine: string, hostWin: string): boolean {
  return hostWin !== "" && commandLine.toLowerCase().includes(hostWin.toLowerCase());
}

export interface ReclaimDeps {
  hostWin: string;
  lookupCommandLine(pid: number): Promise<string>;
  killTree(pid: number): Promise<void>;
  sweep(): Promise<void>;
  log(message: string): void;
  lookupWaitMs?: number;
}

// Windows reuses pids, so a stale holder's tree is killed only while its pid still runs the bridge host.
export async function reclaimOrphan(pid: number, d: ReclaimDeps): Promise<void> {
  let verified = false;
  try {
    verified = isBridgeHost(await bounded(d.lookupCommandLine(pid), d.lookupWaitMs ?? LOOKUP_WAIT_MS), d.hostWin);
    if (!verified) d.log(`left Windows pid ${pid} alone because it no longer runs the bridge host`);
  } catch (e) {
    d.log(`left Windows pid ${pid} alone because its command line could not be read: ${describe(e)}`);
  }
  // The profile sweep only matches the bridge profile, so it is safe without the check.
  try {
    if (verified) await d.killTree(pid);
  } finally {
    await d.sweep();
  }
}
