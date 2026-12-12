import { posix } from "node:path";

export const PATH_KEYS = ["saveTo", "filePath", "path", "firefoxPath", "profilePath"] as const;

const DRIVE = /^[A-Za-z]:[\\/]/;
const MNT = /^\/mnt\/([A-Za-z])(?:\/(.*))?$/;
const WSL_UNC = /^\\\\wsl(?:\.localhost|\$)\\([^\\]+)(?:\\(.*))?$/i;
const WINDOWS_PATH_IN_TEXT = /(?:[A-Za-z]:\\|\\\\wsl(?:\.localhost|\$)\\)[^\r\n"'`]*?(?= \(|[\r\n"'`]|$)/gi;

export function isWindowsPath(p: string): boolean {
  return DRIVE.test(p) || p.startsWith("\\\\");
}

export function toWindowsPath(p: string, cwd: string, distro: string): string {
  if (isWindowsPath(p)) return p;
  const abs = posix.resolve(cwd, p);
  const mnt = MNT.exec(abs);
  if (mnt) {
    const rest = (mnt[2] ?? "").replaceAll("/", "\\");
    return `${mnt[1]!.toUpperCase()}:\\${rest}`;
  }
  const rest = abs.slice(1).replaceAll("/", "\\");
  return rest ? `\\\\wsl.localhost\\${distro}\\${rest}` : `\\\\wsl.localhost\\${distro}\\`;
}

export function toWslPath(p: string, distro: string): string | null {
  if (DRIVE.test(p)) {
    const rest = p.slice(3).replaceAll("\\", "/");
    return `/mnt/${p[0]!.toLowerCase()}${rest ? `/${rest}` : ""}`;
  }
  const unc = WSL_UNC.exec(p);
  if (unc && unc[1]!.toLowerCase() === distro.toLowerCase()) {
    return `/${(unc[2] ?? "").replaceAll("\\", "/")}`;
  }
  return null;
}

export function translateArgs(args: Record<string, unknown>, cwd: string, distro: string): Record<string, unknown> {
  const out = { ...args };
  for (const key of PATH_KEYS) {
    const value = out[key];
    if (typeof value === "string" && value !== "") out[key] = toWindowsPath(value, cwd, distro);
  }
  return out;
}

export function rewriteWindowsPaths(text: string, distro: string): string {
  return text.replace(WINDOWS_PATH_IN_TEXT, (match) => toWslPath(match, distro) ?? match);
}
