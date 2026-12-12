# firefox-bridge

A Claude Code plugin that lets Claude, running in **WSL**, drive a real **Windows Firefox**
with working WebGPU. Browsers inside WSL have no WebGPU, so an agent there cannot see or
test a game. This plugin runs Mozilla's [`@mozilla/firefox-mcp`](https://www.npmjs.com/package/@mozilla/firefox-mcp)
on the Windows side and proxies it, so Claude gets keyboard, mouse, JavaScript, forms, tabs,
screenshots, console, network and profiler on a visible Firefox window.

With WSL mirrored networking, a game served from WSL at `http://localhost:5173` loads in
Windows Firefox as is. Input is real WebDriver BiDi input, so it is trusted. Fullscreen and
other user-gesture features are what this design is built to reach. Pointer lock is emulated
inside the page, so a game never captures your real Windows cursor (see [Pointer lock](#pointer-lock)).

```
Claude Code (WSL) -> firefox-bridge (Bun, WSL) -> Mozilla MCP (Windows, patched) -> geckodriver -> Firefox
```

## Install

```bash
claude plugin marketplace add expki/agent-hendrix
claude plugin install firefox-bridge@agent-hendrix
```

Restart Claude Code.

## Prerequisites

- **WSL2 with mirrored networking** (`networkingMode=mirrored` in `.wslconfig`).
- **Bun in WSL.** The plugin runs `bun`.
- **A JS runtime on Windows**, either Bun (`powershell -c "irm bun.sh/install.ps1 | iex"`) or Node. Bun is preferred when both exist. Set `FIREFOX_BRIDGE_RUNTIME` to `bun` or `node` to force one.
- **Firefox 153 or newer on Windows.** Developer Edition, regular Firefox and Nightly are found in `Program Files`. Anything else needs `FIREFOX_BRIDGE_FIREFOX_PATH`.

## First run

The first start installs the pinned Mozilla package into `%LOCALAPPDATA%\firefox-bridge\mcp\<version>` and patches it, which can take a minute. While it runs, stderr shows `[firefox-bridge] installing @mozilla/firefox-mcp@<version> (first run, may take a minute)`. To do it ahead of time, run this once in WSL after installing the plugin:

```bash
bun "$(ls -d ~/.claude/plugins/cache/agent-hendrix/firefox-bridge/*/ | sort -V | tail -n 1)src/index.ts" --install-only
```

Claude Code keeps marketplace plugins in `~/.claude/plugins/cache/<marketplace>/<plugin>/<version>/`, and the command picks the newest version there. It prints `[firefox-bridge] installed <version> at <path>` and exits. Later starts skip the install.

If you skip this and Claude Code gives up on the first start, reconnect with `/mcp`, or start Claude Code with a larger `MCP_TIMEOUT` in milliseconds (for example `MCP_TIMEOUT=180000 claude`). The install is marked done only after it is patched, so an interrupted install is redone on the next start and then completes.

## Tools

All of Mozilla's tools (preset `all`, 58 tools): pages, snapshots, input by element uid, network, console, screenshots, print, downloads, dialogs, extensions, profiler, screencast, scripts, debugging, prefs, privileged context and raw BiDi.

On top of those the plugin adds **game-input tools**, which Mozilla's element-based input cannot do. They take viewport or canvas-relative coordinates, hold keys across calls and send relative mouse motion. They act on the tab currently selected in Mozilla's MCP.

| Tool | Purpose |
| --- | --- |
| `mouse_move` | Move the pointer to x,y in viewport pixels, or relative to an element by CSS selector, optionally over a duration. |
| `mouse_move_relative` | Move by dx,dy from the current position, for camera look. |
| `mouse_down`, `mouse_up`, `mouse_click` | Buttons left, middle and right, optional position and click count. |
| `mouse_wheel` | Scroll dx,dy at a position. |
| `key_down`, `key_up` | Keys stay held between calls. |
| `key_hold` | Press a key, hold it for a number of milliseconds, release. |
| `input_sequence` | A list of steps and pauses run as one action chain for exact timing and combos. |
| `release_inputs` | Release every held key and button. |

Key names follow Mozilla's `press_key` (`Enter`, `ArrowUp`, `F1` and single characters).

Paths work both ways. WSL paths in arguments such as `saveTo`, `filePath` and `path` are converted to Windows form, relative to the project directory. Paths in the results of file-writing tools come back as WSL paths, so Claude can open saved screenshots directly.

## Pointer lock

A real pointer lock would capture your Windows cursor while Claude drives the game, so the bridge never allows one. Instead it fakes the lock inside the page:

- Before the first tool call of each Firefox session, the bridge installs a preload script with WebDriver BiDi. It runs before the page's own scripts, in every frame, and once more in every tab already open. After `close_firefox_session`, `restart_firefox` or a lost Firefox, the next call installs it again.
- `requestPointerLock()` records the element as locked, fires `pointerlockchange` and resolves. `document.pointerLockElement` returns that element, and `document.exitPointerLock()` clears it.
- Pressing Escape, for example with `key_down Escape`, releases the fake lock as a real lock would.
- While the fake lock is held, `mouse_move_relative` and `input_sequence` `moveBy` first move the pointer back to the viewport centre, hidden from the page, then perform the move, so the page sees exactly the `movementX` and `movementY` you asked for. Large moves are split into chunks.
- As a hard backstop, `dom.pointer-lock.enabled` and `full-screen-api.pointer-lock.enabled` are `false` in every Firefox the bridge runs. Any call that reaches the native API fails with "Pointer Lock API is disabled." instead of capturing the cursor. Each launch path is covered:
  - The bridge writes both prefs to the profile's `user.js` (`%LOCALAPPDATA%\firefox-bridge\profile\firefox_mcp_profile\user.js`) each time it starts, keeping any other lines there. Firefox reads it on every start of the bridge profile, whatever launched it.
  - Both are passed as `--pref` at launch. Mozilla's MCP applies them on every launch from its stored startup options, and keeps them when `restart_firefox` runs while Firefox is up.
  - `restart_firefox` always gets them as `false`. Mozilla's MCP carries these into the relaunch only while Firefox is running, and `user.js` covers a restart while it is down.
  - `restart_firefox` refuses a `profilePath` other than the bridge profile, so no launch escapes `user.js` or the shutdown sweep.
  - `set_firefox_prefs` refuses to change them.

  Chrome-context JavaScript from the privileged module can still change any pref, so the in-page fake remains the first line of defence.

Limits:

- During a relative move under the fake lock, pointer events within one pixel of the viewport centre are hidden from the page, so display scaling cannot leak a recentre. A move of at most one pixel on both axes is therefore not seen.
- The recentring only covers games in the top-level page. A game inside an iframe still gets the fake lock and the backstop, but long looks may hit the viewport edge.
- If Firefox is lost unexpectedly (closed by hand or crashed), Mozilla's MCP notices only on the next call, which runs on the relaunched Firefox before the fake is reinstalled. The call after it reinstalls the fake. In between, the prefs backstop keeps the real cursor free.
- If the fake cannot be installed after three attempts, the call fails with `could not install pointer-lock emulation` and the next call tries again. The first attempt of a Firefox session may take up to 30 seconds because it includes launching Firefox, and the others up to 10 seconds each. `close_firefox_session` and `restart_firefox` always work.
- Without the `bidi` module (see [Security](#security)) the fake is not installed. Pages then see pointer lock as disabled, and stderr says so.

## Security

This plugin runs with everything on, by design:

- Preset `all` includes the privileged module, which runs **chrome-context JavaScript** in Firefox.
- `--unrestricted-save-paths` lets `saveTo` write anywhere your Windows account can.
- `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` lets the remote protocol reach Firefox's privileged contexts.
- Firefox uses a **dedicated, persistent profile** at `%LOCALAPPDATA%\firefox-bridge\profile`, never your everyday profile. Site data and settings in it persist across sessions.

A hostile page that manipulates the agent could therefore reach your whole Windows account. Only browse content you trust.

To narrow which tools are exposed, set these in the environment Claude Code starts with:

- `FIREFOX_BRIDGE_TOOL_PRESET`: `slim`, `basic`, `developer` or `mozilla` instead of `all`.
- `FIREFOX_BRIDGE_TOOLS`: an explicit module list, which wins over the preset.

These only choose tools. `--unrestricted-save-paths` and `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` are always on, whatever the variables say. The `mozilla` preset still includes the privileged module and its chrome-context JavaScript. Only `slim`, `basic` and `developer`, or a module list without `privileged`, drop it.

Dropping the `bidi` module (any choice without it) hides the game-input tools, turns off the pointer-lock emulation and logs a warning on stderr.

## Configuration

| Variable | Effect |
| --- | --- |
| `FIREFOX_BRIDGE_RUNTIME` | `bun` or `node`, to force the Windows runtime. |
| `FIREFOX_BRIDGE_FIREFOX_PATH` | Windows path to `firefox.exe`. |
| `FIREFOX_BRIDGE_TOOL_PRESET` | Mozilla tool preset. Default `all`. |
| `FIREFOX_BRIDGE_TOOLS` | Explicit module list, comma or space separated. |

Extra command line arguments given to the server pass through to Mozilla's MCP.

## One session at a time

The profile is fixed and Firefox ignores launch flags when another instance holds it, so a second session would get no remote control. The bridge takes a lock (`%LOCALAPPDATA%\firefox-bridge\bridge.lock`) before the first tool call.

A second Claude Code session then gets `firefox-bridge is in use by another Claude Code session (WSL pid <pid>, started <time>)`. That means another live session holds the bridge Firefox. Close that session, or call `close_firefox_session` there, which releases the lock.

A lock left by a dead session is reclaimed on the next tool call. Windows reuses process ids, so the bridge kills the dead session's Windows host only if that process still runs the bridge's `host.mjs`. Then it closes any `firefox.exe` on the bridge profile.

Shutdown kills the process tree the bridge started (its Windows host, with geckodriver and Firefox under it), then any `firefox.exe` whose command line names the bridge profile. Nothing else is swept. If the host died before shutdown, a `geckodriver.exe` it started can be left running, because only `firefox.exe` is matched by profile. Your own Firefox windows on other profiles are never touched.

**Stuck lock.** If every session reports the bridge as in use while no Claude Code session with the bridge is running (for example when a WSL restart gave the recorded pid to another process), delete `%LOCALAPPDATA%\firefox-bridge\bridge.lock`. Only do this when no bridge session is running.

## Coexistence

If you already have a `firefox-devtools` MCP server configured (for example one that runs Linux Firefox inside WSL), **remove or disable it**. Both expose the same tool names under different server names, which confuses the agent.

## Updating the pinned version

1. Bump `PINNED_VERSION` in `src/config.ts`.
2. Re-check the patch string in `src/install.ts`. The installer refuses to run unless the entry point contains it exactly once.
3. Re-check the path argument keys in `src/paths.ts` against the new `tools/list`.
4. Check that Mozilla's MCP still logs `Firefox instance reset` on stderr when Firefox closes, restarts or is found disconnected. The bridge watches for that line to reinstall the pointer-lock emulation, and `src/index.ts` names it.
5. Check that the new Firefox still has the `dom.pointer-lock.enabled` and `full-screen-api.pointer-lock.enabled` prefs, that Mozilla's MCP still keeps the profile in `firefox_mcp_profile` (`MCP_PROFILE_DIR` in `src/config.ts`), and that `restart_firefox` and `set_firefox_prefs` still take a `prefs` object.
6. Run `bun test` and a real `--install-only`.
7. Run `bun scripts/smoke.ts` on Windows and confirm the cursor stayed visible during check 6.

## Development

```bash
cd firefox-bridge
bun test
bunx tsc --noEmit -p .
```
