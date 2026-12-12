import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { PACKAGE, PINNED_VERSION } from "./config.ts";
import { toWslPath } from "./paths.ts";
import type { Runtime } from "./windows.ts";

export const PATCH_FROM = "run((v) => parseArguments(v, process.argv, false), import.meta.url, false)";
export const PATCH_TO = "run((v) => parseArguments(v, process.argv, true), import.meta.url, true)";

const PACKAGE_JSON = '{"name":"firefox-bridge-host","private":true,"type":"module"}';
const DIST_ENTRY = "node_modules/@mozilla/firefox-mcp/dist/index.js";

export interface InstallDeps {
  log(message: string): void;
  exists(p: string): boolean;
  readText(p: string): string;
  writeText(p: string, s: string): void;
  mkdirp(p: string): void;
  copy(from: string, to: string): void;
  run(exe: string, args: string[], cwd: string): Promise<number>;
}

export function realInstallDeps(): InstallDeps {
  return {
    log: (m) => console.error(`[firefox-bridge] ${m}`),
    exists: (p) => existsSync(p),
    readText: (p) => readFileSync(p, "utf8"),
    writeText: (p, s) => writeFileSync(p, s),
    mkdirp: (p) => void mkdirSync(p, { recursive: true }),
    copy: (from, to) => copyFileSync(from, to),
    run: (exe, args, cwd) =>
      new Promise((resolve, reject) => {
        // fd 2 keeps installer output off the MCP stdout channel
        const child = spawn(exe, args, { cwd, stdio: ["ignore", 2, 2] });
        child.on("error", reject);
        child.on("close", (code) => resolve(code ?? 1));
      }),
  };
}

export function patchEntry(source: string, version: string): string {
  const parts = source.split(PATCH_FROM);
  if (parts.length !== 2) {
    throw new Error(`${PACKAGE}@${version} entry point does not contain the expected text exactly once, the patch needs updating`);
  }
  return parts[0] + PATCH_TO + parts[1];
}

export function installCommand(runtime: Runtime): { exe: string; args: string[] } {
  const spec = `${PACKAGE}@${PINNED_VERSION}`;
  if (runtime.kind === "bun") return { exe: runtime.exeWsl, args: ["add", "--exact", spec] };
  const npmCli = `${runtime.exeWin.replace(/\\[^\\]*$/, "")}\\node_modules\\npm\\bin\\npm-cli.js`;
  return { exe: runtime.exeWsl, args: [npmCli, "install", "--save-exact", "--no-fund", "--no-audit", spec] };
}

export async function ensureInstalled(
  runtime: Runtime,
  installWin: string,
  hostSrcWsl: string,
  deps: InstallDeps,
): Promise<string> {
  const dir = toWslPath(installWin, process.env.WSL_DISTRO_NAME ?? "");
  if (!dir) throw new Error(`cannot reach the install folder from WSL: ${installWin}`);
  const marker = `${dir}/.patched`;

  const fresh = !deps.exists(marker);
  if (fresh) {
    deps.mkdirp(dir);
    deps.writeText(`${dir}/package.json`, PACKAGE_JSON);
    const { exe, args } = installCommand(runtime);
    deps.log(`installing ${PACKAGE}@${PINNED_VERSION} (first run, may take a minute)`);
    const code = await deps.run(exe, args, dir);
    if (code !== 0) throw new Error(`installing ${PACKAGE}@${PINNED_VERSION} failed with exit code ${code}`);
    const entry = `${dir}/${DIST_ENTRY}`;
    const source = deps.readText(entry);
    const patched = source.split(PATCH_TO).length === 2 && !source.includes(PATCH_FROM);
    if (!patched) deps.writeText(entry, patchEntry(source, PINNED_VERSION));
  }

  deps.copy(hostSrcWsl, `${dir}/host.mjs`);
  if (fresh) deps.writeText(marker, PINNED_VERSION);
  return `${installWin}\\host.mjs`;
}
