import { describe, expect, test } from "bun:test";
import { LineSplitter, parseMessage, serialize } from "../src/framing.ts";

describe("LineSplitter", () => {
  test("returns complete lines and keeps the partial remainder", () => {
    const s = new LineSplitter();
    expect(s.push("a\nb")).toEqual(["a"]);
    expect(s.push("c\r\n")).toEqual(["bc"]);
    expect(s.push("")).toEqual([]);
  });

  test("splits several lines from one chunk", () => {
    const s = new LineSplitter();
    expect(s.push("one\ntwo\nthree")).toEqual(["one", "two"]);
    expect(s.push("\n")).toEqual(["three"]);
  });
});

describe("parseMessage", () => {
  test("returns null for blank, non-JSON, and non-object lines", () => {
    expect(parseMessage("[dotenv@17.2.1] injecting env (0) from .env")).toBeNull();
    expect(parseMessage("")).toBeNull();
    expect(parseMessage("   ")).toBeNull();
    expect(parseMessage("42")).toBeNull();
    expect(parseMessage("[1,2]")).toBeNull();
  });

  test("parses a JSON-RPC object", () => {
    expect(parseMessage('{"jsonrpc":"2.0","id":1,"result":{}}')).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});

describe("serialize", () => {
  test("writes one line ending in a newline", () => {
    expect(serialize({ jsonrpc: "2.0", id: 1, result: {} })).toBe('{"jsonrpc":"2.0","id":1,"result":{}}\n');
  });
});
