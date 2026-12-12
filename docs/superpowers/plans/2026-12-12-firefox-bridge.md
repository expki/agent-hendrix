# firefox-bridge Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Claude Code plugin that lets Claude in WSL fully control a Windows Firefox (with working WebGPU) through Mozilla's MCP, plus game-input tools.

**Architecture:** A Bun/TypeScript MCP proxy runs in WSL. It installs the pinned `@mozilla/firefox-mcp` into a Windows folder, flips one `allowPrivileged` switch in its entry point, and runs it on Windows (bun.exe or node.exe) through WSL interop via a tiny `host.mjs` bootstrap. The proxy passes JSON-RPC through, translates file paths, gates Firefox use with a lock, and adds game-input tools built on Mozilla's `send_bidi_command`.

**Tech Stack:** Bun 1.4 (WSL), TypeScript run directly by Bun, `bun test`. No runtime npm dependencies in the wrapper: Bun and Node built-ins only. Windows side: `@mozilla/firefox-mcp@0.11.2` on bun.exe or node.exe.

**Spec:** `docs/superpowers/specs/2026-12-12-firefox-bridge-design.md`

## Global Constraints

- Plugin directory `firefox-bridge/`, plugin and MCP server name `firefox-bridge`.
- Pinned package `@mozilla/firefox-mcp`, version `0.11.2`, held in one constant.
- Patch text, replaced exactly once or refuse to run: `run((v) => parseArguments(v, process.argv, false), import.meta.url, false)` becomes `run((v) => parseArguments(v, process.argv, true), import.meta.url, true)`.
- Windows folders under `%LOCALAPPDATA%\firefox-bridge\`: `mcp\<version>` (install), `profile` (Firefox profile), `bridge.lock`.
- Child env always: `NODE_ENV=production`, `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1`, both listed in `WSLENV`.
- Child args always: `--firefox-path`, `--profile-path`, `--unrestricted-save-paths`; `--tool-preset all` unless `FIREFOX_BRIDGE_TOOL_PRESET` or `FIREFOX_BRIDGE_TOOLS` say otherwise. Never `--headless`.
- Env overrides: `FIREFOX_BRIDGE_RUNTIME` (`bun`|`node`), `FIREFOX_BRIDGE_FIREFOX_PATH`, `FIREFOX_BRIDGE_TOOL_PRESET`, `FIREFOX_BRIDGE_TOOLS`.
- The wrapper's stdout carries only JSON-RPC lines. All logging goes to stderr, prefixed `[firefox-bridge] `.
- Code comments (from the user's CLAUDE.md): one line each, plain prose, no em dashes, no semicolons, no hyphens joining clauses.
- Commit messages: short imperative sentence like the repo history, ending with the trailer `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Work happens on branch `firefox-bridge`.
- All test commands run from `firefox-bridge/`.

## Review Focus

1. Windows paths containing spaces (a user folder like `C:\Users\Jane Doe\...`) in "saved to" results must be rewritten whole, not cut at the space. Test in Task 1.
2. An install interrupted halfway (folder exists, no `.patched` marker) must reinstall on the next start, not fail or run an unpatched copy. Test in Task 4.
3. A child that exits before printing its PID line must turn pending tool calls into errors, not hang them forever. Test in Task 6.
4. A wrapper killed without cleanup (Claude Code crash) leaves a stale lock and an orphaned Firefox. The next session must reclaim the lock and kill the orphan's process tree. Test in Task 5.
5. A selector that matches nothing, or BiDi rejecting a move as out of bounds, must come back to Claude as an `isError` result with the message, never a thrown exception that drops the response. Test in Task 9.

---

## File Structure

```
firefox-bridge/
  .claude-plugin/plugin.json   plugin manifest with the mcpServers entry
  package.json                 private, type module, test scripts, @types/bun dev dependency only
  tsconfig.json                editor types for Bun
  README.md                    install, prerequisites, security, troubleshooting
  host/host.mjs                Windows bootstrap: prints its PID, imports the patched entry
  src/paths.ts                 WSL and Windows path conversion, argument and text rewriting
  src/framing.ts               newline-delimited JSON-RPC splitting and parsing
  src/windows.ts               Windows discovery: folders, runtime, Firefox
  src/config.ts                pinned version, bridge folders, child args and env
  src/install.ts               install the pinned package, apply the patch, copy host.mjs
  src/lock.ts                  single-session lock with stale reclaim
  src/host-process.ts          spawn the Windows host, read its PID, kill its tree
  src/game-input.ts            key codes, tool schemas, BiDi action building (pure)
  src/game-tools.ts            game tool handler: target tab, element offset, send actions
  src/proxy.ts                 JSON-RPC routing between Claude and the child
  src/index.ts                 entry point and lifecycle
  test/*.test.ts               bun test unit tests, one per src module
  scripts/smoke.ts             end-to-end check against real Windows Firefox
```

Shared types live in the module that produces them. `ToolResult` is defined in `src/proxy.ts` and imported by `src/game-tools.ts`.

---

### Task 1: Scaffold and path translation

**Files:**
- Create: `firefox-bridge/package.json`, `firefox-bridge/tsconfig.json`, `firefox-bridge/src/paths.ts`, `firefox-bridge/test/paths.test.ts`
- Modify: `.gitignore` (add `firefox-bridge/node_modules/`)

**Interfaces:**
- Produces:
  - `PATH_KEYS: readonly ["saveTo", "filePath", "path", "firefoxPath", "profilePath"]`
  - `isWindowsPath(p: string): boolean` (drive form `X:\` or `X:/`, or UNC `\\`)
  - `toWindowsPath(p: string, cwd: string, distro: string): string`
  - `toWslPath(p: string, distro: string): string | null`
  - `translateArgs(args: Record<string, unknown>, cwd: string, distro: string): Record<string, unknown>`
  - `rewriteWindowsPaths(text: string, distro: string): string`

- [ ] **Step 1: Scaffold the package.** `package.json`: `{"name":"firefox-bridge","private":true,"type":"module","scripts":{"test":"bun test","smoke":"bun scripts/smoke.ts"}}`, then run `bun add -d @types/bun`. `tsconfig.json`: `{"compilerOptions":{"target":"ESNext","module":"ESNext","moduleResolution":"bundler","types":["bun"],"strict":true,"noEmit":true,"allowImportingTsExtensions":true}}`. Add `firefox-bridge/node_modules/` to the root `.gitignore`.

- [ ] **Step 2: Write the failing tests** in `test/paths.test.ts`, with distro `"Ubuntu"` and cwd `"/home/dev/proj"`:

```ts
expect(toWindowsPath("/home/dev/x.png", cwd, d)).toBe("\\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png");
expect(toWindowsPath("/mnt/c/Users/ruben/x.png", cwd, d)).toBe("C:\\Users\\ruben\\x.png");
expect(toWindowsPath("/mnt/d", cwd, d)).toBe("D:\\");
expect(toWindowsPath("shots/a.png", cwd, d)).toBe("\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj\\shots\\a.png");
expect(toWindowsPath("C:\\Program Files\\x.exe", cwd, d)).toBe("C:\\Program Files\\x.exe");
expect(toWslPath("C:\\Users\\ruben\\.firefox-mcp\\output\\s.png", d)).toBe("/mnt/c/Users/ruben/.firefox-mcp/output/s.png");
expect(toWslPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png", d)).toBe("/home/dev/x.png");
expect(toWslPath("\\\\wsl$\\ubuntu\\home\\dev\\x.png", d)).toBe("/home/dev/x.png");
expect(toWslPath("\\\\wsl.localhost\\Debian\\x", d)).toBeNull();
expect(toWslPath("\\\\server\\share\\x", d)).toBeNull();
expect(translateArgs({ saveTo: true, uid: "a" }, cwd, d)).toEqual({ saveTo: true, uid: "a" });
expect(translateArgs({ saveTo: "out.png", url: "/home/x" }, cwd, d)).toEqual({ saveTo: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj\\out.png", url: "/home/x" });
expect(rewriteWindowsPaths("Screenshot saved to: C:\\Users\\ruben\\.firefox-mcp\\output\\s.png (5.0KB)", d)).toBe("Screenshot saved to: /mnt/c/Users/ruben/.firefox-mcp/output/s.png (5.0KB)");
expect(rewriteWindowsPaths("Result saved to: C:\\Users\\Jane Doe\\out\\r.json (1.2KB)", d)).toBe("Result saved to: /mnt/c/Users/Jane Doe/out/r.json (1.2KB)");
expect(rewriteWindowsPaths("Saved: \\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png\nnext", d)).toBe("Saved: /home/dev/x.png\nnext");
expect(rewriteWindowsPaths("see \\\\server\\share\\x and no drive", d)).toBe("see \\\\server\\share\\x and no drive");
```

- [ ] **Step 3: Run and verify failure.** Run: `bun test test/paths.test.ts`. Expected: FAIL, module `../src/paths.ts` not found.

- [ ] **Step 4: Implement `src/paths.ts`.** Pure string functions, no `wslpath` subprocess. Relative paths resolve with `path.posix.resolve(cwd, p)`. `/mnt/<letter>/...` maps to the uppercase drive. Everything else maps to `\\wsl.localhost\<distro>\...`. Distro matching in `toWslPath` ignores case. `translateArgs` touches only top-level `PATH_KEYS` holding a non-empty string. `rewriteWindowsPaths` matches drive paths and `\\wsl.localhost\` or `\\wsl$\` paths. A match may contain spaces and ends before ` (`, a line break, a quote, or the end of the text. Matches `toWslPath` cannot convert stay unchanged.

- [ ] **Step 5: Run tests.** Run: `bun test test/paths.test.ts`. Expected: PASS.

- [ ] **Step 6: Commit.** `git add .gitignore firefox-bridge && git commit -m "Add firefox-bridge scaffold and path translation"`

---

### Task 2: JSON-RPC line framing

**Files:**
- Create: `firefox-bridge/src/framing.ts`, `firefox-bridge/test/framing.test.ts`

**Interfaces:**
- Produces:
  - `type JsonRpcId = string | number`
  - `interface JsonRpcMessage { jsonrpc: "2.0"; id?: JsonRpcId; method?: string; params?: any; result?: any; error?: { code: number; message: string; data?: unknown } }`
  - `class LineSplitter { push(chunk: string): string[] }` returns the completed lines, strips a trailing `\r`, and keeps the partial remainder.
  - `parseMessage(line: string): JsonRpcMessage | null` returns null for blank or non-JSON lines and for JSON that is not an object.
  - `serialize(msg: JsonRpcMessage): string` gives one line ending in `\n`.

- [ ] **Step 1: Write the failing tests:**

```ts
const s = new LineSplitter();
expect(s.push("a\nb")).toEqual(["a"]);
expect(s.push("c\r\n")).toEqual(["bc"]);
expect(s.push("")).toEqual([]);
expect(parseMessage("[dotenv@17.2.1] injecting env (0) from .env")).toBeNull();
expect(parseMessage("")).toBeNull();
expect(parseMessage("42")).toBeNull();
expect(parseMessage('{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
expect(serialize({ jsonrpc: "2.0", id: 1, result: {} })).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
```

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/framing.test.ts`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `src/framing.ts`.**
- [ ] **Step 4: Run tests.** Run: `bun test test/framing.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add JSON-RPC line framing"`

---

### Task 3: Windows discovery and child configuration

**Files:**
- Create: `firefox-bridge/src/windows.ts`, `firefox-bridge/src/config.ts`, `firefox-bridge/test/windows.test.ts`, `firefox-bridge/test/config.test.ts`

**Interfaces:**
- Consumes: `toWslPath` (Task 1).
- Produces, in `src/windows.ts`:
  - `interface WinProbe { exists(wslPath: string): boolean; cmd(script: string): string; where(exe: string): string | null }`. `cmd` runs `cmd.exe /d /c <script>` with cwd `/mnt/c` and returns trimmed stdout without `\r`. `where` runs `where.exe <exe>` and returns the first line, or null on non-zero exit.
  - `realProbe(): WinProbe`
  - `interface WinDirs { localAppData: string; userProfile: string }` (Windows paths)
  - `getWindowsDirs(probe: WinProbe): WinDirs` makes one `cmd` call: `echo %LOCALAPPDATA%^|%USERPROFILE%`.
  - `interface Runtime { kind: "bun" | "node"; exeWin: string; exeWsl: string }`
  - `findRuntime(probe: WinProbe, dirs: WinDirs, env: Record<string, string | undefined>): Runtime`
  - `findFirefox(probe: WinProbe, env: Record<string, string | undefined>): string` (Windows path)
- Produces, in `src/config.ts`:
  - `PACKAGE = "@mozilla/firefox-mcp"`, `PINNED_VERSION = "0.11.2"`
  - `interface BridgePaths { root: string; install: string; profile: string; lock: string }` (Windows paths)
  - `bridgePaths(localAppData: string, version: string): BridgePaths`
  - `buildChildArgs(o: { firefoxPath: string; profilePath: string; env: Record<string, string | undefined>; extraArgs: string[] }): string[]`
  - `buildChildEnv(base: Record<string, string | undefined>): Record<string, string>`
  - `bidiEnabled(env: Record<string, string | undefined>): boolean`

- [ ] **Step 1: Write the failing tests** with a fake `WinProbe` backed by a set of existing WSL paths and a map of `where` answers:

```ts
// runtime order: env override, bun in user profile, bun on PATH, node default, node on PATH
const dirs = { localAppData: "C:\\Users\\ruben\\AppData\\Local", userProfile: "C:\\Users\\ruben" };
expect(findRuntime(probe({ exists: ["/mnt/c/Users/ruben/.bun/bin/bun.exe", "/mnt/c/Program Files/nodejs/node.exe"] }), dirs, {}))
  .toEqual({ kind: "bun", exeWin: "C:\\Users\\ruben\\.bun\\bin\\bun.exe", exeWsl: "/mnt/c/Users/ruben/.bun/bin/bun.exe" });
expect(findRuntime(probe({ exists: ["/mnt/c/Users/ruben/.bun/bin/bun.exe", "/mnt/c/Program Files/nodejs/node.exe"] }), dirs, { FIREFOX_BRIDGE_RUNTIME: "node" }).kind).toBe("node");
expect(findRuntime(probe({ exists: ["/mnt/c/Program Files/nodejs/node.exe"] }), dirs, {}).exeWin).toBe("C:\\Program Files\\nodejs\\node.exe");
expect(findRuntime(probe({ where: { "bun.exe": "D:\\tools\\bun.exe" } }), dirs, {}).exeWsl).toBe("/mnt/d/tools/bun.exe");
expect(() => findRuntime(probe({}), dirs, {})).toThrow(/irm bun\.sh\/install\.ps1 \| iex/);
expect(() => findRuntime(probe({}), dirs, { FIREFOX_BRIDGE_RUNTIME: "bun" })).toThrow(/bun/);
// firefox order: env override, Developer Edition, Mozilla Firefox, Nightly
expect(findFirefox(probe({ exists: ["/mnt/c/Program Files/Firefox Developer Edition/firefox.exe", "/mnt/c/Program Files/Mozilla Firefox/firefox.exe"] }), {}))
  .toBe("C:\\Program Files\\Firefox Developer Edition\\firefox.exe");
expect(findFirefox(probe({}), { FIREFOX_BRIDGE_FIREFOX_PATH: "E:\\ff\\firefox.exe" })).toBe("E:\\ff\\firefox.exe");
expect(() => findFirefox(probe({}), {})).toThrow(/FIREFOX_BRIDGE_FIREFOX_PATH/);
expect(getWindowsDirs(probe({ cmd: "C:\\Users\\ruben\\AppData\\Local|C:\\Users\\ruben" }))).toEqual(dirs);
```

```ts
const p = bridgePaths("C:\\Users\\ruben\\AppData\\Local", "0.11.2");
expect(p).toEqual({ root: "C:\\Users\\ruben\\AppData\\Local\\firefox-bridge", install: "C:\\Users\\ruben\\AppData\\Local\\firefox-bridge\\mcp\\0.11.2", profile: "C:\\Users\\ruben\\AppData\\Local\\firefox-bridge\\profile", lock: "C:\\Users\\ruben\\AppData\\Local\\firefox-bridge\\bridge.lock" });
expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: {}, extraArgs: ["--viewport", "1280x720"] }))
  .toEqual(["--firefox-path", "F", "--profile-path", "P", "--tool-preset", "all", "--unrestricted-save-paths", "--viewport", "1280x720"]);
expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: { FIREFOX_BRIDGE_TOOLS: "pages, input bidi" }, extraArgs: [] }))
  .toEqual(["--firefox-path", "F", "--profile-path", "P", "--tools", "pages", "input", "bidi", "--unrestricted-save-paths"]);
expect(buildChildEnv({ WSLENV: "FOO/p" }).WSLENV).toBe("FOO/p:NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
expect(buildChildEnv({}).WSLENV).toBe("NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
expect(buildChildEnv({ WSLENV: "NODE_ENV" }).WSLENV).toBe("NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
expect(buildChildEnv({}).NODE_ENV).toBe("production");
expect(buildChildEnv({}).MOZ_REMOTE_ALLOW_SYSTEM_ACCESS).toBe("1");
expect(bidiEnabled({})).toBe(true);
expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "developer" })).toBe(false);
expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "mozilla" })).toBe(true);
expect(bidiEnabled({ FIREFOX_BRIDGE_TOOLS: "pages bidi" })).toBe(true);
```

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/windows.test.ts test/config.test.ts`. Expected: FAIL, modules not found.
- [ ] **Step 3: Implement `src/windows.ts` and `src/config.ts`.** `realProbe` uses `Bun.spawnSync` with `cwd: "/mnt/c"`. The no-runtime error message includes `powershell -c "irm bun.sh/install.ps1 | iex"` and says Node from nodejs.org also works. `FIREFOX_BRIDGE_TOOLS` splits on commas and whitespace. `buildChildEnv` drops undefined values.
- [ ] **Step 4: Run tests.** Run: `bun test test/windows.test.ts test/config.test.ts`. Expected: PASS.
- [ ] **Step 5: Smoke-check the real probe.** Run: `bun -e 'import {realProbe,getWindowsDirs,findRuntime,findFirefox} from "./src/windows.ts"; const p=realProbe(); const d=getWindowsDirs(p); console.log(d, findRuntime(p,d,process.env), findFirefox(p,process.env))'`. Expected on the dev machine: `localAppData` is `C:\Users\ruben\AppData\Local`, runtime is `node` at `C:\Program Files\nodejs\node.exe` (or `bun` once Bun is installed on Windows), and Firefox is the Developer Edition path.
- [ ] **Step 6: Commit.** `git commit -m "Add Windows discovery and child configuration"`

---

### Task 4: Install, patch and host bootstrap

**Files:**
- Create: `firefox-bridge/src/install.ts`, `firefox-bridge/host/host.mjs`, `firefox-bridge/test/install.test.ts`, `firefox-bridge/test/host.test.ts`

**Interfaces:**
- Consumes: `Runtime` (Task 3), `PACKAGE`, `PINNED_VERSION` (Task 3), `toWslPath` (Task 1).
- Produces:
  - `PATCH_FROM`, `PATCH_TO` (the exact strings in Global Constraints)
  - `patchEntry(source: string, version: string): string`
  - `interface InstallDeps { exists(p: string): boolean; readText(p: string): string; writeText(p: string, s: string): void; mkdirp(p: string): void; copy(from: string, to: string): void; run(exe: string, args: string[], cwd: string): Promise<number> }` (all paths WSL form)
  - `realInstallDeps(): InstallDeps` (`run` pipes the child's stdout and stderr to the wrapper's stderr)
  - `installCommand(runtime: Runtime): { exe: string; args: string[] }`
  - `ensureInstalled(runtime: Runtime, installWin: string, hostSrcWsl: string, deps: InstallDeps): Promise<string>` returns the Windows path of the installed `host.mjs`.
  - `host/host.mjs` writes `FIREFOX_BRIDGE_PID=<pid>\n` to stderr, then imports `./node_modules/@mozilla/firefox-mcp/dist/index.js` relative to itself.

- [ ] **Step 1: Write the failing tests:**

```ts
const src = `x\n${PATCH_FROM}.catch(e=>{})\n`;
expect(patchEntry(src, "0.11.2")).toBe(`x\n${PATCH_TO}.catch(e=>{})\n`);
expect(() => patchEntry("nothing", "0.11.2")).toThrow(/0\.11\.2.*patch needs updating/);
expect(() => patchEntry(PATCH_FROM + PATCH_FROM, "0.11.2")).toThrow(/patch needs updating/);
expect(installCommand({ kind: "bun", exeWin: "C:\\b\\bun.exe", exeWsl: "/mnt/c/b/bun.exe" }))
  .toEqual({ exe: "/mnt/c/b/bun.exe", args: ["add", "--exact", "@mozilla/firefox-mcp@0.11.2"] });
expect(installCommand({ kind: "node", exeWin: "C:\\Program Files\\nodejs\\node.exe", exeWsl: "/mnt/c/Program Files/nodejs/node.exe" }))
  .toEqual({ exe: "/mnt/c/Program Files/nodejs/node.exe", args: ["C:\\Program Files\\nodejs\\node_modules\\npm\\bin\\npm-cli.js", "install", "--save-exact", "--no-fund", "--no-audit", "@mozilla/firefox-mcp@0.11.2"] });
```

Plus `ensureInstalled` tests against an in-memory `InstallDeps` (a map of files, with `run` recording its calls and writing a dist file containing `PATCH_FROM`):
- `ensureInstalled installs, patches, copies host and marks done`: `run` called once with cwd `/mnt/c/L/firefox-bridge/mcp/0.11.2`. `package.json` written as `{"name":"firefox-bridge-host","private":true,"type":"module"}`. The dist file then contains `PATCH_TO`. `.patched` contains `0.11.2`. The return value is `C:\L\firefox-bridge\mcp\0.11.2\host.mjs`.
- `ensureInstalled skips install when .patched exists but still refreshes host.mjs`: `run` not called, copy called.
- `ensureInstalled reinstalls after an interrupted install` (Review Focus 2): the folder and `package.json` exist with no `.patched`, so `run` is called and the patch applied.
- `ensureInstalled fails when the installer exits non-zero`: rejects with a message containing the exit code, and `.patched` is not written.

`test/host.test.ts`: in a temp dir, copy `host/host.mjs` and write a fake `node_modules/@mozilla/firefox-mcp/dist/index.js` that prints `ok ` plus `process.argv.slice(2).join(",")` to stdout. Run `bun <tmp>/host.mjs a b`. Expect the first stderr line to match `/^FIREFOX_BRIDGE_PID=\d+$/` and stdout to be `ok a,b`.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/install.test.ts test/host.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/install.ts` and `host/host.mjs`.** Order inside `ensureInstalled`: mkdirp, write `package.json`, run the installer, read and patch the dist entry, write it back, copy host.mjs, write `.patched` last. Errors bubble up as `Error` with a clear message. Keep host.mjs plain ESM using `node:url` only, so both bun.exe and node.exe run it.
- [ ] **Step 4: Run tests.** Run: `bun test test/install.test.ts test/host.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add pinned install, entry patch and Windows bootstrap"`

---

### Task 5: Single-session lock

**Files:**
- Create: `firefox-bridge/src/lock.ts`, `firefox-bridge/test/lock.test.ts`

**Interfaces:**
- Produces:
  - `interface LockInfo { wslPid: number; winPid: number | null; startedAt: string }`
  - `interface LockDeps { isWslPidAlive(pid: number): boolean; killWinTree(pid: number): Promise<void> }`
  - `class BridgeLock { constructor(lockPathWsl: string, deps: LockDeps); tryAcquire(self: LockInfo): Promise<{ ok: true } | { ok: false; holder: LockInfo }>; release(): void; get held(): boolean }`
  - `isWslPidAlive(pid: number): boolean` (real check via `process.kill(pid, 0)`)

- [ ] **Step 1: Write the failing tests** in a temp dir:
- `acquires a free lock and writes LockInfo as JSON`.
- `re-acquiring by the same wslPid succeeds` (re-entrant).
- `refuses when a live holder exists`: returns `{ ok: false, holder }` with the holder's info, and leaves the file untouched.
- `reclaims a stale lock and kills the orphan tree` (Review Focus 4): the holder's wslPid is dead and its winPid is 4242, so `killWinTree` is called with 4242, acquire succeeds, and the file now holds the new info.
- `reclaims a corrupt lock file`.
- `release removes only our own lock`: releasing after another pid's lock was written does not delete it.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/lock.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/lock.ts`.** Create the file atomically with `openSync(path, "wx")`. On `EEXIST`, read the holder. If it is stale or corrupt, kill the orphan when `winPid` is set, unlink, and retry once. Create parent folders as needed.
- [ ] **Step 4: Run tests.** Run: `bun test test/lock.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add single-session lock with stale reclaim"`

---

### Task 6: Windows host process

**Files:**
- Create: `firefox-bridge/src/host-process.ts`, `firefox-bridge/test/host-process.test.ts`

**Interfaces:**
- Consumes: `Runtime` (Task 3), `LineSplitter` (Task 2).
- Produces:
  - `parsePidLine(line: string): number | null`
  - `interface HostProcess { send(line: string): void; onLine(cb: (line: string) => void): void; winPid: Promise<number>; exited: Promise<number>; closeStdin(): void }`
  - `spawnHost(o: { runtime: Runtime; hostWin: string; args: string[]; env: Record<string, string>; cwdWsl: string }): HostProcess` runs `[runtime.exeWsl, hostWin, ...args]`. Stdout lines go to `onLine` listeners. Stderr lines are checked with `parsePidLine`: the first match resolves `winPid` and is not echoed. Every other stderr line is copied to the wrapper's stderr. If the process exits before a PID line, `winPid` rejects with `Error("Windows host exited before reporting its PID (exit <code>)")`.
  - `killWinTree(pid: number): Promise<void>` runs `taskkill.exe /T /F /PID <pid>` and ignores the "not found" exit code 128.

- [ ] **Step 1: Write the failing tests:**

```ts
expect(parsePidLine("FIREFOX_BRIDGE_PID=1234")).toBe(1234);
expect(parsePidLine("FIREFOX_BRIDGE_PID=abc")).toBeNull();
expect(parsePidLine("other")).toBeNull();
```

Plus two spawn tests. Each uses a Linux stand-in runtime `{ kind: "bun", exeWsl: process.execPath, exeWin: process.execPath }` and a temp `.mjs` as `hostWin`:
- `resolves winPid and relays stdout lines`: the script prints `FIREFOX_BRIDGE_PID=77` to stderr, then echoes each stdin line to stdout. Expect `await winPid` to be 77, and `send('{"a":1}')` to produce an `onLine` call with `{"a":1}`.
- `rejects winPid when the host exits first` (Review Focus 3): the script exits 3 immediately. Expect a rejection matching `/exited before reporting its PID \(exit 3\)/`.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/host-process.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/host-process.ts`** with `Bun.spawn` (`stdin: "pipe"`, `stdout: "pipe"`, `stderr: "pipe"`).
- [ ] **Step 4: Run tests.** Run: `bun test test/host-process.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add Windows host process management"`

---

### Task 7: Game input model (pure)

**Files:**
- Create: `firefox-bridge/src/game-input.ts`, `firefox-bridge/test/game-input.test.ts`

**Interfaces:**
- Produces:
  - `KEY_CODES: Record<string, string>`, keyed in lowercase. Values: cancel `\uE001`, help `\uE002`, backspace `\uE003`, tab `\uE004`, clear `\uE005`, return and enter `\uE006`, numpadenter `\uE007`, shift `\uE008`, control and ctrl `\uE009`, alt `\uE00A`, pause `\uE00B`, escape and esc `\uE00C`, space `\uE00D`, pageup `\uE00E`, pagedown `\uE00F`, end `\uE010`, home `\uE011`, arrowleft and left `\uE012`, arrowup and up `\uE013`, arrowright and right `\uE014`, arrowdown and down `\uE015`, insert `\uE016`, delete `\uE017`, semicolon `\uE018`, equals `\uE019`, numpad0 to numpad9 `\uE01A` to `\uE023`, multiply `\uE024`, add `\uE025`, separator `\uE026`, subtract `\uE027`, decimal `\uE028`, divide `\uE029`, f1 to f12 `\uE031` to `\uE03C`, meta `\uE03D`. This matches Mozilla's `press_key` names plus modifiers.
  - `resolveKey(name: string): string` passes a single character through unchanged, otherwise looks it up ignoring case, and throws `Unknown key "<name>"`.
  - `type Button = "left" | "middle" | "right"` (BiDi buttons 0, 1, 2)
  - `type Step = { type: "move"; x: number; y: number; duration?: number } | { type: "moveBy"; dx: number; dy: number; duration?: number } | { type: "down"; button?: Button } | { type: "up"; button?: Button } | { type: "click"; x?: number; y?: number; button?: Button; count?: number } | { type: "wheel"; x: number; y: number; dx: number; dy: number } | { type: "keyDown"; key: string } | { type: "keyUp"; key: string } | { type: "pause"; ms: number }`
  - `GAME_TOOLS: { name: string; description: string; inputSchema: object }[]` for `mouse_move` {x, y, selector?, duration?}, `mouse_move_relative` {dx, dy, duration?}, `mouse_down` {button?}, `mouse_up` {button?}, `mouse_click` {x?, y?, selector?, button?, count?}, `mouse_wheel` {x, y, dx, dy, selector?}, `key_down` {key}, `key_up` {key}, `key_hold` {key, ms}, `input_sequence` {steps: Step[], selector?}, `release_inputs` {}. Descriptions say coordinates are CSS pixels, relative to the viewport, or to the top-left of `selector` when given, and that held keys and buttons persist across calls until released.
  - `GAME_TOOL_NAMES: Set<string>`
  - `toolToSteps(name: string, args: Record<string, any>): { steps: Step[]; selector?: string }` (not for `release_inputs`)
  - `applyOffset(steps: Step[], ox: number, oy: number): Step[]` shifts `move`, `click` (when x is set) and `wheel` positions.
  - `buildActions(steps: Step[]): object[]` produces BiDi `input.performActions` sources.

`buildActions` algorithm (the tests pin it): there are three sources, `{ type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" } }`, `{ type: "key", id: "fb-keys" }` and `{ type: "wheel", id: "fb-wheel" }`. Each step adds one tick, or several for `click`. In each tick exactly one source gets the real action and every other source gets `{ type: "pause", duration: 0 }`, so steps run in order. A `pause` step puts `{ type: "pause", duration: ms }` in the key source and pauses of 0 elsewhere. Coordinates are rounded with `Math.round`. `move` becomes `pointerMove` with x, y (viewport origin is the default). `moveBy` becomes `pointerMove` with `origin: "pointer"`. `click` becomes an optional `pointerMove` followed by `count` (default 1) pairs of `pointerDown` and `pointerUp`. `wheel` becomes `{ type: "scroll", x, y, deltaX, deltaY }`. Optional `duration` is copied onto moves. Sources whose actions are all pauses are dropped, except that the key source is kept when every source would be dropped.

- [ ] **Step 1: Write the failing tests:**

```ts
expect(resolveKey("Enter")).toBe("\uE006");
expect(resolveKey("NumpadEnter")).toBe("\uE007");
expect(resolveKey("Shift")).toBe("\uE008");
expect(resolveKey("w")).toBe("w");
expect(() => resolveKey("bogus")).toThrow('Unknown key "bogus"');
expect(buildActions([{ type: "keyDown", key: "w" }])).toEqual([{ type: "key", id: "fb-keys", actions: [{ type: "keyDown", value: "w" }] }]);
expect(buildActions([{ type: "click", x: 50.4, y: 60 }])).toEqual([{ type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
  actions: [{ type: "pointerMove", x: 50, y: 60 }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }] }]);
expect(buildActions([{ type: "keyDown", key: "w" }, { type: "moveBy", dx: 10, dy: 5 }, { type: "keyUp", key: "w" }])).toEqual([
  { type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" }, actions: [{ type: "pause", duration: 0 }, { type: "pointerMove", x: 10, y: 5, origin: "pointer" }, { type: "pause", duration: 0 }] },
  { type: "key", id: "fb-keys", actions: [{ type: "keyDown", value: "w" }, { type: "pause", duration: 0 }, { type: "keyUp", value: "w" }] }]);
expect(toolToSteps("key_hold", { key: "Shift", ms: 500 }).steps).toEqual([{ type: "keyDown", key: "\uE008" }, { type: "pause", ms: 500 }, { type: "keyUp", key: "\uE008" }]);
expect(toolToSteps("mouse_click", { x: 5, y: 6, selector: "#c", button: "right" })).toEqual({ steps: [{ type: "click", x: 5, y: 6, button: "right", count: 1 }], selector: "#c" });
expect(applyOffset([{ type: "move", x: 1, y: 2 }, { type: "moveBy", dx: 1, dy: 1 }], 100, 200)).toEqual([{ type: "move", x: 101, y: 202 }, { type: "moveBy", dx: 1, dy: 1 }]);
expect(() => toolToSteps("key_down", { key: "nope" })).toThrow('Unknown key "nope"');
```

Also `GAME_TOOLS has the 11 tool names` and `every GAME_TOOLS schema is type object`.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/game-input.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/game-input.ts`.** `toolToSteps` resolves key names through `resolveKey`, so steps carry WebDriver key values.
- [ ] **Step 4: Run tests.** Run: `bun test test/game-input.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add game input model and BiDi action building"`

---

### Task 8: Proxy routing

**Files:**
- Create: `firefox-bridge/src/proxy.ts`, `firefox-bridge/test/proxy.test.ts`

**Interfaces:**
- Consumes: `JsonRpcMessage` (Task 2), `PATH_KEYS`, `translateArgs`, `rewriteWindowsPaths` (Task 1), `GAME_TOOLS`, `GAME_TOOL_NAMES` (Task 7).
- Produces:
  - `interface ToolResult { content: { type: string; text?: string; [k: string]: unknown }[]; isError?: boolean }`
  - `type CallChild = (name: string, args: Record<string, unknown>) => Promise<ToolResult>`
  - `OUTPUT_PATH_TOOLS = new Set(["list_downloads", "set_download_behavior", "screencast_stop", "get_firefox_info"])`
  - `interface ProxyDeps { sendToClient(m: JsonRpcMessage): void; sendToChild(m: JsonRpcMessage): void; cwd: string; distro: string; gameToolsEnabled: boolean; acquireLock(): Promise<string | null>; releaseLock(): void; handleGameTool(name: string, args: Record<string, unknown>, call: CallChild): Promise<ToolResult> }` (`acquireLock` resolves null on success, else the error text)
  - `class Proxy { constructor(d: ProxyDeps); fromClient(m: JsonRpcMessage): Promise<void>; fromChild(m: JsonRpcMessage): void; callChild: CallChild }`

Behavior the tests pin:
- Anything that is not `tools/call` passes through unchanged in both directions. Request ids from Claude are remembered only to recognize `tools/list` and `tools/call` responses.
- `tools/list` response: every input property named in `PATH_KEYS` gets ` WSL paths are accepted.` appended to its description. `GAME_TOOLS` is appended when `gameToolsEnabled` is set.
- `tools/call`: first `await acquireLock()`. On error text, reply `{ id, result: { content: [{ type: "text", text: "Error: " + text }], isError: true } }` and forward nothing. Game tool names, when enabled, go to `handleGameTool(name, args, this.callChild)` and the result is sent back with the original id. Every other call is forwarded with `translateArgs`. Its result text is passed through `rewriteWindowsPaths` only when the original arguments had any `PATH_KEYS` key or the tool is in `OUTPUT_PATH_TOOLS`.
- A successful `close_firefox_session` result (no `isError`) calls `releaseLock()`.
- `callChild` sends `tools/call` with ids `"firefox-bridge-internal-<n>"`. Responses with those ids resolve the promise and are never forwarded. A JSON-RPC `error` resolves to `{ content: [{ type: "text", text: "Error: " + message }], isError: true }`.

- [ ] **Step 1: Write the failing tests** with recording fakes, distro `"Ubuntu"` and cwd `"/home/dev/proj"`:
- `passes initialize through both ways unchanged`.
- `annotates path params and appends game tools on tools/list`: the child lists `screenshot_page` with `saveTo.description: "Where"`. Expect `"Where WSL paths are accepted."`, plus `mouse_click` present. With `gameToolsEnabled: false`, `mouse_click` is absent.
- `translates saveTo in and saved path out`: calling `screenshot_page {saveTo: "/home/dev/x.png"}` reaches the child with `\\wsl.localhost\Ubuntu\home\dev\x.png`. The child replies `Screenshot saved to: \\wsl.localhost\Ubuntu\home\dev\x.png (5.0KB)` and Claude gets `Screenshot saved to: /home/dev/x.png (5.0KB)`.
- `leaves page data untouched`: a `get_page_text {}` result containing `C:\Users\x` reaches Claude unchanged.
- `returns lock error without forwarding`: `acquireLock` resolves `"in use by WSL pid 9"`. Claude gets `isError` with `Error: in use by WSL pid 9`, and the child receives nothing.
- `releases the lock after close_firefox_session succeeds`, and does not release it when the result `isError`.
- `routes game tools and hides internal traffic`: `handleGameTool` calls `call("list_pages", {})`. The child answers the internal id, Claude sees only the final game-tool response with its original id, and internal ids never reach Claude.
- `turns a child JSON-RPC error on an internal call into isError`.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/proxy.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/proxy.ts`.** Exceptions thrown by `handleGameTool` also become `isError` results.
- [ ] **Step 4: Run tests.** Run: `bun test test/proxy.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add MCP proxy routing with path translation and lock gating"`

---

### Task 9: Game tool handler

**Files:**
- Create: `firefox-bridge/src/game-tools.ts`, `firefox-bridge/test/game-tools.test.ts`

**Interfaces:**
- Consumes: `CallChild`, `ToolResult` (Task 8), `toolToSteps`, `applyOffset`, `buildActions` (Task 7).
- Produces:
  - `extractJson(text: string): any` parses the text from the first `{` to the last `}` (Mozilla wraps results in a ```` ```json ```` fence).
  - `selectedContext(call: CallChild): Promise<string>` reads `selected: (\d+)` from `list_pages` text and returns `contexts[i].context` from `send_bidi_command {method: "browsingContext.getTree", params: {maxDepth: 0}}`. Throws `No page is selected. Use select_page first.` when there is no numeric index.
  - `elementOrigin(call: CallChild, context: string, selector: string): Promise<{ x: number; y: number }>` uses `send_bidi_command` `script.evaluate` with `{ expression, target: { context }, awaitPromise: false }`. The expression returns `null` or `[rect.left, rect.top]` for `document.querySelector(selector)`, with the selector inserted via `JSON.stringify`. A `null` result throws `No element matches "<selector>"`.
  - `handleGameTool(name: string, args: Record<string, unknown>, call: CallChild): Promise<ToolResult>`. `release_inputs` sends `input.releaseActions {context}`. Every other tool builds steps, applies the element offset if a selector is given, and sends `input.performActions {context, actions}`. Success text is `Done: <name>`. Any thrown error, or a child result with `isError`, becomes `{ content: [{ type: "text", text: "Error: <message>" }], isError: true }`, with a child error's text passed through as is.

- [ ] **Step 1: Write the failing tests** with a fake `call` that returns canned results: `list_pages` gives `"2 pages (selected: 1)\n [0] ...\n>[1] ..."`; `browsingContext.getTree` gives a fenced JSON with contexts `ctx-a` and `ctx-b`; and `script.evaluate` gives `{"result":{"type":"array","value":[{"type":"number","value":8},{"type":"number","value":16}]}}`.
- `targets the selected tab`: `mouse_click {x: 2, y: 4}` ends with `send_bidi_command` `input.performActions` whose `params.context` is `ctx-b` and whose pointer move is at 2,4.
- `offsets by the selector origin`: `mouse_click {x: 2, y: 4, selector: "#c"}` moves to 10,20.
- `release_inputs sends input.releaseActions`.
- `missing element is an isError result` (Review Focus 5): `script.evaluate` returns `{"result":{"type":"null"}}`. Expect `isError` with `No element matches "#c"`.
- `child error is passed through as isError` (Review Focus 5): `input.performActions` returns `{ isError: true, content: [{ type: "text", text: "Error: move target out of bounds" }] }`. Expect the same text with `isError`.
- `privileged selection is a clear error`: `list_pages` says `(selected: privileged context)`.

- [ ] **Step 2: Run and verify failure.** Run: `bun test test/game-tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement `src/game-tools.ts`.**
- [ ] **Step 4: Run tests.** Run: `bun test test/game-tools.test.ts`. Expected: PASS.
- [ ] **Step 5: Commit.** `git commit -m "Add game tool handler on send_bidi_command"`

---

### Task 10: Entry point, lifecycle and packaging

**Files:**
- Create: `firefox-bridge/src/index.ts`, `firefox-bridge/.claude-plugin/plugin.json`, `firefox-bridge/README.md`
- Modify: `.claude-plugin/marketplace.json` (add a plugin entry), `README.md` (add a table row)

**Interfaces:**
- Consumes: everything above.
- Produces: the runnable MCP server `bun firefox-bridge/src/index.ts [--install-only] [extra Mozilla args...]`.

`main()` sequence:
1. Require `WSL_DISTRO_NAME`, otherwise exit 1 with `firefox-bridge must run inside WSL`.
2. `realProbe()`, `getWindowsDirs`, `findRuntime`, `findFirefox`, and `bridgePaths(dirs.localAppData, PINNED_VERSION)`.
3. `ensureInstalled(runtime, paths.install, <plugin root>/host/host.mjs, realInstallDeps())`. With `--install-only`, print `[firefox-bridge] installed <version> at <path>` to stderr and exit 0.
4. If `bidiEnabled(env)` is false, warn on stderr that the game-input tools are hidden.
5. `spawnHost` with `buildChildArgs` (extra args are the wrapper's own argv after the script, minus `--install-only`), `buildChildEnv(process.env)`, and cwd set to the WSL form of `paths.install`.
6. Build a `BridgeLock` on the WSL form of `paths.lock`. `acquireLock` awaits `child.winPid`. On refusal it returns `firefox-bridge is in use by another Claude Code session (WSL pid <p>, started <t>). Close that session or call close_firefox_session there.` A `winPid` rejection returns its message.
7. Wire a `Proxy`: child lines go through `parseMessage` to `fromChild`, and non-JSON lines are logged to stderr as `dropped non-JSON child output: <line>`. Start reading the wrapper's stdin only after the child is spawned, so an early `initialize` waits rather than being lost. Wrapper stdin lines go through `parseMessage` to `fromClient`. Write to stdout only via `serialize`.
8. Shutdown on stdin end, SIGINT or SIGTERM: close the child's stdin, wait up to 3000 ms for `exited`, then `killWinTree(winPid)` if it is known, `lock.release()`, and exit 0. If the child exits on its own, log it, release the lock, and exit 1.
9. Startup failures (no WSL, no runtime, no Firefox, install or patch error) are logged to stderr with their message, then the process exits 1.

`plugin.json`, following `webgpu-lsp/.claude-plugin/plugin.json`: name `firefox-bridge`, version `0.1.0`, description `Drive Windows Firefox (with WebGPU) from WSL: full browser control plus game input.`, the same author, homepage `https://github.com/expki/agent-hendrix/firefox-bridge`, license `Unlicense`, keywords `firefox, webgpu, wsl, browser, mcp, gamedev`, and `"mcpServers": { "firefox-bridge": { "command": "bun", "args": ["${CLAUDE_PLUGIN_ROOT}/src/index.ts"] } }`.

README sections:
- Install.
- Prerequisites: WSL2 with mirrored networking; Bun in WSL; Bun on Windows (`powershell -c "irm bun.sh/install.ps1 | iex"`) or Node; Firefox 153+ on Windows.
- First run: run `bun ~/.claude/plugins/.../firefox-bridge/src/index.ts --install-only` once, or expect the first start to take a while.
- Tools: Mozilla's, plus the game-input list.
- Security: everything on, chrome-context JavaScript, unrestricted saves, a dedicated profile, and how to narrow it with the env vars.
- Configuration: the env vars.
- One session at a time.
- Remove the old `firefox-devtools` MCP to avoid duplicate tool names.
- Updating the pinned version: bump the constant, then re-check the patch string and path keys.

- [ ] **Step 1: Implement `src/index.ts`.**
- [ ] **Step 2: Run the full unit suite.** Run: `bun test`. Expected: all PASS.
- [ ] **Step 3: Run the real install.** Run: `bun src/index.ts --install-only`. Expected: exit 0, stderr `installed 0.11.2 at C:\Users\ruben\AppData\Local\firefox-bridge\mcp\0.11.2`. Running `grep -c 'import.meta.url, true)' /mnt/c/Users/ruben/AppData/Local/firefox-bridge/mcp/0.11.2/node_modules/@mozilla/firefox-mcp/dist/index.js` prints `1`.
- [ ] **Step 4: Check the handshake by hand.** Run: `printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"0"}}}' | timeout 60 bun src/index.ts | head -1`. Expected: one JSON line whose `result.serverInfo.name` is `@mozilla/firefox-mcp`, with nothing else on stdout.
- [ ] **Step 5: Write `plugin.json` and `README.md`, then update the marketplace files.**
- [ ] **Step 6: Commit.** `git commit -m "Add firefox-bridge entry point, plugin manifest and docs"`

---

### Task 11: End-to-end smoke test on Windows Firefox

**Files:**
- Create: `firefox-bridge/scripts/smoke.ts`

**Interfaces:**
- Consumes: the runnable server from Task 10.

The script serves a test page from WSL with `Bun.serve` on `http://localhost:<free port>/` (mirrored networking makes it reachable from Windows, and localhost is a secure context, which WebGPU needs). The page has a 300x200 `<canvas id="c">` at offset 40,30. It logs mousedown, mousemove (with `movementX/Y`), keydown and keyup into `window.log`, and the canvas requests pointer lock on click. The script then spawns `bun src/index.ts`, talks MCP over stdio, prints `PASS`/`FAIL`/`WARN` per check, and exits non-zero on any `FAIL`. Its checks:

1. `tools/list` includes `send_bidi_command`, `evaluate_privileged_script`, `mouse_click`, `key_down`, `restart_firefox`.
2. `navigate_page` to the served page, then `evaluate_script` of `async () => !!(await navigator.gpu?.requestAdapter())` returns `true`.
3. `screenshot_page {saveTo: "<scratch dir>/smoke.png"}` returns text containing that WSL path, and the file exists.
4. `mouse_click {x: 50, y: 60, selector: "#c"}` puts `["down", 90, 90, true]` in the log.
5. `key_down {key: "w"}`, then a separate `key_up {key: "w"}`, adds `kd w true` then `ku w`.
6. With pointer lock active (`document.pointerLockElement` is the canvas), `mouse_move_relative {dx: 10, dy: 5}` logs `movementX 10, movementY 5`. A mismatch is reported as `WARN` (a documented limitation per the spec), not `FAIL`.
7. A second `bun src/index.ts` started while the first holds Firefox answers `list_pages` with `isError` text containing `in use by another Claude Code session`.
8. After closing the first wrapper's stdin and waiting for exit, `powershell.exe -NoProfile -Command "(Get-CimInstance Win32_Process -Filter \"Name='firefox.exe'\" | Where-Object CommandLine -like '*firefox-bridge*').Count"` prints `0`, and the lock file is gone.

- [ ] **Step 1: Write `scripts/smoke.ts`.**
- [ ] **Step 2: Run it.** Run: `bun scripts/smoke.ts`. Expected: checks 1 to 5, 7 and 8 PASS. Check 6 is PASS or WARN.
- [ ] **Step 3: Fix what fails.** For each FAIL, find the root cause with superpowers:systematic-debugging, fix it in the owning module with a unit test that reproduces it, and rerun the smoke script until it passes. If check 6 gives WARN, add the limitation to the README's Tools section.
- [ ] **Step 4: Run under the other runtime if available.** If Bun is installed on Windows, rerun with `FIREFOX_BRIDGE_RUNTIME=node bun scripts/smoke.ts`. Otherwise note in the hand-off that only Node was exercised on Windows.
- [ ] **Step 5: Commit.** `git commit -m "Add Windows end-to-end smoke test"`

---

## Amendment (2026-12-12): emulated pointer lock

During Task 11 a test page's `requestPointerLock()` captured the user's real Windows cursor. The user ruled that this must never happen and chose to fake the lock (spec section "Emulated pointer lock"). Tasks 12 and 13 implement it. Global constraint added: **no code path may let a page take a real pointer lock in the bridge Firefox while the `bidi` module is enabled.**

### Task 12: Pointer-lock emulation script and relative-move planning

**Files:**
- Create: `firefox-bridge/src/pointer-lock.ts`, `firefox-bridge/test/pointer-lock.test.ts`
- Modify: `firefox-bridge/src/game-tools.ts`, `firefox-bridge/test/game-tools.test.ts`

**Interfaces:**
- Consumes: `Step`, `toolToSteps`, `buildActions` (Task 7). `CallChild`, `ToolResult` (Task 8). `selectedContext`, `extractJson` (Task 9).
- Produces:
  - `PRELOAD_MARKER = "__firefoxBridgePointerLock"`
  - `POINTER_LOCK_FUNCTION: string`: the source of one function declaration, `function () { ... }`, usable both as a BiDi `script.addPreloadScript` `functionDeclaration` and with `script.callFunction`. It is idempotent: it returns early when `window[PRELOAD_MARKER]` exists. It defines `window[PRELOAD_MARKER] = { el: null, suppress: { mousemove: 0, pointermove: 0 } }` and does the following:
    - Overrides `Element.prototype.requestPointerLock` to set `el`, queue a `pointerlockchange` Event on the element's ownerDocument with `setTimeout(0)`, and return `Promise.resolve()`.
    - Redefines the `Document.prototype.pointerLockElement` getter to return `el`.
    - Overrides `Document.prototype.exitPointerLock` to clear `el` and queue `pointerlockchange`.
    - Adds a capture `keydown` listener on window: Escape with `el` set calls exit.
    - Adds capture `mousemove` and `pointermove` listeners on window: when `suppress[type] > 0`, decrement it and call `stopImmediatePropagation()`.
  - `interface RelativePlan { recenters: number; steps: Step[] }`
  - `planLockedRelativeMove(dx: number, dy: number, viewport: { w: number; h: number }, duration?: number): RelativePlan`. The centre is `cx = Math.floor(w/2)`, `cy = Math.floor(h/2)`. The move is split into chunks whose |dx| is at most `cx - 1` and whose |dy| is at most `cy - 1` (the fewest equal-ish chunks, with integer parts that sum exactly to dx and dy). Each chunk becomes `{type:"move", x:cx, y:cy}` then `{type:"moveBy", dx:chunkX, dy:chunkY, duration?}`. `recenters` equals the number of chunks.
- Game-tools change in `handleGameTool`:
  - For `mouse_move_relative`, and for `input_sequence` containing `moveBy` steps, the handler first runs `script.evaluate` in the selected context: `(() => { const s = window.__firefoxBridgePointerLock; return [!!(s && s.el), innerWidth, innerHeight]; })()`.
  - When it is locked, each `moveBy` step is replaced by its `planLockedRelativeMove` steps.
  - Before `input.performActions`, it runs `script.evaluate` to add the total recenters to both suppress counters: `window.__firefoxBridgePointerLock.suppress.mousemove += N; ...pointermove += N`.
  - When it is not locked, behavior is unchanged.

- [ ] **Step 1: Write the failing tests.**
  - `planLockedRelativeMove(10, 5, {w: 800, h: 600})` returns `{ recenters: 1, steps: [{type:"move",x:400,y:300},{type:"moveBy",dx:10,dy:5}] }`.
  - `planLockedRelativeMove(1000, 0, {w: 800, h: 600})` gives 3 chunks whose dx sum to 1000, each with |dx| ≤ 399, and `recenters: 3`.
  - `planLockedRelativeMove(-10, 0, ...)` keeps its sign.
  - The duration is copied onto every `moveBy`.
  - `POINTER_LOCK_FUNCTION` parses as a function: `new Function("return " + POINTER_LOCK_FUNCTION)()` is a function.
  - Run under a DOM-less stub, it is idempotent. Test this with a minimal fake `window`, `Element`, `Document` and `setTimeout` built in the test.
  - With the fake DOM: `requestPointerLock` sets `pointerLockElement`, dispatches `pointerlockchange` and never calls the original. `exitPointerLock` clears it. Escape releases it. Suppressed `mousemove` and `pointermove` are stopped exactly N times.
  - `handleGameTool("mouse_move_relative", {dx:10, dy:5})` when the evaluate reports `[true, 800, 600]` sends a suppress evaluate adding 1, then `performActions` with a pointer source `[pointerMove 400,300, pointerMove 10,5 origin pointer]`.
  - When it reports `[false, 800, 600]`, there is no suppress call and the actions are unchanged.
- [ ] **Step 2: Run and verify failure.** Run: `bun test test/pointer-lock.test.ts test/game-tools.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run tests.** Same command, then `bun test` and `bunx tsc --noEmit -p .`. Expected: all pass.
- [ ] **Step 5: Commit.** `git commit -m "Add pointer-lock emulation script and locked relative moves"`

### Task 13: Install the emulation per Firefox session, wire it, verify on Windows

**Files:**
- Modify: `firefox-bridge/src/proxy.ts`, `firefox-bridge/test/proxy.test.ts`, `firefox-bridge/src/host-process.ts`, `firefox-bridge/test/host-process.test.ts`, `firefox-bridge/src/index.ts`, `firefox-bridge/scripts/smoke.ts`, `firefox-bridge/README.md`

**Interfaces:**
- Consumes: `POINTER_LOCK_FUNCTION` (Task 12), `Proxy` (Task 8), `HostProcess` (Task 6).
- Produces:
  - `ProxyDeps.prepareSession?: (call: CallChild) => Promise<void>`. It is optional, and absent means no preparation.
  - `Proxy.sessionReset(): void`
  - `HostProcess.onStderr(cb: (line: string) => void): void`, which receives every non-PID stderr line. They are still copied to the wrapper's stderr.
  - `preparePointerLock(call: CallChild): Promise<void>` in `src/pointer-lock.ts`. It calls `send_bidi_command` `script.addPreloadScript {functionDeclaration: POINTER_LOCK_FUNCTION}`, then gets `browsingContext.getTree {maxDepth: 0}`. For every context it calls `script.callFunction {functionDeclaration: POINTER_LOCK_FUNCTION, target: {context}, awaitPromise: false}`. Any child `isError` throws an Error with its text.

Behavior:
- **Proxy:**
  - After the lock is acquired and before routing any `tools/call`, it awaits `prepareSession(this.callChild)` once per session. Concurrent first calls share one in-flight promise.
  - On failure the call gets `isError` `Error: could not install pointer-lock emulation: <message>`, and the next call retries.
  - A successful `close_firefox_session` or `restart_firefox`, or `sessionReset()`, marks the session unprepared.
  - `prepareSession`'s own internal calls do not trigger preparation.
- **index.ts:**
  - When `bidiEnabled(env)`, pass `prepareSession: preparePointerLock`. Otherwise log a stderr warning that pointer lock is not emulated.
  - Child stderr lines containing `Firefox instance reset` call `proxy.sessionReset()`. That is Mozilla 0.11.2's log line when Firefox closes or disconnects. Add it to the README's version-bump checklist.
- **Smoke test:**
  - Remove any real pointer-lock attempt from the old flow.
  - New check 6: the test page's canvas calls `requestPointerLock()` on click. After `mouse_click` on the canvas, `document.pointerLockElement` is the canvas and no `pointerlockerror` fired.
  - Then `mouse_move_relative {dx: 10, dy: 5}` logs exactly one mousemove with `movementX 10, movementY 5`, and none from the recentre.
  - Then `key_down Escape` / `key_up Escape` clears `pointerLockElement`.
  - The script prints a line asking the operator to confirm the Windows cursor stayed visible.
- **README:** describe the emulation, the Escape behavior, and that the real cursor is never captured.

- [ ] **Step 1: Write the failing tests.**
  - **Proxy:**
    - `prepares the session once before the first call`
    - `concurrent first calls share one preparation`
    - `preparation failure returns isError and retries next call`
    - `close_firefox_session success re-arms preparation`
    - `sessionReset re-arms preparation`
    - `no prepareSession means no extra calls`
  - **Host process:** `onStderr receives non-PID lines`.
  - **`preparePointerLock`** with a fake call: adds the preload, then runs `callFunction` once per context, and throws on child `isError`.
- [ ] **Step 2: Run and verify failure.** Run: `bun test test/proxy.test.ts test/host-process.test.ts test/pointer-lock.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement the proxy, host-process, pointer-lock and index changes.**
- [ ] **Step 4: Run the full unit suite and type check.** `bun test`, `bunx tsc --noEmit -p .`. Expected: pass.
- [ ] **Step 5: Run the smoke test on Windows.** `bun scripts/smoke.ts`. Expected:
  - every check PASSes, including new check 6
  - no `pointerlockerror`
  - the operator confirms the cursor stayed visible
  - no Firefox with `firefox-bridge` in its command line is left running
  Never kill Firefox by image name.
- [ ] **Step 6: Update the README and commit.** `git commit -m "Emulate pointer lock per Firefox session and verify on Windows"`
