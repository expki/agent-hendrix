import { applyOffset, buildActions, toolToSteps } from "./game-input.ts";
import type { Step } from "./game-input.ts";
import { PRELOAD_MARKER, planLockedRelativeMove, viewportCenter } from "./pointer-lock.ts";
import type { CallChild, ToolResult } from "./proxy.ts";

// Carries a child tool error text that must reach the client unchanged.
class ChildError extends Error {}

function textOf(r: ToolResult): string {
  return r.content.map((c) => c.text ?? "").join("\n");
}

async function callChecked(call: CallChild, name: string, args: Record<string, unknown>): Promise<string> {
  const r = await call(name, args);
  if (r.isError) throw new ChildError(textOf(r));
  return textOf(r);
}

function send(call: CallChild, method: string, params: Record<string, unknown>): Promise<string> {
  return callChecked(call, "send_bidi_command", { method, params });
}

async function query(call: CallChild, method: string, params: Record<string, unknown>): Promise<any> {
  return extractJson(await send(call, method, params));
}

export function extractJson(text: string): any {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Browser returned no JSON");
  return JSON.parse(text.slice(start, end + 1));
}

export async function selectedContext(call: CallChild): Promise<string> {
  const pages = await callChecked(call, "list_pages", {});
  const m = /selected: (\d+)/.exec(pages);
  if (!m) throw new Error("No page is selected. Use select_page first.");
  const index = Number(m[1]);
  const tree = await query(call, "browsingContext.getTree", { maxDepth: 0 });
  const context = tree.contexts?.[index]?.context;
  if (typeof context !== "string") throw new Error(`Selected page ${index} not found in the browser`);
  return context;
}

export async function elementOrigin(call: CallChild, context: string, selector: string): Promise<{ x: number; y: number }> {
  const expression = `(() => { const e = document.querySelector(${JSON.stringify(selector)}); if (!e) return null; const r = e.getBoundingClientRect(); return [r.left, r.top]; })()`;
  const out = await query(call, "script.evaluate", { expression, target: { context }, awaitPromise: false });
  if (out.type === "exception") throw new Error(`Selector lookup failed: ${out.exceptionDetails?.text}`);
  const value = out.result?.type === "array" ? out.result.value : null;
  if (!value) throw new Error(`No element matches "${selector}"`);
  return { x: value[0].value, y: value[1].value };
}

const LOCK_STATE = `(() => { const s = window.${PRELOAD_MARKER}; return [!!(s && s.el), innerWidth, innerHeight]; })()`;

// Returns the viewport size when the emulated pointer lock is held, otherwise null.
async function lockedViewport(call: CallChild, context: string): Promise<{ w: number; h: number } | null> {
  const out = await query(call, "script.evaluate", { expression: LOCK_STATE, target: { context }, awaitPromise: false });
  const v = out.result?.type === "array" ? out.result.value : null;
  if (!v || v[0]?.value !== true) return null;
  const [w, h] = [v[1]?.value, v[2]?.value];
  return Number.isFinite(w) && Number.isFinite(h) ? { w, h } : null;
}

async function planLocked(call: CallChild, context: string, steps: Step[]): Promise<{ steps: Step[]; center?: { x: number; y: number } }> {
  if (!steps.some((s) => s.type === "moveBy")) return { steps };
  const viewport = await lockedViewport(call, context);
  if (!viewport) return { steps };
  const planned = steps.flatMap((s) => (s.type === "moveBy" ? planLockedRelativeMove(s.dx, s.dy, viewport, s.duration).steps : [s]));
  return { steps: planned, center: viewportCenter(viewport) };
}

function setSuppress(call: CallChild, context: string, value: string): Promise<string> {
  const expression = `(() => { window.${PRELOAD_MARKER}.suppress = ${value}; })()`;
  return send(call, "script.evaluate", { expression, target: { context }, awaitPromise: false });
}

// Hides the recentre moves from the page for exactly one performActions call.
async function performSuppressed(call: CallChild, context: string, actions: object[], center: { x: number; y: number }): Promise<void> {
  await setSuppress(call, context, JSON.stringify(center));
  let failed = false;
  try {
    await send(call, "input.performActions", { context, actions });
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    try {
      await setSuppress(call, context, "null");
    } catch (e) {
      if (!failed) throw e;
    }
  }
}

export async function handleGameTool(name: string, args: Record<string, unknown>, call: CallChild): Promise<ToolResult> {
  try {
    if (name === "release_inputs") {
      const context = await selectedContext(call);
      await send(call, "input.releaseActions", { context });
    } else {
      const { steps, selector } = toolToSteps(name, args);
      const context = await selectedContext(call);
      const origin = selector === undefined ? null : await elementOrigin(call, context, selector);
      const offset = origin ? applyOffset(steps, origin.x, origin.y) : steps;
      const { steps: placed, center } = await planLocked(call, context, offset);
      const actions = buildActions(placed);
      if (center) await performSuppressed(call, context, actions, center);
      else await send(call, "input.performActions", { context, actions });
    }
    return { content: [{ type: "text", text: `Done: ${name}` }] };
  } catch (e) {
    const message = e instanceof ChildError ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}
