import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { JsonRpcMessage } from "../src/framing.ts";
import { Proxy, type CallChild, type ProxyDeps } from "../src/proxy.ts";

let toClient: JsonRpcMessage[];
let toChild: JsonRpcMessage[];
let lockResult: string | null;
let released: number;
let releaseError: Error | null;
let lockError: Error | null;
let gameHandler: ProxyDeps["handleGameTool"];
let prepareSession: ProxyDeps["prepareSession"];

const BRIDGE_PROFILE = "C:\\Users\\dev\\AppData\\Local\\firefox-bridge\\profile";

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

function make(gameToolsEnabled = true, extra: Partial<ProxyDeps> = {}): Proxy {
  return new Proxy({
    sendToClient: (m) => toClient.push(m),
    sendToChild: (m) => toChild.push(m),
    cwd: "/home/dev/proj",
    distro: "Ubuntu",
    bridgeProfile: BRIDGE_PROFILE,
    gameToolsEnabled,
    acquireLock: async () => {
      if (lockError) throw lockError;
      return lockResult;
    },
    releaseLock: () => {
      released++;
      if (releaseError) throw releaseError;
    },
    handleGameTool: (name, args, call) => gameHandler(name, args, call),
    prepareSession,
    ...extra,
  });
}

const call = (id: number | string, name: string, args?: Record<string, unknown>): JsonRpcMessage => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: args === undefined ? { name } : { name, arguments: args },
});

const reply = (id: number | string, text: string, extra: object = {}): JsonRpcMessage => ({
  jsonrpc: "2.0",
  id,
  result: { content: [{ type: "text", text }], ...extra },
});

beforeEach(() => {
  toClient = [];
  toChild = [];
  lockResult = null;
  released = 0;
  releaseError = null;
  lockError = null;
  gameHandler = async () => ({ content: [{ type: "text", text: "unused" }] });
  prepareSession = undefined;
});

describe("Proxy", () => {
  test("passes initialize through both ways unchanged", async () => {
    const p = make();
    const req: JsonRpcMessage = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "x" } };
    await p.fromClient(req);
    expect(toChild).toEqual([req]);
    const res: JsonRpcMessage = { jsonrpc: "2.0", id: 1, result: { capabilities: {} } };
    p.fromChild(res);
    expect(toClient).toEqual([res]);
  });

  test("passes notifications and client responses to the child unchanged", async () => {
    const p = make();
    const note: JsonRpcMessage = { jsonrpc: "2.0", method: "notifications/initialized" };
    const pong: JsonRpcMessage = { jsonrpc: "2.0", id: 7, result: {} };
    await p.fromClient(note);
    await p.fromClient(pong);
    expect(toChild).toEqual([note, pong]);
    const ping: JsonRpcMessage = { jsonrpc: "2.0", id: 7, method: "ping" };
    const progress: JsonRpcMessage = { jsonrpc: "2.0", method: "notifications/progress", params: {} };
    p.fromChild(ping);
    p.fromChild(progress);
    expect(toClient).toEqual([ping, progress]);
  });

  test("annotates path params and appends game tools on tools/list", async () => {
    const p = make();
    await p.fromClient({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const childTools = [
      {
        name: "screenshot_page",
        inputSchema: { type: "object", properties: { saveTo: { type: "string", description: "Where" }, filePath: { type: "string" }, other: { type: "string", description: "Keep" } } },
      },
    ];
    const res: JsonRpcMessage = { jsonrpc: "2.0", id: 2, result: { tools: childTools } };
    p.fromChild(res);
    const tools = (toClient[0]!.result as any).tools;
    const shot = tools.find((t: any) => t.name === "screenshot_page");
    expect(shot.inputSchema.properties.saveTo.description).toBe("Where WSL paths are accepted.");
    expect(shot.inputSchema.properties.filePath.description).toBe("WSL paths are accepted.");
    expect(shot.inputSchema.properties.other.description).toBe("Keep");
    expect(tools.some((t: any) => t.name === "mouse_click")).toBe(true);
    expect(childTools[0]!.inputSchema.properties.saveTo.description).toBe("Where");
  });

  test("omits game tools from tools/list when disabled", async () => {
    const p = make(false);
    await p.fromClient({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    p.fromChild({ jsonrpc: "2.0", id: 2, result: { tools: [{ name: "screenshot_page", inputSchema: { type: "object" } }] } });
    const names = (toClient[0]!.result as any).tools.map((t: any) => t.name);
    expect(names).toEqual(["screenshot_page"]);
  });

  test("translates saveTo in and saved path out", async () => {
    const p = make();
    await p.fromClient(call(3, "screenshot_page", { saveTo: "/home/dev/x.png", format: "png" }));
    expect(toChild).toHaveLength(1);
    expect(toChild[0]!.params).toEqual({ name: "screenshot_page", arguments: { saveTo: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png", format: "png" } });
    p.fromChild(reply(3, "Screenshot saved to: \\\\wsl.localhost\\Ubuntu\\home\\dev\\x.png (5.0KB)"));
    expect((toClient[0]!.result as any).content[0].text).toBe("Screenshot saved to: /home/dev/x.png (5.0KB)");
  });

  test("rewrites output paths for tools in OUTPUT_PATH_TOOLS without path args", async () => {
    const p = make();
    await p.fromClient(call(4, "list_downloads", {}));
    p.fromChild(reply(4, "C:\\Users\\x\\Downloads\\a.zip"));
    expect((toClient[0]!.result as any).content[0].text).toBe("/mnt/c/Users/x/Downloads/a.zip");
  });

  test("only rewrites text content items", async () => {
    const p = make();
    await p.fromClient(call(5, "screenshot_page", { saveTo: "/home/dev/x.png" }));
    const image = { type: "image", data: "C:\\Users\\x", mimeType: "image/png" };
    p.fromChild({ jsonrpc: "2.0", id: 5, result: { content: [image, { type: "text", text: "C:\\Users\\x\\a.png" }] } });
    const content = (toClient[0]!.result as any).content;
    expect(content[0]).toEqual(image);
    expect(content[1].text).toBe("/mnt/c/Users/x/a.png");
  });

  test("leaves page data untouched", async () => {
    const p = make();
    await p.fromClient(call(6, "get_page_text", {}));
    const res = reply(6, "Folder C:\\Users\\x here");
    p.fromChild(res);
    expect(toClient).toEqual([res]);
  });

  test("returns lock error without forwarding", async () => {
    lockResult = "in use by WSL pid 9";
    const p = make();
    await p.fromClient(call(8, "get_page_text", {}));
    expect(toChild).toEqual([]);
    expect(toClient).toEqual([{ jsonrpc: "2.0", id: 8, result: { content: [{ type: "text", text: "Error: in use by WSL pid 9" }], isError: true } }]);
  });

  test("gates game tools behind the lock too", async () => {
    lockResult = "busy";
    let ran = false;
    gameHandler = async () => {
      ran = true;
      return { content: [] };
    };
    const p = make();
    await p.fromClient(call(9, "mouse_click", {}));
    await flush();
    expect(ran).toBe(false);
    expect((toClient[0]!.result as any).isError).toBe(true);
  });

  test("releases the lock after close_firefox_session succeeds", async () => {
    const p = make();
    await p.fromClient(call(10, "close_firefox_session", {}));
    p.fromChild(reply(10, "closed"));
    expect(released).toBe(1);
  });

  test("keeps the lock when close_firefox_session reports isError or a JSON-RPC error", async () => {
    const p = make();
    await p.fromClient(call(11, "close_firefox_session", {}));
    p.fromChild(reply(11, "nope", { isError: true }));
    await p.fromClient(call(12, "close_firefox_session", {}));
    const err: JsonRpcMessage = { jsonrpc: "2.0", id: 12, error: { code: -32000, message: "bad" } };
    p.fromChild(err);
    expect(released).toBe(0);
    expect(toClient[1]).toEqual(err);
  });

  test("routes game tools and hides internal traffic", async () => {
    gameHandler = async (name, args, callChild: CallChild) => {
      const r = await callChild("list_pages", {});
      return { content: [{ type: "text", text: `${name}:${JSON.stringify(args)}:${r.content[0]!.text}` }] };
    };
    const p = make();
    await p.fromClient(call(20, "mouse_click", { x: 1 }));
    await flush();
    expect(toChild).toHaveLength(1);
    expect(toChild[0]!.id).toBe("firefox-bridge-internal-1");
    expect(toChild[0]!.method).toBe("tools/call");
    expect(toChild[0]!.params).toEqual({ name: "list_pages", arguments: {} });
    p.fromChild(reply("firefox-bridge-internal-1", "pages"));
    await flush();
    expect(toClient).toEqual([{ jsonrpc: "2.0", id: 20, result: { content: [{ type: "text", text: 'mouse_click:{"x":1}:pages' }] } }]);
  });

  test("numbers internal ids upward", async () => {
    const p = make();
    void p.callChild("a", {});
    void p.callChild("b", {});
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", "firefox-bridge-internal-2"]);
  });

  test("turns a child JSON-RPC error on an internal call into isError", async () => {
    const p = make();
    const pending = p.callChild("list_pages", {});
    p.fromChild({ jsonrpc: "2.0", id: "firefox-bridge-internal-1", error: { code: -1, message: "boom" } });
    expect(await pending).toEqual({ content: [{ type: "text", text: "Error: boom" }], isError: true });
    expect(toClient).toEqual([]);
  });

  test("turns a thrown game tool error into isError", async () => {
    gameHandler = async () => {
      throw new Error("bad args");
    };
    const p = make();
    await p.fromClient(call(21, "key_down", {}));
    await flush();
    expect(toClient).toEqual([{ jsonrpc: "2.0", id: 21, result: { content: [{ type: "text", text: "Error: bad args" }], isError: true } }]);
  });

  test("forwards game tool names to the child when game tools are disabled", async () => {
    const p = make(false);
    await p.fromClient(call(22, "mouse_click", { x: 1 }));
    expect(toChild).toHaveLength(1);
    expect(toChild[0]!.id).toBe(22);
  });

  test("forwards a child JSON-RPC error on tools/call unchanged", async () => {
    const p = make();
    await p.fromClient(call(23, "screenshot_page", { saveTo: "/home/dev/x.png" }));
    const err: JsonRpcMessage = { jsonrpc: "2.0", id: 23, error: { code: -32602, message: "invalid" } };
    p.fromChild(err);
    expect(toClient).toEqual([err]);
  });

  test("still replies when releaseLock throws", async () => {
    releaseError = new Error("EPERM");
    const err = spyOn(console, "error").mockImplementation(() => {});
    const p = make();
    await p.fromClient(call(30, "close_firefox_session", {}));
    expect(() => p.fromChild(reply(30, "closed"))).not.toThrow();
    expect(toClient).toEqual([reply(30, "closed")]);
    expect(err).toHaveBeenCalledWith("[firefox-bridge] failed to release lock: EPERM");
    err.mockRestore();
  });

  test("drops orphan internal responses", () => {
    const err = spyOn(console, "error").mockImplementation(() => {});
    const p = make();
    p.fromChild(reply("firefox-bridge-internal-99", "late"));
    expect(toClient).toEqual([]);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });

  test("appends game tools only on the first tools/list page", async () => {
    const p = make();
    await p.fromClient({ jsonrpc: "2.0", id: 40, method: "tools/list", params: { cursor: "next" } });
    await p.fromClient({ jsonrpc: "2.0", id: 41, method: "tools/list" });
    const page = { tools: [{ name: "a", inputSchema: { type: "object" } }] };
    p.fromChild({ jsonrpc: "2.0", id: 40, result: page });
    p.fromChild({ jsonrpc: "2.0", id: 41, result: page });
    expect((toClient[0]!.result as any).tools.map((t: any) => t.name)).toEqual(["a"]);
    expect((toClient[1]!.result as any).tools.some((t: any) => t.name === "mouse_click")).toBe(true);
  });

  test("an acquireLock rejection becomes an isError reply with the original id", async () => {
    lockError = new Error("disk gone");
    const p = make();
    await p.fromClient(call(50, "get_page_text", {}));
    expect(toChild).toEqual([]);
    expect(toClient).toEqual([{ jsonrpc: "2.0", id: 50, result: { content: [{ type: "text", text: "Error: disk gone" }], isError: true } }]);
  });

  test("interleaved calls answered in reverse order keep ids and rewriting", async () => {
    const p = make();
    await p.fromClient(call(60, "screenshot_page", { saveTo: "/home/dev/a.png" }));
    await p.fromClient(call(61, "get_page_text", {}));
    p.fromChild(reply(61, "C:\\Users\\x"));
    p.fromChild(reply(60, "saved \\\\wsl.localhost\\Ubuntu\\home\\dev\\a.png (1KB)"));
    expect(toClient.map((m) => m.id)).toEqual([61, 60]);
    expect((toClient[0]!.result as any).content[0].text).toBe("C:\\Users\\x");
    expect((toClient[1]!.result as any).content[0].text).toBe("saved /home/dev/a.png (1KB)");
  });

  test("a game tool and a normal call in flight together do not cross", async () => {
    gameHandler = async (_n, _a, callChild) => callChild("list_pages", {});
    const p = make();
    await p.fromClient(call(70, "mouse_click", {}));
    await p.fromClient(call(71, "get_page_text", {}));
    await flush();
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", 71]);
    p.fromChild(reply(71, "normal"));
    p.fromChild(reply("firefox-bridge-internal-1", "internal"));
    await flush();
    expect(toClient).toEqual([reply(71, "normal"), reply(70, "internal")]);
  });

  test("cleans up the waiter when sendToChild throws", async () => {
    let fail = true;
    const p = new Proxy({
      sendToClient: (m) => toClient.push(m),
      sendToChild: () => {
        if (fail) throw new Error("pipe closed");
      },
      cwd: "/", distro: "Ubuntu", bridgeProfile: BRIDGE_PROFILE, gameToolsEnabled: true,
      acquireLock: async () => null, releaseLock: () => {}, handleGameTool: async () => ({ content: [] }),
    });
    await expect(p.callChild("x", {})).rejects.toThrow("pipe closed");
    fail = false;
    const err = spyOn(console, "error").mockImplementation(() => {});
    p.fromChild(reply("firefox-bridge-internal-1", "late"));
    expect(toClient).toEqual([]);
    expect(err).toHaveBeenCalledTimes(1);
    err.mockRestore();
  });
});

describe("Proxy session preparation", () => {
  let prepares: number;
  let gate: { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } | null;

  const deferred = () => {
    let resolve!: () => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<void>((res, rej) => ((resolve = res), (reject = rej)));
    return { promise, resolve, reject };
  };

  beforeEach(() => {
    prepares = 0;
    gate = null;
    prepareSession = async (callChild) => {
      prepares++;
      await callChild("send_bidi_command", { method: "script.addPreloadScript" });
      if (gate) await gate.promise;
    };
  });

  // Answers each internal call once so preparation can finish.
  const answered = new Set<unknown>();
  const answerInternal = async (p: Proxy) => {
    await flush();
    for (const m of toChild) {
      if (typeof m.id !== "string" || !m.id.startsWith("firefox-bridge-internal-") || answered.has(m)) continue;
      answered.add(m);
      p.fromChild(reply(m.id, "ok"));
    }
    await flush();
  };

  test("prepares the session once before the first call", async () => {
    const p = make();
    const first = p.fromClient(call(1, "navigate_page", { url: "x" }));
    await flush();
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1"]);
    p.fromChild(reply("firefox-bridge-internal-1", "ok"));
    await first;
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", 1]);
    await p.fromClient(call(2, "list_pages", {}));
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", 1, 2]);
    expect(prepares).toBe(1);
  });

  test("concurrent first calls share one preparation", async () => {
    gate = deferred();
    const p = make();
    const a = p.fromClient(call(1, "list_pages", {}));
    const b = p.fromClient(call(2, "mouse_click", { x: 1 }));
    await answerInternal(p);
    expect(prepares).toBe(1);
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1"]);
    gate.resolve();
    await Promise.all([a, b]);
    await flush();
    expect(prepares).toBe(1);
    expect(toChild.some((m) => m.id === 1)).toBe(true);
  });

  test("preparation failure is retried up to three times, then isError, and the next call retries", async () => {
    let fail = true;
    prepareSession = async () => {
      prepares++;
      if (fail) throw new Error("no BiDi");
    };
    const p = make();
    await p.fromClient(call(1, "navigate_page", { url: "x" }));
    expect(prepares).toBe(3);
    expect(toChild).toEqual([]);
    expect(toClient).toEqual([
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Error: could not install pointer-lock emulation: no BiDi" }], isError: true } },
    ]);
    fail = false;
    await p.fromClient(call(2, "navigate_page", { url: "x" }));
    expect(prepares).toBe(4);
    expect(toChild.map((m) => m.id)).toEqual([2]);
  });

  test("a leading Error: in the failure text is not repeated", async () => {
    prepareSession = async () => {
      throw new Error("Error: no such frame");
    };
    const p = make();
    await p.fromClient(call(1, "list_pages", {}));
    expect((toClient[0]!.result as any).content[0].text).toBe("Error: could not install pointer-lock emulation: no such frame");
  });

  test("a hung preparation times out and counts as a failed attempt", async () => {
    prepareSession = () => (prepares++, new Promise<void>(() => {}));
    const p = make(true, { firstPrepareWaitMs: 20, prepareWaitMs: 20 });
    await p.fromClient(call(1, "list_pages", {}));
    expect(prepares).toBe(3);
    expect(toChild).toEqual([]);
    expect((toClient[0]!.result as any).content[0].text).toBe("Error: could not install pointer-lock emulation: timed out after 20 ms");
  });

  test("the first attempt of a session gets the longer budget for a cold Firefox launch", async () => {
    prepareSession = () => (prepares++, Bun.sleep(80));
    const p = make(true, { firstPrepareWaitMs: 2000, prepareWaitMs: 20 });
    await p.fromClient(call(1, "list_pages", {}));
    expect(prepares).toBe(1);
    expect(toChild.map((m) => m.id)).toEqual([1]);
  });

  test("later attempts in the same session keep the shorter budget", async () => {
    prepareSession = async () => {
      prepares++;
      if (prepares === 1) throw new Error("no BiDi");
      await Bun.sleep(80);
    };
    const p = make(true, { firstPrepareWaitMs: 2000, prepareWaitMs: 20 });
    await p.fromClient(call(1, "list_pages", {}));
    expect(prepares).toBe(3);
    expect((toClient[0]!.result as any).content[0].text).toBe("Error: could not install pointer-lock emulation: timed out after 20 ms");
  });

  test("a new session gets the longer budget again", async () => {
    prepareSession = () => (prepares++, Bun.sleep(80));
    const p = make(true, { firstPrepareWaitMs: 2000, prepareWaitMs: 20 });
    await p.fromClient(call(1, "list_pages", {}));
    p.sessionReset();
    await p.fromClient(call(2, "list_pages", {}));
    expect(prepares).toBe(2);
    expect(toChild.map((m) => m.id)).toEqual([1, 2]);
  });

  test("close_firefox_session success re-arms preparation", async () => {
    prepareSession = async () => void prepares++;
    const p = make();
    await p.fromClient(call(1, "close_firefox_session", {}));
    p.fromChild(reply(1, "nope", { isError: true }));
    await p.fromClient(call(2, "list_pages", {}));
    expect(prepares).toBe(1);
    await p.fromClient(call(3, "close_firefox_session", {}));
    p.fromChild(reply(3, "closed"));
    await p.fromClient(call(4, "list_pages", {}));
    expect(prepares).toBe(2);
  });

  test("restart_firefox success re-arms preparation", async () => {
    prepareSession = async () => void prepares++;
    const p = make();
    await p.fromClient(call(1, "list_pages", {}));
    await p.fromClient(call(2, "restart_firefox", {}));
    p.fromChild(reply(2, "restarted"));
    await p.fromClient(call(3, "list_pages", {}));
    expect(prepares).toBe(2);
    expect(released).toBe(0);
  });

  test("sessionReset re-arms preparation", async () => {
    prepareSession = async () => void prepares++;
    const p = make();
    await p.fromClient(call(1, "list_pages", {}));
    await p.fromClient(call(2, "list_pages", {}));
    expect(prepares).toBe(1);
    p.sessionReset();
    await p.fromClient(call(3, "list_pages", {}));
    expect(prepares).toBe(2);
  });

  test("a reset during preparation makes the waiting call wait for a second preparation", async () => {
    gate = deferred();
    const p = make();
    const first = p.fromClient(call(1, "list_pages", {}));
    await answerInternal(p);
    p.sessionReset();
    gate.resolve();
    await flush();
    expect(prepares).toBe(2);
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", "firefox-bridge-internal-2"]);
    await answerInternal(p);
    await first;
    expect(toChild.map((m) => m.id)).toEqual(["firefox-bridge-internal-1", "firefox-bridge-internal-2", 1]);
    await p.fromClient(call(2, "list_pages", {}));
    expect(prepares).toBe(2);
  });

  test("gives up after three preparations that are each overtaken by a reset", async () => {
    let p!: Proxy;
    prepareSession = async () => {
      prepares++;
      p.sessionReset();
    };
    p = make();
    await p.fromClient(call(1, "list_pages", {}));
    expect(prepares).toBe(3);
    expect(toChild).toEqual([]);
    expect((toClient[0]!.result as any).content[0].text).toBe(
      "Error: could not install pointer-lock emulation: the Firefox session was reset during preparation",
    );
  });

  test("session ending tools skip preparation so a broken session can still be closed", async () => {
    prepareSession = async () => {
      prepares++;
      throw new Error("no BiDi");
    };
    const p = make();
    await p.fromClient(call(1, "close_firefox_session", {}));
    await p.fromClient(call(2, "restart_firefox", {}));
    expect(prepares).toBe(0);
    expect(toChild.map((m) => m.id)).toEqual([1, 2]);
  });

  test("no prepareSession means no extra calls", async () => {
    prepareSession = undefined;
    const p = make();
    await p.fromClient(call(1, "list_pages", {}));
    await p.fromClient(call(2, "list_pages", {}));
    expect(toChild.map((m) => m.id)).toEqual([1, 2]);
  });

  test("a refused lock never prepares", async () => {
    lockResult = "busy";
    const p = make();
    await p.fromClient(call(1, "list_pages", {}));
    expect(prepares).toBe(0);
    expect(toChild).toEqual([]);
  });
});

describe("Proxy pointer lock backstop", () => {
  const BOTH_OFF = { "full-screen-api.pointer-lock.enabled": false, "dom.pointer-lock.enabled": false };

  test("restart_firefox always carries both prefs as false and keeps other prefs", async () => {
    const p = make();
    await p.fromClient(call(1, "restart_firefox", { startUrl: "about:blank", prefs: { "a.b": 1, "dom.pointer-lock.enabled": true } }));
    expect(toChild[0]!.params).toEqual({ name: "restart_firefox", arguments: { startUrl: "about:blank", prefs: { "a.b": 1, ...BOTH_OFF } } });
  });

  test("restart_firefox without arguments or prefs gets the prefs created", async () => {
    const p = make();
    await p.fromClient(call(1, "restart_firefox"));
    await p.fromClient(call(2, "restart_firefox", { headless: false }));
    expect(toChild[0]!.params).toEqual({ name: "restart_firefox", arguments: { prefs: BOTH_OFF } });
    expect(toChild[1]!.params).toEqual({ name: "restart_firefox", arguments: { headless: false, prefs: BOTH_OFF } });
  });

  const PROFILE_REFUSED = "Error: firefox-bridge keeps its own Firefox profile: profilePath cannot be changed";

  test("restart_firefox with another profilePath is refused", async () => {
    const p = make();
    const others = ["C:\\other", "C:\\Users\\dev\\AppData\\Local\\firefox-bridge\\profile2", "profile", "", 5, null];
    for (const [i, profilePath] of others.entries()) await p.fromClient(call(i, "restart_firefox", { profilePath }));
    expect(toChild).toEqual([]);
    expect(toClient).toEqual(others.map((_, i) => ({ jsonrpc: "2.0", id: i, result: { content: [{ type: "text", text: PROFILE_REFUSED }], isError: true } })));
  });

  test("restart_firefox with the bridge profile is allowed, in any case or WSL form", async () => {
    const p = make();
    const same = [BRIDGE_PROFILE, "c:\\users\\DEV\\appdata\\local\\FIREFOX-BRIDGE\\profile\\", "C:/Users/dev/AppData/Local/firefox-bridge/profile", "/mnt/c/Users/dev/AppData/Local/firefox-bridge/profile"];
    for (const [i, profilePath] of same.entries()) await p.fromClient(call(i, "restart_firefox", { profilePath }));
    expect(toClient).toEqual([]);
    expect(toChild.map((m) => (m.params as any).arguments)).toEqual([
      { profilePath: BRIDGE_PROFILE, prefs: BOTH_OFF },
      { profilePath: same[1], prefs: BOTH_OFF },
      { profilePath: same[2], prefs: BOTH_OFF },
      { profilePath: BRIDGE_PROFILE, prefs: BOTH_OFF },
    ]);
  });

  test("restart_firefox without profilePath is forwarded", async () => {
    const p = make();
    await p.fromClient(call(1, "restart_firefox", { startUrl: "about:blank" }));
    expect(toClient).toEqual([]);
    expect(toChild[0]!.params).toEqual({ name: "restart_firefox", arguments: { startUrl: "about:blank", prefs: BOTH_OFF } });
  });

  test("set_firefox_prefs touching either key is refused whole", async () => {
    const p = make();
    await p.fromClient(call(1, "set_firefox_prefs", { prefs: { "a.b": 1, "dom.pointer-lock.enabled": true } }));
    await p.fromClient(call(2, "set_firefox_prefs", { prefs: { "full-screen-api.pointer-lock.enabled": false } }));
    expect(toChild).toEqual([]);
    expect(toClient).toEqual([
      { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "Error: firefox-bridge keeps pointer lock disabled: dom.pointer-lock.enabled cannot be changed" }], isError: true } },
      {
        jsonrpc: "2.0",
        id: 2,
        result: { content: [{ type: "text", text: "Error: firefox-bridge keeps pointer lock disabled: full-screen-api.pointer-lock.enabled cannot be changed" }], isError: true },
      },
    ]);
  });

  test("other calls without arguments are forwarded without arguments", async () => {
    const p = make();
    await p.fromClient(call(1, "list_pages"));
    expect(toChild[0]!.params).toEqual({ name: "list_pages" });
  });

  test("set_firefox_prefs for other prefs is forwarded unchanged", async () => {
    const p = make();
    await p.fromClient(call(1, "set_firefox_prefs", { prefs: { "a.b": 1 } }));
    expect(toChild[0]!.params).toEqual({ name: "set_firefox_prefs", arguments: { prefs: { "a.b": 1 } } });
  });
});
