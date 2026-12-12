# firefox-bridge: drive Windows Firefox from WSL

Date: 2026-12-12
Status: approved (amended 2026-12-12: one-line patch of the pinned package, chosen by the user)

## Intent

We build WebGPU games in WSL. Browsers running inside WSL have no working WebGPU, so an agent in WSL cannot see or test the game. Windows Firefox can. This plugin gives Claude Code (running in WSL) full control of a Firefox window on the Windows side: keyboard, mouse, JavaScript, forms, tabs, navigation, screenshots, console, network and profiler. The agent can then load the game from the WSL dev server, play it, and inspect it.

It ships as a second plugin in the `agent-hendrix` marketplace, alongside `webgpu-lsp`.

## Goals

- Claude in WSL controls a real Windows Firefox with working WebGPU.
- Input is trusted (real WebDriver input), so pointer lock, fullscreen and other user-gesture features work. This is why we rejected a WebExtension.
- Every tool Mozilla's MCP offers works, including ones that read or write files.
- Install is `claude plugin install firefox-bridge@agent-hendrix` plus documented one-time prerequisites.
- Tracking Mozilla's upstream is a one-line version bump.

## Non-goals

- Driving the user's everyday Firefox profile. The bridge uses its own dedicated profile.
- A Firefox WebExtension.
- Forking Mozilla's MCP, or patching it beyond the single entry-point switch described below.
- Chrome support.
- Custom WebGPU-specific tools (adapter info, frame timing). The design leaves room for them; they are a later request.
- Running anywhere other than WSL2 on Windows.

## Anti-goals

- Anything that writes non-protocol bytes to the MCP stdout stream. One stray line kills the session.
- Orphaned `firefox.exe` or `geckodriver.exe` processes after Claude Code exits.
- Silently returning Windows paths Claude cannot open from WSL.
- Capturing the user's real Windows mouse pointer. A game's pointer lock must never take the OS cursor (user requirement, 2026-12-12).

## Environment facts (verified on the dev machine)

- WSL2 with `networkingMode=mirrored`, so `localhost` is shared both ways. A game served from WSL at `http://localhost:5173` loads in Windows Firefox as is.
- Firefox Developer Edition 163 at `C:\Program Files\Firefox Developer Edition\firefox.exe`. Mozilla's MCP needs Firefox 153+. Regular Firefox is not installed.
- Windows Node at `C:\Program Files\nodejs\node.exe`. Bun 1.4.5 in WSL. No Bun on Windows yet.
- `@mozilla/firefox-mcp@0.11.2` (also published as `@mozilla/firefox-devtools-mcp`) runs under real Bun on Linux: launch, navigate, read text and close all worked. Note `bunx` without `--bun` silently runs the package under Node because of its shebang.
- Under Bun the package's dev-only dotenv loader prints `[dotenv@17.2.1] injecting env ...` to stdout, corrupting the stream. The loader is skipped when `NODE_ENV=production` (dist/index.js, `if (process.env.NODE_ENV !== "production")`).
- Mozilla's MCP controls Firefox via Selenium plus geckodriver (WebDriver BiDi). It auto-detects Firefox but Developer Edition may not be found, so the path must be passed with `--firefox-path`.
- Mozilla's MCP refuses `saveTo` paths outside `~/.firefox-mcp/output` (absolute) or the working directory (relative) unless started with `--unrestricted-save-paths` (`assertAllowedPath` in dist/index.js).
- Tool modules: presets are `slim`, `basic`, `developer`, `mozilla`, `all`. `--tools` picks modules explicitly.
- **The npm build hides four modules.** Its entry point ends with `run((v) => parseArguments(v, process.argv, false), import.meta.url, false)`. The final `false` is `allowPrivileged`, which drops every module marked `privileged` or `mozOnly`: `launch`, `prefs`, `privileged`, `bidi`. With `--tool-preset all` the unpatched package exposes 51 tools and no `send_bidi_command`.
- **Flipping both `false` values to `true` restores them** (58 tools, including `send_bidi_command`, `evaluate_privileged_script`, `get_firefox_prefs`, `set_firefox_prefs`). Tested under Bun with headless Firefox in WSL: `input.performActions` sent through `send_bidi_command` produced `isTrusted: true` mouse and key events, a key held in one call was released in a later call, and a relative `pointerMove` (`origin: "pointer"`) of 10,5 gave `movementX 10, movementY 5`.
- `send_bidi_command` returns its result as text: a ```` ```json ```` fence around `JSON.stringify(result, null, 2)`. Tool errors come back as text `Error: <message>` with `isError: true`.
- `list_pages` prints `N pages (selected: I)`. Page indices follow the order of `browsingContext.getTree({maxDepth: 0}).contexts`, so the selected tab's BiDi context is `contexts[I]`.
- Mozilla's input tools target snapshot elements (`click_by_uid`, `hover_by_uid`, `drag_by_uid_to_uid`) or press one key (`press_key`). None clicks at canvas coordinates, holds keys, or sends relative mouse motion.
- About a dozen Mozilla tools take filesystem paths: `saveTo` (screenshots, screencast, print, downloads and others), `filePath` (upload), `path` (extension install).

## Approaches considered

1. **WebExtension in the user's Firefox plus a WSL MCP.** Rejected: extension events are untrusted, so pointer lock and fullscreen refuse to start; and it is far more code.
2. **Run Mozilla's MCP in WSL with `--connect-existing`** against a Windows Firefox started with Marionette on localhost. Rejected: in attach mode the MCP cannot launch or restart Firefox, startup prefs and viewport do not apply, and it releases the browser after idle.
3. **Fork Mozilla's MCP and add a Windows-host mode.** Rejected: maintaining a fork of a fast-moving project.
4. **Git submodule of mozilla/firefox-mcp plus wrapper.** Rejected: the wrapper only talks to Mozilla's MCP over stdio, so the source buys nothing and adds a Windows-side build. The npm package pinned to an exact version gives the same lock.
5. **Chosen: a WSL-side wrapper MCP that runs the npm-pinned Mozilla MCP on Windows** through WSL interop, and translates paths in both directions.

The user picked 5 and asked for Bun where possible. Planning then found that the npm build hides the `bidi` and `privileged` modules (see Environment facts). Three ways were weighed:

- **a. Chosen by the user:** install the pinned package into a Windows-side folder once and flip the one `allowPrivileged` switch in its entry point. Refuse to run if the line is not found verbatim.
- b. Submodule mozilla/firefox-mcp and build Mozilla's internal entry point (`src/index.moz.ts`), which has the modules on. No patch, but a build step and Windows bundling of its dependencies.
- c. Leave the package alone. No privileged mode and no game-input tools.

## Design

### Shape

```
Claude Code (WSL)
   │ stdio, MCP JSON-RPC
   ▼
firefox-bridge wrapper  ── Bun, TypeScript, runs in WSL
   │ stdio via WSL interop (bun.exe or node.exe)
   ▼
host.mjs (ours) → @mozilla/firefox-mcp@<pinned>, patched entry  ── runs on Windows
   │ geckodriver.exe, WebDriver BiDi
   ▼
Firefox Developer Edition (Windows), dedicated profile
```

### Plugin layout

```
firefox-bridge/
  .claude-plugin/plugin.json   mcpServers entry: command "bun", args ["${CLAUDE_PLUGIN_ROOT}/src/index.ts"]
  src/                         wrapper source (TypeScript, run directly by Bun, no build step)
  host/host.mjs                tiny Windows-side bootstrap, plain ESM so both bun.exe and node.exe run it
  test/                        bun test
  README.md
```

Add the plugin to `.claude-plugin/marketplace.json` and the root `README.md` table.

### Windows runtime selection

At startup the wrapper picks the Windows runtime in this order:

1. `FIREFOX_BRIDGE_RUNTIME` env var, if set (`bun` or `node`).
2. `bun.exe` on Windows (`%USERPROFILE%\.bun\bin\bun.exe`, then the Windows PATH).
3. `node.exe` / `npx.cmd` on Windows.
4. Fail with a clear message on stderr naming how to install Bun on Windows.

The pinned version lives in one constant.

### Install and patch (once per version)

- Install folder: `%LOCALAPPDATA%\firefox-bridge\mcp\<version>`, reached from WSL through `/mnt/c/...` (via `wslpath -u`).
- If `<folder>\.patched` is missing: install the exact pinned version there with the chosen runtime (`bun.exe add @mozilla/firefox-mcp@<version>` after writing a minimal `package.json`, or `npm.cmd install @mozilla/firefox-mcp@<version>`), then apply the patch, then write `.patched`. Installer output goes to stderr, never stdout.
- The patch replaces exactly `run((v) => parseArguments(v, process.argv, false), import.meta.url, false)` with `run((v) => parseArguments(v, process.argv, true), import.meta.url, true)` in `node_modules/@mozilla/firefox-mcp/dist/index.js`. If that text does not occur exactly once, the wrapper stops with an error naming the version and saying the patch needs updating. It never guesses.
- Copy `host/host.mjs` into the install folder.

### Windows bootstrap (host.mjs)

The wrapper runs `<runtime> <folder>\host.mjs <mozilla args...>`. host.mjs writes one line `FIREFOX_BRIDGE_PID=<process.pid>` to stderr, then imports the patched `dist/index.js` in the same process. Mozilla's argument parser drops the first two argv entries, so the args pass through unchanged. The wrapper reads that stderr line to learn the Windows PID, which it needs for the lock and the tree kill.

### Child environment and arguments

- `NODE_ENV=production` always (suppresses the dotenv stdout line).
- `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` always, since `all` includes the privileged module.
- Env vars must actually reach the Windows process. WSL only forwards variables listed in `WSLENV`, so the wrapper sets `WSLENV` accordingly.
- `--firefox-path`: from `FIREFOX_BRIDGE_FIREFOX_PATH`, else the first that exists of Developer Edition, regular Firefox, Nightly, in `Program Files`.
- `--profile-path`: a dedicated profile directory on the Windows filesystem (default `%LOCALAPPDATA%\firefox-bridge\profile`), persistent across sessions so site permissions and settings stick.
- `--tool-preset all` by default, overridable with `FIREFOX_BRIDGE_TOOL_PRESET` (or `FIREFOX_BRIDGE_TOOLS` for an explicit `--tools` module list). The game-input tools below need the `bidi` module, so the wrapper warns on stderr and hides its game-input tools if a chosen preset drops it.
- `--unrestricted-save-paths` always, so `saveTo` accepts any path, including WSL paths translated to `\\wsl.localhost\...`.
- **Security posture, chosen by the user:** everything on. Privileged chrome-context JavaScript plus unrestricted save paths means a page that manipulates the agent could reach the whole Windows account. The user accepted this explicitly. The README states it plainly in a Security section and shows how to narrow it with the env vars above.
- Not headless. The user wants to see the game window.
- Working directory: a Windows path (for example the Windows temp dir via `/mnt/c/...`) so Windows tools do not start in a UNC path.
- Any extra args given to the wrapper pass through to Mozilla's MCP.

### The proxy

The wrapper is a line-oriented JSON-RPC proxy over stdio. It does not reimplement Mozilla's tools. It adds its own game-input tools (next section) on top.

- **Pass-through.** Every message passes unchanged except where noted below. Stdout of the wrapper carries only JSON-RPC. The wrapper logs only to stderr. Non-JSON lines from the child's stdout are dropped and logged to stderr as a safety net.
- **Inbound path translation.** On `tools/call`, the known path arguments (`saveTo`, `filePath`, `path`, plus any others found when building the key list from the pinned version's tool schemas) that hold a WSL path are converted to Windows form with `wslpath -w`. `/home/dev/x.png` becomes `\\wsl.localhost\<distro>\home\dev\x.png`. `/mnt/c/x` becomes `C:\x`. Relative paths resolve against the wrapper's working directory (the Claude Code project dir) first.
- **Outbound path translation.** Only in results of tools that write files (any call that carried a `saveTo`, plus the downloads tools), Windows absolute paths in text content (drive paths and `\\wsl.localhost\` or `\\wsl$\` UNC paths) are converted back to WSL form with `wslpath -u`, so Claude can open saved files directly. Results of other tools (page text, console, `evaluate_script`, network bodies, snapshots) pass through untouched, so page data is never silently altered. (Claude's call, after builder review.)
- **Tool descriptions.** In the `tools/list` result, path parameters get a note that WSL paths are accepted. Nothing else changes.
- **Lifetime.** When stdin closes or the wrapper gets SIGTERM or SIGINT, it asks the child to close Firefox (forwarding stdin EOF) and then makes sure the Windows process tree is gone (for example `taskkill.exe /T /F /PID`). Firefox and geckodriver must not be left running.

### Game-input tools (Claude's call, pending user confirmation)

Mozilla's input tools only reach page elements and single key presses. Games need coordinates, held keys and relative motion. The wrapper therefore adds its own tools to the `tools/list` result and answers calls to them itself. Each one is built as WebDriver BiDi `input.performActions` (and `input.releaseActions`) sent to the child through Mozilla's `send_bidi_command` (available thanks to the patch), aimed at the tab currently selected in Mozilla's MCP: the wrapper calls `list_pages` for the selected index and `browsingContext.getTree` for the context id. Element-relative coordinates resolve with `script.evaluate` of `getBoundingClientRect()` on the selector, added to the given offset. The wrapper never talks to Firefox directly.

Proposed tools (names and exact schemas left to the builder):

- `mouse_move`: move the pointer to x,y, either in viewport pixels or relative to an element given by CSS selector (typically the game canvas), with optional duration for smooth motion.
- `mouse_move_relative`: move by dx,dy from the current pointer position, for camera look and pointer-lock games.
- `mouse_down` / `mouse_up` / `mouse_click`: button (left, middle, right), optional position, click count.
- `mouse_wheel`: scroll dx,dy at a position.
- `key_down` / `key_up`: keys stay held between calls, so the agent can hold W, look around and release later.
- `key_hold`: press a key, keep it held for a duration in ms, then release.
- `input_sequence`: a list of steps (any of the above plus pauses) run as one BiDi action chain, for precise timing and combos.
- `release_inputs`: release every held key and button.

Key names reuse the vocabulary of Mozilla's `press_key` (Enter, ArrowUp, F1 and so on, plus single characters).

Verified on Linux Firefox without pointer lock: relative moves report correct `movementX`/`movementY`.

### Emulated pointer lock (user decision, 2026-12-12)

During the first Windows smoke run, a test page's `requestPointerLock()` made Firefox capture the user's real Windows cursor. The user ruled that this must never happen, and chose to fake the lock rather than block it.

- **Preload script.** Before forwarding the first `tools/call` of each Firefox session, the wrapper installs a preload script with `send_bidi_command` `script.addPreloadScript` (all realms, so iframes too). It also runs the same function once in every existing top-level context. Sessions end on a successful `close_firefox_session` or `restart_firefox`, so the next call installs it again.
- **What the script fakes.** It runs before page scripts:
  - `Element.prototype.requestPointerLock` records the element as locked, fires `pointerlockchange` on the document asynchronously, and returns a resolved Promise. It never calls the real API.
  - The `Document.prototype.pointerLockElement` getter returns the recorded element.
  - `Document.prototype.exitPointerLock` clears it and fires `pointerlockchange`.
  - A capture-phase `keydown` listener on `window` releases the fake lock on Escape, as a real lock would.
- **Relative look while locked.** With a real lock the cursor never moves. With the fake one, repeated relative moves would walk the pointer into the viewport edge, and BiDi rejects out-of-bounds moves. So when `mouse_move_relative` or an `input_sequence` `moveBy` runs while `document.pointerLockElement` is set:
  - The handler first moves the pointer back to the viewport centre.
  - That recentre move is hidden from the page by a flag the preload script reads. Its capture-phase `mousemove` and `pointermove` listener on `window` stops exactly one suppressed event.
  - It then performs the relative move.
  - Moves larger than half the viewport are split into chunks.
- **Testing.** Unit tests cover the recentre and chunk planning and the preload install bookkeeping. The Windows smoke test checks that `requestPointerLock()` reports locked and relative moves give the right `movementX/Y`. It checks that the real lock was never taken by listening for `pointerlockerror` and confirming the native getter is unused, and by asking the user. It also checks that Escape releases the fake lock.

### One session at a time

The profile is fixed, and Firefox ignores launch flags when another instance already holds that profile, so a second session would get no remote control and fail confusingly. The wrapper takes an exclusive lock (a lock file next to the profile, holding the owning WSL wrapper PID and Windows PID, stale locks reclaimed when that PID is gone) before launching. A second session gets a clear error naming the holder. Shutdown kills only the process tree this wrapper started. (Claude's call, after builder review.)

### Coexistence with the existing setup

The user currently has a project-level `firefox-devtools` MCP that runs Linux Firefox in WSL. Both expose the same tool names under different server names, which confuses the agent. The README tells users to remove or disable the old server.

## Testing

- **Unit (bun test):** game-input tool calls produce the expected BiDi action payloads; path translation both ways, including UNC, drive, relative and non-path strings; runtime selection; argument and env assembly; JSON-RPC line framing, including partial lines and non-JSON noise.
- **Integration on the dev machine:** through the wrapper, open a page that checks `navigator.gpu.requestAdapter()`, confirm an adapter is returned, take a screenshot with `saveTo` set to a WSL path and confirm the file exists in WSL, confirm the game-input tools reach the page (a click at canvas coordinates, a key held across two calls, relative motion with pointer lock active, each observed by page listeners), then exit and confirm no `firefox.exe` or `geckodriver.exe` from the bridge remains (via `tasklist.exe`).

## Decisions made by the user

- Wrapper around the npm-pinned Mozilla MCP, no extension, no fork, no submodule.
- Patch the single `allowPrivileged` switch in the pinned entry point to unlock the hidden modules.
- Bun where it works, npm/Node otherwise.
- Security: everything on (preset `all`, privileged access, unrestricted save paths).
- Pointer lock is emulated in the page and never captures the real Windows cursor.

## Decisions made by Claude (open to correction)

- Plugin name `firefox-bridge`.
- Persistent dedicated profile under `%LOCALAPPDATA%\firefox-bridge\profile`.
- Game-input tools added by the wrapper (the user has not yet confirmed this).
- One session at a time, enforced by a lock.
- Outbound path rewriting only on file-writing tools.
- Windows runtime: Bun if present, else Node.
- Pin `@mozilla/firefox-mcp@0.11.2` (the current release).
- Firefox not headless.

## Left to the builder

- Exact module split inside `src/`.
- How the outbound path regex is written, as long as the unit tests cover the cases above.
- Path-bearing argument keys in 0.11.2 (from its `tools/list` with the patch): `saveTo` on most output tools, `filePath` on `upload_file_by_uid`, `path` on `install_extension`. Re-check on every version bump.
