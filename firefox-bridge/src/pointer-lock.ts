import type { Step } from "./game-input.ts";
import type { CallChild } from "./proxy.ts";

export const PRELOAD_MARKER = "__firefoxBridgePointerLock";

// Runs in the page before its own scripts and only touches window, Element, Document, Event, Promise and setTimeout.
export const POINTER_LOCK_FUNCTION = `function () {
  var prev = window[${JSON.stringify(PRELOAD_MARKER)}];
  if (prev && prev.shim && prev.shim === Element.prototype.requestPointerLock) return;
  var s = { el: null, suppress: null, shim: null };
  window[${JSON.stringify(PRELOAD_MARKER)}] = s;
  function queueChange(doc) {
    setTimeout(function () { doc.dispatchEvent(new Event("pointerlockchange", { bubbles: true })); }, 0);
  }
  function release() {
    if (!s.el) return;
    var doc = s.el.ownerDocument;
    s.el = null;
    queueChange(doc);
  }
  s.shim = function () {
    if (s.el === this) return Promise.resolve();
    s.el = this;
    queueChange(this.ownerDocument);
    return Promise.resolve();
  };
  Element.prototype.requestPointerLock = s.shim;
  Object.defineProperty(Document.prototype, "pointerLockElement", {
    configurable: true,
    get: function () { return s.el; },
  });
  Document.prototype.exitPointerLock = function () { release(); };
  window.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && s.el) release();
  }, true);
  ["mousemove", "pointermove"].forEach(function (type) {
    window.addEventListener(type, function (e) {
      if (!s.suppress) return;
      var dx = e.clientX - s.suppress.x;
      var dy = e.clientY - s.suppress.y;
      // Display scaling can round the recentre point by a pixel.
      if (dx >= -1 && dx <= 1 && dy >= -1 && dy <= 1) e.stopImmediatePropagation();
    }, true);
  });
}`;

export function viewportCenter(viewport: { w: number; h: number }): { x: number; y: number } {
  return { x: Math.floor(viewport.w / 2), y: Math.floor(viewport.h / 2) };
}

export interface RelativePlan {
  recenters: number;
  steps: Step[];
}

// Splits total into n integer parts that differ by at most 1 and sum exactly.
function spread(total: number, n: number, i: number): number {
  const base = Math.floor(Math.abs(total) / n);
  const extra = i < Math.abs(total) % n ? 1 : 0;
  return (Math.sign(total) * (base + extra)) || 0;
}

export function planLockedRelativeMove(
  dx: number,
  dy: number,
  viewport: { w: number; h: number },
  duration?: number,
): RelativePlan {
  const { x: cx, y: cy } = viewportCenter(viewport);
  const rx = Math.round(dx);
  const ry = Math.round(dy);
  const n = Math.max(Math.ceil(Math.abs(rx) / Math.max(cx - 1, 1)), Math.ceil(Math.abs(ry) / Math.max(cy - 1, 1)), 1);
  const steps: Step[] = [];
  for (let i = 0; i < n; i++) {
    steps.push({ type: "move", x: cx, y: cy });
    const by: Step = { type: "moveBy", dx: spread(rx, n, i), dy: spread(ry, n, i) };
    if (duration !== undefined) by.duration = duration;
    steps.push(by);
  }
  return { recenters: n, steps };
}

async function bidi(call: CallChild, method: string, params: Record<string, unknown>): Promise<string> {
  const r = await call("send_bidi_command", { method, params });
  const text = r.content.map((c) => c.text ?? "").join("\n");
  if (r.isError) throw new Error(text);
  return text;
}

// Installs the fake for future documents and runs it once in every open tab.
export async function preparePointerLock(call: CallChild): Promise<void> {
  await bidi(call, "script.addPreloadScript", { functionDeclaration: POINTER_LOCK_FUNCTION });
  const text = await bidi(call, "browsingContext.getTree", { maxDepth: 0 });
  const json = /```json\n([\s\S]*)\n```/.exec(text);
  if (!json) throw new Error(`browsingContext.getTree returned no JSON: ${text}`);
  const contexts: unknown[] = JSON.parse(json[1]!).contexts ?? [];
  for (const c of contexts) {
    const context = (c as { context?: unknown }).context;
    if (typeof context !== "string") continue;
    await bidi(call, "script.callFunction", { functionDeclaration: POINTER_LOCK_FUNCTION, target: { context }, awaitPromise: false });
  }
}
