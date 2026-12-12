import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PINNED_VERSION, bidiEnabled, bridgePaths, buildChildArgs, buildChildEnv, mergeUserJs } from "./config.ts";
import { LineSplitter, parseMessage, serialize } from "./framing.ts";
import { handleGameTool } from "./game-tools.ts";
import { killProfileFirefox, killWinTree, spawnHost, stopHost, watchShutdown } from "./host-process.ts";
import { ensureInstalled, realInstallDeps } from "./install.ts";
import { BridgeLock, isWslPidAlive } from "./lock.ts";
import { toWslPath } from "./paths.ts";
import { lookupCommandLine, reclaimOrphan } from "./reclaim.ts";
import { preparePointerLock } from "./pointer-lock.ts";
import { Proxy } from "./proxy.ts";
import { findFirefox, findRuntime, getWindowsDirs, realProbe } from "./windows.ts";

const INSTALL_ONLY = "--install-only";
// Mozilla 0.11.2 logs this when Firefox closes, restarts or is found disconnected.
const SESSION_RESET_LINE = "Firefox instance reset";

function log(message: string): void {
  console.error(`[firefox-bridge] ${message}`);
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const distro = process.env.WSL_DISTRO_NAME;
  if (!distro) throw new Error("firefox-bridge must run inside WSL");

  const probe = realProbe();
  const dirs = getWindowsDirs(probe);
  const runtime = findRuntime(probe, dirs, process.env);
  const firefoxPath = findFirefox(probe, process.env);
  const paths = bridgePaths(dirs.localAppData, PINNED_VERSION);

  const hostSrc = join(import.meta.dir, "..", "host", "host.mjs");
  const hostWin = await ensureInstalled(runtime, paths.install, hostSrc, realInstallDeps());
  const argv = process.argv.slice(2);
  if (argv.includes(INSTALL_ONLY)) {
    log(`installed ${PINNED_VERSION} at ${paths.install}`);
    process.exit(0);
  }

  const gameToolsEnabled = bidiEnabled(process.env);
  if (!gameToolsEnabled) log("the bidi tool module is off, so the game-input tools are hidden and pointer lock is not emulated");

  const installWsl = toWslPath(paths.install, distro);
  const lockWsl = toWslPath(paths.lock, distro);
  const userJsWsl = toWslPath(paths.userJs, distro);
  if (!installWsl || !lockWsl || !userJsWsl) throw new Error(`cannot reach the bridge folder from WSL: ${paths.root}`);

  // Firefox reads user.js on every start of the bridge profile, and the proxy never lets restart_firefox leave it.
  try {
    mkdirSync(dirname(userJsWsl), { recursive: true });
    writeFileSync(userJsWsl, mergeUserJs(existsSync(userJsWsl) ? readFileSync(userJsWsl, "utf8") : ""));
  } catch (e) {
    throw new Error(`cannot keep pointer lock disabled in ${paths.userJs}: ${describe(e)}`);
  }

  const child = spawnHost({
    runtime,
    hostWin,
    args: buildChildArgs({
      firefoxPath,
      profilePath: paths.profile,
      env: process.env,
      extraArgs: argv.filter((a) => a !== INSTALL_ONLY),
    }),
    env: buildChildEnv(process.env),
    cwdWsl: installWsl,
  });

  const sweep = () => killProfileFirefox(paths.profile);
  // A stale holder's host may be gone already, so its Firefox is swept by profile too.
  const reclaim = (pid: number) => reclaimOrphan(pid, { hostWin, lookupCommandLine, killTree: killWinTree, sweep, log });
  const lock = new BridgeLock(lockWsl, { isWslPidAlive, reclaimOrphan: reclaim });
  // Only the lock holder owns the profile, so a refused session never sweeps.
  const sweepIfHeld = () => (lock.held ? sweep() : Promise.resolve());

  const acquireLock = async (): Promise<string | null> => {
    if (lock.held) return null;
    let winPid: number;
    try {
      winPid = await child.winPid;
    } catch (e) {
      return describe(e);
    }
    const result = await lock.tryAcquire({ wslPid: process.pid, winPid, startedAt });
    if (result.ok) return null;
    const h = result.holder;
    return `firefox-bridge is in use by another Claude Code session (WSL pid ${h.wslPid}, started ${h.startedAt}). Close that session or call close_firefox_session there.`;
  };

  const proxy = new Proxy({
    sendToClient: (m) => void process.stdout.write(serialize(m)),
    sendToChild: (m) => child.send(serialize(m)),
    cwd: process.cwd(),
    distro,
    bridgeProfile: paths.profile,
    gameToolsEnabled,
    acquireLock,
    releaseLock: () => lock.release(),
    handleGameTool,
    prepareSession: gameToolsEnabled ? preparePointerLock : undefined,
  });

  child.onLine((line) => {
    const msg = parseMessage(line);
    if (!msg) return log(`dropped non-JSON child output: ${line}`);
    try {
      proxy.fromChild(msg);
    } catch (e) {
      log(`failed to handle child message: ${describe(e)}`);
    }
  });
  child.onStderr((line) => {
    if (line.includes(SESSION_RESET_LINE)) proxy.sessionReset();
  });

  let shuttingDown = false;
  const releaseLock = () => {
    try {
      lock.release();
    } catch (e) {
      log(`failed to release lock: ${describe(e)}`);
    }
  };

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopHost({
      winPid: child.winPid,
      exited: child.exited,
      closeStdin: () => child.closeStdin(),
      killTree: killWinTree,
      sweep: sweepIfHeld,
      log,
    });
    releaseLock();
    process.exit(0);
  };

  child.exited.then(async (code) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`Windows host exited on its own with code ${code}`);
    await sweepIfHeld().catch((e) => log(`failed to sweep bridge Firefox processes: ${describe(e)}`));
    releaseLock();
    process.exit(1);
  });

  watchShutdown(process, process.stdout, () => void shutdown(), log);

  const splitter = new LineSplitter();
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    for (const line of splitter.push(chunk)) {
      const msg = parseMessage(line);
      if (!msg) {
        if (line.trim() !== "") log(`dropped non-JSON client input: ${line}`);
        continue;
      }
      proxy.fromClient(msg).catch((e) => log(`failed to handle client message: ${describe(e)}`));
    }
  });
  process.stdin.on("end", () => void shutdown());
}

main().catch((e) => {
  log(describe(e));
  process.exit(1);
});
