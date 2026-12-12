import { beforeEach, describe, expect, test } from "bun:test";
import { handleGameTool } from "../src/game-tools.ts";
import type { CallChild, ToolResult } from "../src/proxy.ts";

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] });
const fenced = (v: unknown) => text("```json\n" + JSON.stringify(v, null, 2) + "\n```");

let calls: { name: string; args: any }[];
let listPages: ToolResult;
let evaluate: ToolResult;
let perform: ToolResult;
let getTree: ToolResult;

const call: CallChild = async (name, args) => {
  calls.push({ name, args });
  if (name === "list_pages") return listPages;
  const method = (args as any).method;
  if (method === "browsingContext.getTree") return getTree;
  if (method === "script.evaluate") return evaluate;
  return perform;
};

const bidi = (method: string) => calls.find((c) => c.args.method === method);

beforeEach(() => {
  calls = [];
  listPages = text("2 pages (selected: 1)\n [0] A (http://a)\n>[1] B (http://b)");
  getTree = fenced({ contexts: [{ context: "ctx-a" }, { context: "ctx-b" }] });
  evaluate = fenced({ result: { type: "array", value: [{ type: "number", value: 8 }, { type: "number", value: 16 }] } });
  perform = fenced({});
});

describe("handleGameTool", () => {
  test("targets the selected tab", async () => {
    const r = await handleGameTool("mouse_click", { x: 2, y: 4 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Done: mouse_click" }] });
    const p = bidi("input.performActions")!;
    expect(p.name).toBe("send_bidi_command");
    expect(p.args.params.context).toBe("ctx-b");
    expect(p.args.params.actions[0].actions[0]).toMatchObject({ type: "pointerMove", x: 2, y: 4 });
    expect(bidi("script.evaluate")).toBeUndefined();
  });

  test("offsets by the selector origin", async () => {
    await handleGameTool("mouse_click", { x: 2, y: 4, selector: "#c" }, call);
    const ev = bidi("script.evaluate")!;
    expect(ev.args.params.target).toEqual({ context: "ctx-b" });
    expect(ev.args.params.awaitPromise).toBe(false);
    expect(ev.args.params.expression).toContain(JSON.stringify("#c"));
    expect(bidi("input.performActions")!.args.params.actions[0].actions[0]).toMatchObject({ x: 10, y: 20 });
  });

  test("release_inputs sends input.releaseActions", async () => {
    const r = await handleGameTool("release_inputs", {}, call);
    expect(r.content[0]!.text).toBe("Done: release_inputs");
    expect(bidi("input.releaseActions")!.args.params).toEqual({ context: "ctx-b" });
  });

  test("missing element is an isError result", async () => {
    evaluate = fenced({ result: { type: "null" } });
    const r = await handleGameTool("mouse_click", { x: 2, y: 4, selector: "#c" }, call);
    expect(r).toEqual({ content: [{ type: "text", text: 'Error: No element matches "#c"' }], isError: true });
    expect(bidi("input.performActions")).toBeUndefined();
  });

  test("child error is passed through as isError", async () => {
    perform = { isError: true, content: [{ type: "text", text: "Error: move target out of bounds" }] };
    const r = await handleGameTool("mouse_click", { x: 2, y: 4 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: move target out of bounds" }], isError: true });
  });

  test("privileged selection is a clear error", async () => {
    listPages = text("(selected: privileged context)");
    const r = await handleGameTool("mouse_click", { x: 2, y: 4 }, call);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toBe("Error: No page is selected. Use select_page first.");
  });

  test("bad arguments fail before any child call", async () => {
    const r = await handleGameTool("key_down", { key: "nokey" }, call);
    expect(r.isError).toBe(true);
    expect(r.content[0]!.text).toStartWith("Error: ");
    expect(calls).toHaveLength(0);
  });

  test("list_pages error is passed through and stops", async () => {
    listPages = { isError: true, content: [{ type: "text", text: "Error: no browser" }] };
    const r = await handleGameTool("mouse_click", { x: 1, y: 1 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: no browser" }], isError: true });
    expect(calls).toHaveLength(1);
  });

  test("getTree and evaluate errors are passed through", async () => {
    getTree = { isError: true, content: [{ type: "text", text: "Error: tree boom" }] };
    expect((await handleGameTool("mouse_click", { x: 1, y: 1 }, call)).content[0]!.text).toBe("Error: tree boom");
    getTree = fenced({ contexts: [{ context: "ctx-a" }, { context: "ctx-b" }] });
    evaluate = { isError: true, content: [{ type: "text", text: "Error: eval boom" }] };
    const r = await handleGameTool("mouse_click", { x: 1, y: 1, selector: "#c" }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: eval boom" }], isError: true });
  });

  test("selected index outside the tree is an error", async () => {
    listPages = text("3 pages (selected: 5)");
    const r = await handleGameTool("mouse_click", { x: 1, y: 1 }, call);
    expect(r.content[0]!.text).toBe("Error: Selected page 5 not found in the browser");
    expect(r.isError).toBe(true);
  });

  test("evaluate exception becomes a selector lookup error", async () => {
    evaluate = fenced({ type: "exception", exceptionDetails: { text: "SyntaxError: bad selector" } });
    const r = await handleGameTool("mouse_click", { x: 1, y: 1, selector: "!!" }, call);
    expect(r.content[0]!.text).toBe("Error: Selector lookup failed: SyntaxError: bad selector");
    expect(r.isError).toBe(true);
  });
});

describe("locked relative moves", () => {
  const lockState = (locked: boolean, w = 800, h = 600) =>
    fenced({
      result: {
        type: "array",
        value: [{ type: "boolean", value: locked }, { type: "number", value: w }, { type: "number", value: h }],
      },
    });
  const evals = () => calls.filter((c) => c.args.method === "script.evaluate");
  const suppressEvals = () => evals().filter((c) => c.args.params.expression.includes(".suppress ="));
  const pointerActions = () => bidi("input.performActions")!.args.params.actions[0].actions;
  const order = () =>
    calls.map((c) => (c.args.method === "script.evaluate" ? c.args.params.expression : c.args.method)).filter(Boolean);

  beforeEach(() => {
    evaluate = lockState(true);
  });

  test("mouse_move_relative while locked sets suppression, recentres, moves, then clears", async () => {
    const r = await handleGameTool("mouse_move_relative", { dx: 10, dy: 5 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Done: mouse_move_relative" }] });
    const [state, set, clear] = evals();
    expect(state!.args.params).toEqual({
      expression:
        "(() => { const s = window.__firefoxBridgePointerLock; return [!!(s && s.el), innerWidth, innerHeight]; })()",
      target: { context: "ctx-b" },
      awaitPromise: false,
    });
    expect(set!.args.params.target).toEqual({ context: "ctx-b" });
    expect(set!.args.params.awaitPromise).toBe(false);
    expect(set!.args.params.expression).toBe('(() => { window.__firefoxBridgePointerLock.suppress = {"x":400,"y":300}; })()');
    expect(clear!.args.params.expression).toBe("(() => { window.__firefoxBridgePointerLock.suppress = null; })()");
    expect(evals()).toHaveLength(3);
    expect(pointerActions()).toEqual([
      { type: "pointerMove", x: 400, y: 300 },
      { type: "pointerMove", x: 10, y: 5, origin: "pointer" },
    ]);
    const o = order();
    expect(o.indexOf("input.performActions")).toBe(o.length - 2);
    expect(o[o.length - 3]).toContain('suppress = {"x":400,"y":300}');
    expect(o[o.length - 1]).toContain("suppress = null");
  });

  test("a large locked move is chunked under one suppression window", async () => {
    await handleGameTool("mouse_move_relative", { dx: 1000, dy: 0, duration: 20 }, call);
    expect(suppressEvals()).toHaveLength(2);
    const moves = pointerActions().filter((a: any) => a.type === "pointerMove");
    expect(moves).toHaveLength(6);
    expect(moves.filter((a: any) => a.origin === "pointer").every((a: any) => a.duration === 20)).toBe(true);
  });

  test("the viewport size comes from the page", async () => {
    evaluate = lockState(true, 1000, 400);
    await handleGameTool("mouse_move_relative", { dx: 1, dy: 1 }, call);
    expect(pointerActions()[0]).toMatchObject({ x: 500, y: 200 });
    expect(suppressEvals()[0]!.args.params.expression).toContain('{"x":500,"y":200}');
  });

  test("not locked leaves the actions unchanged and makes no suppress call", async () => {
    evaluate = lockState(false);
    await handleGameTool("mouse_move_relative", { dx: 10, dy: 5 }, call);
    expect(evals()).toHaveLength(1);
    expect(suppressEvals()).toHaveLength(0);
    expect(pointerActions()).toEqual([{ type: "pointerMove", x: 10, y: 5, origin: "pointer" }]);
  });

  test("suppression is cleared when performActions returns isError and the error is kept", async () => {
    perform = { isError: true, content: [{ type: "text", text: "Error: move target out of bounds" }] };
    const r = await handleGameTool("mouse_move_relative", { dx: 10, dy: 5 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: move target out of bounds" }], isError: true });
    const o = order();
    expect(o[o.length - 2]).toBe("input.performActions");
    expect(o[o.length - 1]).toContain("suppress = null");
  });

  test("a failing reset does not replace the performActions error", async () => {
    perform = { isError: true, content: [{ type: "text", text: "Error: move target out of bounds" }] };
    const failingReset: CallChild = async (name, args) => {
      if ((args as any).params?.expression?.includes("suppress = null")) throw new Error("reset boom");
      return call(name, args);
    };
    const r = await handleGameTool("mouse_move_relative", { dx: 10, dy: 5 }, failingReset);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: move target out of bounds" }], isError: true });
  });

  test("a failing reset after a successful move is reported", async () => {
    const failingReset: CallChild = async (name, args) => {
      if ((args as any).params?.expression?.includes("suppress = null")) throw new Error("reset boom");
      return call(name, args);
    };
    const r = await handleGameTool("mouse_move_relative", { dx: 10, dy: 5 }, failingReset);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: reset boom" }], isError: true });
  });

  test("input_sequence replaces moveBy steps while locked under a single suppression window", async () => {
    await handleGameTool(
      "input_sequence",
      {
        steps: [
          { type: "move", x: 50, y: 60 },
          { type: "moveBy", dx: 3, dy: 4 },
          { type: "click" },
          { type: "moveBy", dx: -2, dy: 1 },
        ],
      },
      call,
    );
    expect(suppressEvals()).toHaveLength(2);
    expect(bidi("input.performActions")).toBeDefined();
    const moves = pointerActions().filter((a: any) => a.type === "pointerMove");
    expect(moves).toEqual([
      { type: "pointerMove", x: 50, y: 60 },
      { type: "pointerMove", x: 400, y: 300 },
      { type: "pointerMove", x: 3, y: 4, origin: "pointer" },
      { type: "pointerMove", x: 400, y: 300 },
      { type: "pointerMove", x: -2, y: 1, origin: "pointer" },
    ]);
  });

  test("a selector offset applies to move steps but not to the recentre", async () => {
    const original = call;
    const withOrigin: CallChild = async (name, args) => {
      const expression = (args as any).params?.expression as string | undefined;
      if (expression?.includes("querySelector")) {
        calls.push({ name, args });
        return fenced({ result: { type: "array", value: [{ type: "number", value: 10 }, { type: "number", value: 20 }] } });
      }
      return original(name, args);
    };
    await handleGameTool(
      "input_sequence",
      { selector: "#c", steps: [{ type: "move", x: 1, y: 2 }, { type: "moveBy", dx: 3, dy: 4 }] },
      withOrigin,
    );
    expect(pointerActions().filter((a: any) => a.type === "pointerMove")).toEqual([
      { type: "pointerMove", x: 11, y: 22 },
      { type: "pointerMove", x: 400, y: 300 },
      { type: "pointerMove", x: 3, y: 4, origin: "pointer" },
    ]);
  });

  test("input_sequence without moveBy makes no lock queries", async () => {
    await handleGameTool("input_sequence", { steps: [{ type: "move", x: 1, y: 2 }, { type: "click" }] }, call);
    expect(evals()).toHaveLength(0);
  });

  test("other tools make no lock queries", async () => {
    for (const [name, args] of [
      ["mouse_move", { x: 1, y: 2 }],
      ["mouse_click", { x: 1, y: 2 }],
      ["mouse_down", {}],
      ["key_hold", { key: "w", ms: 5 }],
      ["mouse_wheel", { x: 1, y: 2, dx: 0, dy: 3 }],
    ] as const) {
      calls = [];
      await handleGameTool(name, args, call);
      expect(evals()).toHaveLength(0);
    }
  });

  test("lock query errors are passed through and stop the move", async () => {
    evaluate = { isError: true, content: [{ type: "text", text: "Error: eval boom" }] };
    const r = await handleGameTool("mouse_move_relative", { dx: 1, dy: 1 }, call);
    expect(r).toEqual({ content: [{ type: "text", text: "Error: eval boom" }], isError: true });
    expect(bidi("input.performActions")).toBeUndefined();
  });

  test("an unreadable lock result counts as not locked", async () => {
    evaluate = fenced({ type: "exception", exceptionDetails: { text: "boom" } });
    await handleGameTool("mouse_move_relative", { dx: 1, dy: 1 }, call);
    expect(evals()).toHaveLength(1);
    expect(pointerActions()).toEqual([{ type: "pointerMove", x: 1, y: 1, origin: "pointer" }]);
  });
});
