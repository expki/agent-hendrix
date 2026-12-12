import { beforeEach, describe, expect, test } from "bun:test";
import { POINTER_LOCK_FUNCTION, PRELOAD_MARKER, planLockedRelativeMove, preparePointerLock } from "../src/pointer-lock.ts";
import type { ToolResult } from "../src/proxy.ts";

describe("planLockedRelativeMove", () => {
  const vp = { w: 800, h: 600 };

  test("a small move is one recentre plus one moveBy", () => {
    expect(planLockedRelativeMove(10, 5, vp)).toEqual({
      recenters: 1,
      steps: [
        { type: "move", x: 400, y: 300 },
        { type: "moveBy", dx: 10, dy: 5 },
      ],
    });
  });

  test("a large move is split into equal-ish chunks that sum exactly", () => {
    const plan = planLockedRelativeMove(1000, 0, vp);
    const bys = plan.steps.filter((s) => s.type === "moveBy") as { dx: number; dy: number }[];
    expect(plan.recenters).toBe(3);
    expect(bys).toHaveLength(3);
    expect(bys.reduce((a, s) => a + s.dx, 0)).toBe(1000);
    expect(bys.every((s) => Math.abs(s.dx) <= 399 && s.dy === 0)).toBe(true);
    expect(Math.max(...bys.map((s) => s.dx)) - Math.min(...bys.map((s) => s.dx))).toBeLessThanOrEqual(1);
    expect(plan.steps.map((s) => s.type)).toEqual(["move", "moveBy", "move", "moveBy", "move", "moveBy"]);
    expect(plan.steps.filter((s) => s.type === "move").every((s: any) => s.x === 400 && s.y === 300)).toBe(true);
  });

  test("the axis that needs more chunks decides the count and both axes sum exactly", () => {
    const plan = planLockedRelativeMove(-100, 1495, vp);
    const bys = plan.steps.filter((s) => s.type === "moveBy") as { dx: number; dy: number }[];
    expect(plan.recenters).toBe(5);
    expect(bys.reduce((a, s) => a + s.dx, 0)).toBe(-100);
    expect(bys.reduce((a, s) => a + s.dy, 0)).toBe(1495);
    expect(bys.every((s) => Math.abs(s.dy) <= 299 && Math.abs(s.dx) <= 399)).toBe(true);
  });

  test("a move that is exactly at the chunk limit stays in one chunk", () => {
    expect(planLockedRelativeMove(399, -299, vp).recenters).toBe(1);
    expect(planLockedRelativeMove(400, 0, vp).recenters).toBe(2);
  });

  test("negative moves keep their sign", () => {
    expect(planLockedRelativeMove(-10, 0, vp).steps[1]).toEqual({ type: "moveBy", dx: -10, dy: 0 });
    const bys = planLockedRelativeMove(-1000, 0, vp).steps.filter((s) => s.type === "moveBy") as { dx: number }[];
    expect(bys.every((s) => s.dx < 0)).toBe(true);
  });

  test("a zero move still recentres once", () => {
    expect(planLockedRelativeMove(0, 0, vp)).toEqual({
      recenters: 1,
      steps: [
        { type: "move", x: 400, y: 300 },
        { type: "moveBy", dx: 0, dy: 0 },
      ],
    });
  });

  test("duration is copied onto every moveBy and never onto the recentre", () => {
    const plan = planLockedRelativeMove(1000, 0, vp, 50);
    for (const s of plan.steps) {
      if (s.type === "moveBy") expect(s.duration).toBe(50);
      else expect("duration" in s).toBe(false);
    }
  });

  test("odd viewport sizes use the floored centre", () => {
    expect(planLockedRelativeMove(1, 1, { w: 801, h: 601 }).steps[0]).toEqual({ type: "move", x: 400, y: 300 });
  });
});

type Listener = (e: any) => void;

class FakeTarget {
  listeners: { type: string; fn: Listener; capture: boolean }[] = [];
  dispatched: any[] = [];
  addEventListener(type: string, fn: Listener, capture?: boolean) {
    this.listeners.push({ type, fn, capture: capture === true });
  }
  dispatchEvent(e: any) {
    this.dispatched.push(e);
    return true;
  }
}

function fire(win: FakeTarget, type: string, extra: object = {}) {
  const e: any = { type, stopped: false, stopImmediatePropagation() { this.stopped = true; }, ...extra };
  for (const l of win.listeners.filter((l) => l.type === type)) {
    if (e.stopped) break;
    l.fn(e);
  }
  return e;
}

describe("POINTER_LOCK_FUNCTION", () => {
  let win: FakeTarget & Record<string, any>;
  let FakeElement: any;
  let FakeDocument: any;
  let timers: (() => void)[];
  let realRequest: number;

  const install = () => {
    new Function("window", "Element", "Document", "setTimeout", "return (" + POINTER_LOCK_FUNCTION + ")")(
      win,
      FakeElement,
      FakeDocument,
      (fn: () => void, ms: number) => {
        expect(ms).toBe(0);
        timers.push(fn);
      },
    ).call(win);
  };
  const flush = () => timers.splice(0).forEach((fn) => fn());
  const makeLockable = () => {
    const doc = new FakeDocument();
    const el = new FakeElement();
    el.ownerDocument = doc;
    return { doc, el };
  };

  beforeEach(() => {
    win = Object.assign(new FakeTarget(), {});
    timers = [];
    realRequest = 0;
    FakeElement = function () {};
    FakeElement.prototype.requestPointerLock = function () {
      realRequest++;
      return "real";
    };
    FakeDocument = function (this: any) {
      this.dispatched = [];
    };
    FakeDocument.prototype.dispatchEvent = function (e: any) {
      this.dispatched.push(e);
      return true;
    };
    FakeDocument.prototype.exitPointerLock = function () {
      realRequest += 100;
    };
    Object.defineProperty(FakeDocument.prototype, "pointerLockElement", { configurable: true, get: () => "native" });
  });

  test("marker name", () => {
    expect(PRELOAD_MARKER).toBe("__firefoxBridgePointerLock");
  });

  test("parses as a function declaration", () => {
    expect(typeof new Function("return " + POINTER_LOCK_FUNCTION)()).toBe("function");
    expect(POINTER_LOCK_FUNCTION.startsWith("function")).toBe(true);
  });

  test("defines the state object once and is idempotent", () => {
    install();
    const state = win[PRELOAD_MARKER];
    expect(state).toEqual({ el: null, suppress: null, shim: FakeElement.prototype.requestPointerLock });
    const request = FakeElement.prototype.requestPointerLock;
    const listenerCount = win.listeners.length;
    install();
    expect(win[PRELOAD_MARKER]).toBe(state);
    expect(FakeElement.prototype.requestPointerLock).toBe(request);
    expect(win.listeners.length).toBe(listenerCount);
  });

  test("requestPointerLock locks, fires pointerlockchange async and never calls the original", async () => {
    install();
    const { doc, el } = makeLockable();
    expect(doc.pointerLockElement).toBeNull();
    const result = el.requestPointerLock();
    expect(result).toBeInstanceOf(Promise);
    await result;
    expect(doc.pointerLockElement).toBe(el);
    expect(win[PRELOAD_MARKER].el).toBe(el);
    expect(doc.dispatched).toHaveLength(0);
    flush();
    expect(doc.dispatched.map((e: any) => e.type)).toEqual(["pointerlockchange"]);
    expect(realRequest).toBe(0);
  });

  test("a repeated request on the locked element fires nothing", async () => {
    install();
    const { doc, el } = makeLockable();
    el.requestPointerLock();
    flush();
    doc.dispatched.length = 0;
    const result = el.requestPointerLock();
    expect(result).toBeInstanceOf(Promise);
    await result;
    expect(timers).toHaveLength(0);
    flush();
    expect(doc.dispatched).toHaveLength(0);
    expect(doc.pointerLockElement).toBe(el);
  });

  test("requesting a different element while locked switches and fires once", () => {
    install();
    const { doc, el } = makeLockable();
    const other = new FakeElement();
    other.ownerDocument = doc;
    el.requestPointerLock();
    flush();
    doc.dispatched.length = 0;
    other.requestPointerLock();
    expect(doc.pointerLockElement).toBe(other);
    expect(timers).toHaveLength(1);
    flush();
    expect(doc.dispatched.map((e: any) => e.type)).toEqual(["pointerlockchange"]);
  });

  test("a page element sharing the marker id cannot defeat the install", () => {
    win[PRELOAD_MARKER] = { id: PRELOAD_MARKER };
    install();
    expect(FakeElement.prototype.requestPointerLock).toBe(win[PRELOAD_MARKER].shim);
    const { doc, el } = makeLockable();
    el.requestPointerLock();
    expect(doc.pointerLockElement).toBe(el);
  });

  test("an overwritten shim is reinstalled", () => {
    install();
    const first = win[PRELOAD_MARKER];
    FakeElement.prototype.requestPointerLock = () => "page";
    install();
    expect(win[PRELOAD_MARKER]).not.toBe(first);
    expect(FakeElement.prototype.requestPointerLock).toBe(win[PRELOAD_MARKER].shim);
  });

  test("exitPointerLock fires on the locked element's document, not on this", () => {
    install();
    const { doc, el } = makeLockable();
    const otherDoc = new FakeDocument();
    el.requestPointerLock();
    flush();
    doc.dispatched.length = 0;
    otherDoc.exitPointerLock();
    flush();
    expect(doc.pointerLockElement).toBeNull();
    expect(doc.dispatched.map((e: any) => e.type)).toEqual(["pointerlockchange"]);
    expect(otherDoc.dispatched).toHaveLength(0);
  });

  test("exitPointerLock clears the lock and fires pointerlockchange", () => {
    install();
    const { doc, el } = makeLockable();
    el.requestPointerLock();
    flush();
    doc.dispatched.length = 0;
    doc.exitPointerLock();
    expect(doc.pointerLockElement).toBeNull();
    expect(doc.dispatched).toHaveLength(0);
    flush();
    expect(doc.dispatched.map((e: any) => e.type)).toEqual(["pointerlockchange"]);
    expect(realRequest).toBe(0);
  });

  test("exitPointerLock without a lock does nothing", () => {
    install();
    const { doc } = makeLockable();
    doc.exitPointerLock();
    flush();
    expect(doc.dispatched).toHaveLength(0);
  });

  test("Escape releases the lock, other keys do not", () => {
    install();
    const { doc, el } = makeLockable();
    el.requestPointerLock();
    flush();
    doc.dispatched.length = 0;
    fire(win, "keydown", { key: "a" });
    expect(doc.pointerLockElement).toBe(el);
    fire(win, "keydown", { key: "Escape" });
    expect(doc.pointerLockElement).toBeNull();
    flush();
    expect(doc.dispatched.map((e: any) => e.type)).toEqual(["pointerlockchange"]);
  });

  test("Escape with no lock does nothing", () => {
    install();
    fire(win, "keydown", { key: "Escape" });
    expect(timers).toHaveLength(0);
  });

  test("the window listeners are capture phase", () => {
    install();
    expect(win.listeners.map((l) => l.type).sort()).toEqual(["keydown", "mousemove", "pointermove"]);
    expect(win.listeners.every((l) => l.capture)).toBe(true);
  });

  test("only moves within one pixel of the suppress point are stopped, to survive display scaling", () => {
    install();
    win[PRELOAD_MARKER].suppress = { x: 400, y: 300 };
    for (const type of ["mousemove", "pointermove"]) {
      for (const [clientX, clientY] of [[400, 300], [401, 299], [399, 301], [400.5, 299.5]]) {
        expect(fire(win, type, { clientX, clientY }).stopped).toBe(true);
      }
      for (const [clientX, clientY] of [[402, 300], [400, 298], [398, 301], [410, 305]]) {
        expect(fire(win, type, { clientX, clientY }).stopped).toBe(false);
      }
    }
  });

  test("nothing is stopped when suppress is null", () => {
    install();
    expect(fire(win, "mousemove", { clientX: 400, clientY: 300 }).stopped).toBe(false);
    expect(fire(win, "pointermove", { clientX: 400, clientY: 300 }).stopped).toBe(false);
    win[PRELOAD_MARKER].suppress = { x: 400, y: 300 };
    win[PRELOAD_MARKER].suppress = null;
    expect(fire(win, "mousemove", { clientX: 400, clientY: 300 }).stopped).toBe(false);
  });

  test("suppressed moves do not reach later listeners but others do", () => {
    install();
    let seen = 0;
    win.addEventListener("mousemove", () => seen++, true);
    win[PRELOAD_MARKER].suppress = { x: 1, y: 2 };
    fire(win, "mousemove", { clientX: 1, clientY: 2 });
    fire(win, "mousemove", { clientX: 5, clientY: 6 });
    expect(seen).toBe(1);
  });
});

describe("preparePointerLock", () => {
  const ok = (text: string): ToolResult => ({ content: [{ type: "text", text }] });
  const tree = (...ids: string[]) => ok("```json\n" + JSON.stringify({ contexts: ids.map((context) => ({ context, children: null })) }, null, 2) + "\n```");

  function fakeCall(answer: (method: string) => ToolResult) {
    const calls: { name: string; args: any }[] = [];
    const call = async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return answer(args.method as string);
    };
    return { call, calls };
  }

  test("adds the preload, then runs the function once per existing context", async () => {
    const { call, calls } = fakeCall((m) => (m === "browsingContext.getTree" ? tree("A", "B") : ok("```json\n{}\n```")));
    await preparePointerLock(call);
    expect(calls).toEqual([
      { name: "send_bidi_command", args: { method: "script.addPreloadScript", params: { functionDeclaration: POINTER_LOCK_FUNCTION } } },
      { name: "send_bidi_command", args: { method: "browsingContext.getTree", params: { maxDepth: 0 } } },
      { name: "send_bidi_command", args: { method: "script.callFunction", params: { functionDeclaration: POINTER_LOCK_FUNCTION, target: { context: "A" }, awaitPromise: false } } },
      { name: "send_bidi_command", args: { method: "script.callFunction", params: { functionDeclaration: POINTER_LOCK_FUNCTION, target: { context: "B" }, awaitPromise: false } } },
    ]);
  });

  test("throws the child text when the preload fails and stops there", async () => {
    const { call, calls } = fakeCall(() => ({ content: [{ type: "text", text: "Error: no session" }], isError: true }));
    await expect(preparePointerLock(call)).rejects.toThrow("Error: no session");
    expect(calls).toHaveLength(1);
  });

  test("throws the child text when a context call fails", async () => {
    const { call } = fakeCall((m) =>
      m === "browsingContext.getTree" ? tree("A") : m === "script.callFunction" ? { content: [{ type: "text", text: "Error: no such frame" }], isError: true } : ok("{}"),
    );
    await expect(preparePointerLock(call)).rejects.toThrow("Error: no such frame");
  });

  test("throws when the tree is not JSON", async () => {
    const { call } = fakeCall((m) => (m === "browsingContext.getTree" ? ok("nothing here") : ok("{}")));
    await expect(preparePointerLock(call)).rejects.toThrow(/getTree/);
  });
});
