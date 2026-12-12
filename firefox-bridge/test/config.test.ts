import { describe, expect, test } from "bun:test";
import { PACKAGE, PINNED_VERSION, POINTER_LOCK_PREFS, bidiEnabled, bridgePaths, buildChildArgs, buildChildEnv, mergeUserJs } from "../src/config.ts";

const LOCAL = "C:\\Users\\ruben\\AppData\\Local";

describe("constants", () => {
  test("pins the package", () => {
    expect(PACKAGE).toBe("@mozilla/firefox-mcp");
    expect(PINNED_VERSION).toBe("0.11.2");
  });
});

describe("bridgePaths", () => {
  test("lays out folders under LOCALAPPDATA", () => {
    expect(bridgePaths(LOCAL, "0.11.2")).toEqual({
      root: `${LOCAL}\\firefox-bridge`,
      install: `${LOCAL}\\firefox-bridge\\mcp\\0.11.2`,
      profile: `${LOCAL}\\firefox-bridge\\profile`,
      lock: `${LOCAL}\\firefox-bridge\\bridge.lock`,
      userJs: `${LOCAL}\\firefox-bridge\\profile\\firefox_mcp_profile\\user.js`,
    });
  });
});

const BACKSTOP = ["--pref", "full-screen-api.pointer-lock.enabled=false", "--pref", "dom.pointer-lock.enabled=false"];

describe("buildChildArgs", () => {
  test("defaults to the all preset and appends extra args", () => {
    expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: {}, extraArgs: ["--viewport", "1280x720"] })).toEqual([
      "--firefox-path", "F", "--profile-path", "P", "--tool-preset", "all", "--unrestricted-save-paths", "--viewport", "1280x720", ...BACKSTOP,
    ]);
  });

  test("tools list splits on commas and whitespace and replaces the preset", () => {
    expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: { FIREFOX_BRIDGE_TOOLS: "pages, input bidi" }, extraArgs: [] })).toEqual([
      "--firefox-path", "F", "--profile-path", "P", "--tools", "pages", "input", "bidi", "--unrestricted-save-paths", ...BACKSTOP,
    ]);
  });

  test("preset override is passed through", () => {
    expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: { FIREFOX_BRIDGE_TOOL_PRESET: "developer" }, extraArgs: [] })).toEqual([
      "--firefox-path", "F", "--profile-path", "P", "--tool-preset", "developer", "--unrestricted-save-paths", ...BACKSTOP,
    ]);
  });

  test("always disables native pointer lock last so extra args cannot turn it back on", () => {
    const args = buildChildArgs({ firefoxPath: "F", profilePath: "P", env: { FIREFOX_BRIDGE_TOOLS: "pages" }, extraArgs: ["--pref", "dom.pointer-lock.enabled=true"] });
    expect(args.slice(-4)).toEqual(BACKSTOP);
  });

  test("never passes headless", () => {
    expect(buildChildArgs({ firefoxPath: "F", profilePath: "P", env: {}, extraArgs: [] })).not.toContain("--headless");
  });
});

describe("buildChildEnv", () => {
  test("appends to WSLENV", () => {
    expect(buildChildEnv({ WSLENV: "FOO/p" }).WSLENV).toBe("FOO/p:NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
    expect(buildChildEnv({}).WSLENV).toBe("NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
    expect(buildChildEnv({ WSLENV: "NODE_ENV" }).WSLENV).toBe("NODE_ENV:MOZ_REMOTE_ALLOW_SYSTEM_ACCESS");
  });

  test("sets the fixed variables", () => {
    expect(buildChildEnv({}).NODE_ENV).toBe("production");
    expect(buildChildEnv({}).MOZ_REMOTE_ALLOW_SYSTEM_ACCESS).toBe("1");
  });

  test("overrides inherited NODE_ENV and drops undefined values", () => {
    const env = buildChildEnv({ NODE_ENV: "development", GONE: undefined, KEEP: "x" });
    expect(env.NODE_ENV).toBe("production");
    expect("GONE" in env).toBe(false);
    expect(env.KEEP).toBe("x");
  });
});

describe("bidiEnabled", () => {
  test("follows preset and tools", () => {
    expect(bidiEnabled({})).toBe(true);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "developer" })).toBe(false);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "mozilla" })).toBe(true);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOLS: "pages bidi" })).toBe(true);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOLS: "pages,input" })).toBe(false);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "slim" })).toBe(false);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "basic" })).toBe(false);
    expect(bidiEnabled({ FIREFOX_BRIDGE_TOOL_PRESET: "nope" })).toBe(false);
  });
});

describe("POINTER_LOCK_PREFS", () => {
  test("turns both native pointer lock prefs off", () => {
    expect(POINTER_LOCK_PREFS).toEqual({ "full-screen-api.pointer-lock.enabled": false, "dom.pointer-lock.enabled": false });
  });
});

describe("mergeUserJs", () => {
  const OURS = ['user_pref("full-screen-api.pointer-lock.enabled", false);', 'user_pref("dom.pointer-lock.enabled", false);'];

  test("creates the file content when there is none", () => {
    expect(mergeUserJs("")).toBe(`${OURS.join("\n")}\n`);
  });

  test("keeps other lines and replaces existing lines for the two keys", () => {
    const existing = [
      'user_pref("a.b", 1);',
      'user_pref("dom.pointer-lock.enabled", true);',
      '',
      '// comment',
      '  user_pref( "full-screen-api.pointer-lock.enabled" , true);',
      'user_pref("dom.pointer-lock.enabled.extra", true);',
    ].join("\n");
    expect(mergeUserJs(`${existing}\n`)).toBe(
      ['user_pref("a.b", 1);', "", "// comment", 'user_pref("dom.pointer-lock.enabled.extra", true);', ...OURS].join("\n") + "\n",
    );
  });

  test("keeps CRLF line endings and adds a missing final newline", () => {
    expect(mergeUserJs('user_pref("a", 1);\r\nuser_pref("dom.pointer-lock.enabled", true);')).toBe(`user_pref("a", 1);\r\n${OURS.join("\r\n")}\r\n`);
  });

  test("is stable when run twice", () => {
    const once = mergeUserJs('user_pref("a", 1);\n');
    expect(mergeUserJs(once)).toBe(once);
  });
});
