export const PACKAGE = "@mozilla/firefox-mcp";
export const PINNED_VERSION = "0.11.2";

type Env = Record<string, string | undefined>;

export interface BridgePaths {
  root: string;
  install: string;
  profile: string;
  lock: string;
  userJs: string;
}

// Mozilla's MCP keeps the real Firefox profile in this folder under the profile path it is given.
export const MCP_PROFILE_DIR = "firefox_mcp_profile";

export function bridgePaths(localAppData: string, version: string): BridgePaths {
  const root = `${localAppData}\\firefox-bridge`;
  const profile = `${root}\\profile`;
  return { root, install: `${root}\\mcp\\${version}`, profile, lock: `${root}\\bridge.lock`, userJs: `${profile}\\${MCP_PROFILE_DIR}\\user.js` };
}

// Native pointer lock is off so a page can never capture the real cursor, and the in-page fake stands in.
export const POINTER_LOCK_PREFS: Readonly<Record<string, boolean>> = Object.freeze({
  "full-screen-api.pointer-lock.enabled": false,
  "dom.pointer-lock.enabled": false,
});

// Applies when Mozilla launches from its stored startup options, which a restart_firefox while Firefox is down skips.
export const POINTER_LOCK_BACKSTOP = Object.entries(POINTER_LOCK_PREFS).flatMap(([name, value]) => ["--pref", `${name}=${value}`]);

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Returns user.js text with the pointer lock prefs set last and every other line kept.
export function mergeUserJs(existing: string): string {
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const names = Object.keys(POINTER_LOCK_PREFS).map(escapeRegExp).join("|");
  const ours = new RegExp(`^\\s*user_pref\\(\\s*"(?:${names})"\\s*,`);
  const lines = existing === "" ? [] : existing.replace(/\r?\n$/, "").split(/\r?\n/);
  const kept = lines.filter((line) => !ours.test(line));
  const added = Object.entries(POINTER_LOCK_PREFS).map(([name, value]) => `user_pref(${JSON.stringify(name)}, ${value});`);
  return [...kept, ...added].join(eol) + eol;
}

function toolList(env: Env): string[] {
  return (env.FIREFOX_BRIDGE_TOOLS ?? "").split(/[,\s]+/).filter(Boolean);
}

export function buildChildArgs(o: { firefoxPath: string; profilePath: string; env: Env; extraArgs: string[] }): string[] {
  const tools = toolList(o.env);
  const selection = tools.length > 0 ? ["--tools", ...tools] : ["--tool-preset", o.env.FIREFOX_BRIDGE_TOOL_PRESET || "all"];
  return ["--firefox-path", o.firefoxPath, "--profile-path", o.profilePath, ...selection, "--unrestricted-save-paths", ...o.extraArgs, ...POINTER_LOCK_BACKSTOP];
}

export function buildChildEnv(base: Env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  const forwarded = (env.WSLENV ?? "").split(":").filter(Boolean);
  for (const name of ["NODE_ENV", "MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"]) {
    if (!forwarded.includes(name)) forwarded.push(name);
  }
  env.NODE_ENV = "production";
  env.MOZ_REMOTE_ALLOW_SYSTEM_ACCESS = "1";
  env.WSLENV = forwarded.join(":");
  return env;
}

export function bidiEnabled(env: Env): boolean {
  const tools = toolList(env);
  if (tools.length > 0) return tools.includes("bidi");
  const preset = env.FIREFOX_BRIDGE_TOOL_PRESET || "all";
  return preset === "mozilla" || preset === "all";
}
