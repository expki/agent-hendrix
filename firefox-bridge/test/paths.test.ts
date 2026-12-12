import { describe, expect, test } from "bun:test";
import { isWindowsPath, rewriteWindowsPaths, toWindowsPath, toWslPath, translateArgs } from "../src/paths.ts";

const cwd = "/home/dev/proj";
const d = "Ubuntu";

describe("isWindowsPath", () => {
  test("detects drive and UNC forms", () => {
    expect(isWindowsPath("C:\\x")).toBe(true);
    expect(isWindowsPath("c:/x")).toBe(true);
    expect(isWindowsPath("\\\\server\\share")).toBe(true);
    expect(isWindowsPath("/home/dev")).toBe(false);
    expect(isWindowsPath("shots/a.png")).toBe(false);
  });
});

describe("toWindowsPath", () => {
  test("maps wsl and mnt paths", () => {
    expect(toWindowsPath("/home/dev/x.png", cwd, d)).toBe("\\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png");
    expect(toWindowsPath("/mnt/c/Users/ruben/x.png", cwd, d)).toBe("C:\\Users\\ruben\\x.png");
    expect(toWindowsPath("/mnt/d", cwd, d)).toBe("D:\\");
    expect(toWindowsPath("shots/a.png", cwd, d)).toBe("\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj\\shots\\a.png");
    expect(toWindowsPath("C:\\Program Files\\x.exe", cwd, d)).toBe("C:\\Program Files\\x.exe");
  });
});

describe("toWslPath", () => {
  test("maps windows paths back", () => {
    expect(toWslPath("C:\\Users\\ruben\\.firefox-mcp\\output\\s.png", d)).toBe("/mnt/c/Users/ruben/.firefox-mcp/output/s.png");
    expect(toWslPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png", d)).toBe("/home/dev/x.png");
    expect(toWslPath("\\\\wsl$\\ubuntu\\home\\dev\\x.png", d)).toBe("/home/dev/x.png");
    expect(toWslPath("\\\\wsl.localhost\\Debian\\x", d)).toBeNull();
    expect(toWslPath("\\\\server\\share\\x", d)).toBeNull();
  });
});

describe("translateArgs", () => {
  test("only rewrites path keys holding strings", () => {
    expect(translateArgs({ saveTo: true, uid: "a" }, cwd, d)).toEqual({ saveTo: true, uid: "a" });
    expect(translateArgs({ saveTo: "out.png", url: "/home/x" }, cwd, d)).toEqual({
      saveTo: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\proj\\out.png",
      url: "/home/x",
    });
  });
});

describe("rewriteWindowsPaths", () => {
  test("rewrites paths in text", () => {
    expect(rewriteWindowsPaths("Screenshot saved to: C:\\Users\\ruben\\.firefox-mcp\\output\\s.png (5.0KB)", d)).toBe(
      "Screenshot saved to: /mnt/c/Users/ruben/.firefox-mcp/output/s.png (5.0KB)",
    );
    expect(rewriteWindowsPaths("Result saved to: C:\\Users\\Jane Doe\\out\\r.json (1.2KB)", d)).toBe(
      "Result saved to: /mnt/c/Users/Jane Doe/out/r.json (1.2KB)",
    );
    expect(rewriteWindowsPaths("Saved: \\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png\nnext", d)).toBe("Saved: /home/dev/x.png\nnext");
    expect(rewriteWindowsPaths("see \\\\server\\share\\x and no drive", d)).toBe("see \\\\server\\share\\x and no drive");
  });
});
