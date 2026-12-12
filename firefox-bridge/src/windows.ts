import { existsSync } from "node:fs";
import { toWslPath } from "./paths.ts";

type Env = Record<string, string | undefined>;

export interface WinProbe {
  exists(wslPath: string): boolean;
  cmd(script: string): string;
  where(exe: string): string | null;
}

export interface WinDirs {
  localAppData: string;
  userProfile: string;
}

export interface Runtime {
  kind: "bun" | "node";
  exeWin: string;
  exeWsl: string;
}

const NODE_DEFAULT = "C:\\Program Files\\nodejs\\node.exe";
const FIREFOX_DEFAULTS = [
  "C:\\Program Files\\Firefox Developer Edition\\firefox.exe",
  "C:\\Program Files\\Mozilla Firefox\\firefox.exe",
  "C:\\Program Files\\Firefox Nightly\\firefox.exe",
];

function distro(): string {
  return process.env.WSL_DISTRO_NAME ?? "";
}

function decode(buf: Uint8Array): string {
  return new TextDecoder().decode(buf).replaceAll("\r", "");
}

export function realProbe(): WinProbe {
  return {
    exists: (wslPath) => existsSync(wslPath),
    cmd(script) {
      const r = Bun.spawnSync(["cmd.exe", "/d", "/c", script], { cwd: "/mnt/c", stdout: "pipe", stderr: "pipe" });
      return decode(r.stdout).trim();
    },
    where(exe) {
      const r = Bun.spawnSync(["where.exe", exe], { cwd: "/mnt/c", stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return null;
      return decode(r.stdout).split("\n")[0]!.trim() || null;
    },
  };
}

export function getWindowsDirs(probe: WinProbe): WinDirs {
  const out = probe.cmd("echo %LOCALAPPDATA%^|%USERPROFILE%");
  const [localAppData, userProfile] = out.split("|");
  if (!localAppData || !userProfile) throw new Error(`Could not read Windows folders from cmd.exe, got: ${JSON.stringify(out)}`);
  return { localAppData, userProfile };
}

function runtimeFor(probe: WinProbe, kind: "bun" | "node", exeWin: string): Runtime | null {
  const exeWsl = toWslPath(exeWin, distro());
  return exeWsl && probe.exists(exeWsl) ? { kind, exeWin, exeWsl } : null;
}

function runtimeOnPath(probe: WinProbe, kind: "bun" | "node"): Runtime | null {
  const exeWin = probe.where(`${kind}.exe`);
  const exeWsl = exeWin ? toWslPath(exeWin, distro()) : null;
  return exeWin && exeWsl ? { kind, exeWin, exeWsl } : null;
}

function findKind(probe: WinProbe, dirs: WinDirs, kind: "bun" | "node"): Runtime | null {
  const known = kind === "bun" ? `${dirs.userProfile}\\.bun\\bin\\bun.exe` : NODE_DEFAULT;
  return runtimeFor(probe, kind, known) ?? runtimeOnPath(probe, kind);
}

export function findRuntime(probe: WinProbe, dirs: WinDirs, env: Env): Runtime {
  const forced = env.FIREFOX_BRIDGE_RUNTIME;
  if (forced === "bun" || forced === "node") {
    const found = findKind(probe, dirs, forced);
    if (!found) throw new Error(`FIREFOX_BRIDGE_RUNTIME=${forced} but ${forced}.exe was not found on Windows.`);
    return found;
  }
  const found = findKind(probe, dirs, "bun") ?? findKind(probe, dirs, "node");
  if (!found) {
    throw new Error(
      'No Windows JS runtime found. Install Bun with: powershell -c "irm bun.sh/install.ps1 | iex" (Node from nodejs.org also works).',
    );
  }
  return found;
}

export function findFirefox(probe: WinProbe, env: Env): string {
  const override = env.FIREFOX_BRIDGE_FIREFOX_PATH;
  if (override) return override;
  for (const candidate of FIREFOX_DEFAULTS) {
    const wsl = toWslPath(candidate, distro());
    if (wsl && probe.exists(wsl)) return candidate;
  }
  throw new Error("Firefox was not found on Windows. Install it or set FIREFOX_BRIDGE_FIREFOX_PATH to firefox.exe.");
}
