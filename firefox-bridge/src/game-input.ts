export type Button = "left" | "middle" | "right";

export type Step =
  | { type: "move"; x: number; y: number; duration?: number }
  | { type: "moveBy"; dx: number; dy: number; duration?: number }
  | { type: "down"; button?: Button }
  | { type: "up"; button?: Button }
  | { type: "click"; x?: number; y?: number; button?: Button; count?: number }
  | { type: "wheel"; x: number; y: number; dx: number; dy: number }
  | { type: "keyDown"; key: string }
  | { type: "keyUp"; key: string }
  | { type: "pause"; ms: number };

const BUTTONS: Record<Button, number> = { left: 0, middle: 1, right: 2 };

export const KEY_CODES: Record<string, string> = {
  cancel: "",
  help: "",
  backspace: "",
  tab: "",
  clear: "",
  return: "",
  enter: "",
  numpadenter: "",
  shift: "",
  control: "",
  ctrl: "",
  alt: "",
  pause: "",
  escape: "",
  esc: "",
  space: "",
  pageup: "",
  pagedown: "",
  end: "",
  home: "",
  arrowleft: "",
  left: "",
  arrowup: "",
  up: "",
  arrowright: "",
  right: "",
  arrowdown: "",
  down: "",
  insert: "",
  delete: "",
  semicolon: "",
  equals: "",
  multiply: "",
  add: "",
  separator: "",
  subtract: "",
  decimal: "",
  divide: "",
  meta: "",
};
for (let i = 0; i <= 9; i++) KEY_CODES[`numpad${i}`] = String.fromCharCode(0xe01a + i);
for (let i = 1; i <= 12; i++) KEY_CODES[`f${i}`] = String.fromCharCode(0xe031 + i - 1);

export function resolveKey(name: string): string {
  if ([...name].length === 1) return name;
  const lower = name.toLowerCase();
  if (!Object.hasOwn(KEY_CODES, lower)) throw new Error(`Unknown key "${name}"`);
  return KEY_CODES[lower]!;
}

const NOTE =
  " Coordinates are CSS pixels, relative to the viewport, or to the top-left of selector when given. Held keys and buttons persist across calls until released.";

const num = { type: "number" };
const str = { type: "string" };
const button = { type: "string", enum: ["left", "middle", "right"] };
const selector = { ...str, description: "CSS selector whose top-left corner is the coordinate origin" };
const duration = { ...num, description: "Move duration in milliseconds" };
const stepTypes = ["move", "moveBy", "down", "up", "click", "wheel", "keyDown", "keyUp", "pause"];

function tool(name: string, description: string, properties: Record<string, object>, required: string[] = []) {
  return { name, description: description + NOTE, inputSchema: { type: "object", properties, required } };
}

export const GAME_TOOLS: { name: string; description: string; inputSchema: object }[] = [
  tool("mouse_move", "Move the mouse to a position.", { x: num, y: num, selector, duration }, ["x", "y"]),
  tool("mouse_move_relative", "Move the mouse by an offset, which gives pointer lock style movement.", { dx: num, dy: num, duration }, ["dx", "dy"]),
  tool("mouse_down", "Press and hold a mouse button.", { button }),
  tool("mouse_up", "Release a mouse button.", { button }),
  tool("mouse_click", "Click the mouse, at a position when given.", { x: num, y: num, selector, button, count: num }),
  tool("mouse_wheel", "Scroll the mouse wheel at a position.", { x: num, y: num, dx: num, dy: num, selector }, ["x", "y", "dx", "dy"]),
  tool("key_down", "Press and hold a key.", { key: str }, ["key"]),
  tool("key_up", "Release a held key.", { key: str }, ["key"]),
  tool("key_hold", "Hold a key for a number of milliseconds then release it.", { key: str, ms: num }, ["key", "ms"]),
  tool(
    "input_sequence",
    "Run a timed sequence of mouse and key steps in order.",
    {
      steps: {
        type: "array",
        items: {
          type: "object",
          properties: {
            type: { type: "string", enum: stepTypes },
            x: num, y: num, dx: num, dy: num, duration, button, count: num, key: str, ms: num,
          },
          required: ["type"],
        },
      },
      selector,
    },
    ["steps"],
  ),
  tool("release_inputs", "Release every held key and mouse button.", {}),
];

export const GAME_TOOL_NAMES = new Set(GAME_TOOLS.map((t) => t.name));

function finite(raw: Record<string, any>, field: string): number {
  const v = raw[field];
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${field} must be a finite number`);
  return v;
}

function nonNegative(raw: Record<string, any>, field: string): number {
  const v = finite(raw, field);
  if (v < 0) throw new Error(`${field} must not be negative`);
  return v;
}

function optionalDuration(raw: Record<string, any>): { duration?: number } {
  return raw.duration === undefined ? {} : { duration: nonNegative(raw, "duration") };
}

function optionalButton(raw: Record<string, any>): { button?: Button } {
  const b = raw.button;
  if (b === undefined) return {};
  if (typeof b !== "string" || !Object.hasOwn(BUTTONS, b)) throw new Error(`Unknown button "${b}"`);
  return { button: b as Button };
}

function normalizeStep(raw: Record<string, any> | null | undefined): Step {
  const type = raw?.type;
  if (raw == null) throw new Error(`Unknown step type "${type}"`);
  switch (type) {
    case "move":
      return { type, x: finite(raw, "x"), y: finite(raw, "y"), ...optionalDuration(raw) };
    case "moveBy":
      return { type, dx: finite(raw, "dx"), dy: finite(raw, "dy"), ...optionalDuration(raw) };
    case "down": case "up":
      return { type, ...optionalButton(raw) };
    case "click": {
      const step: Extract<Step, { type: "click" }> = { type, ...optionalButton(raw) };
      if (raw.x !== undefined) step.x = finite(raw, "x");
      if (raw.y !== undefined) step.y = finite(raw, "y");
      if ((step.x === undefined) !== (step.y === undefined)) throw new Error("Give both x and y, or neither");
      if (raw.count !== undefined) {
        if (!Number.isInteger(raw.count) || raw.count < 1) throw new Error("count must be a positive integer");
        step.count = raw.count;
      }
      return step;
    }
    case "wheel":
      return { type, x: finite(raw, "x"), y: finite(raw, "y"), dx: finite(raw, "dx"), dy: finite(raw, "dy") };
    case "keyDown": case "keyUp":
      return { type, key: resolveKey(raw.key) };
    case "pause":
      return { type, ms: nonNegative(raw, "ms") };
    default:
      throw new Error(`Unknown step type "${type}"`);
  }
}

export function toolToSteps(name: string, args: Record<string, any>): { steps: Step[]; selector?: string } {
  const out = (steps: Step[]) => (args.selector === undefined ? { steps } : { steps, selector: args.selector as string });
  const one = (raw: Record<string, any>) => out([normalizeStep(raw)]);
  switch (name) {
    case "mouse_move":
      return one({ type: "move", x: args.x, y: args.y, duration: args.duration });
    case "mouse_move_relative":
      return one({ type: "moveBy", dx: args.dx, dy: args.dy, duration: args.duration });
    case "mouse_down":
      return one({ type: "down", button: args.button ?? "left" });
    case "mouse_up":
      return one({ type: "up", button: args.button ?? "left" });
    case "mouse_click":
      return one({ type: "click", x: args.x, y: args.y, button: args.button ?? "left", count: args.count ?? 1 });
    case "mouse_wheel":
      return one({ type: "wheel", x: args.x, y: args.y, dx: args.dx, dy: args.dy });
    case "key_down":
      return one({ type: "keyDown", key: args.key });
    case "key_up":
      return one({ type: "keyUp", key: args.key });
    case "key_hold": {
      const [down, pause, up] = [{ type: "keyDown", key: args.key }, { type: "pause", ms: args.ms }, { type: "keyUp", key: args.key }];
      return out([normalizeStep(down), normalizeStep(pause), normalizeStep(up)]);
    }
    case "input_sequence":
      if (!Array.isArray(args.steps)) throw new Error("input_sequence needs a steps array");
      return out(args.steps.map(normalizeStep));
    default:
      throw new Error(`Unknown game tool "${name}"`);
  }
}

export function applyOffset(steps: Step[], ox: number, oy: number): Step[] {
  return steps.map((s) => {
    if (s.type === "move" || s.type === "wheel") return { ...s, x: s.x + ox, y: s.y + oy };
    if (s.type === "click" && s.x !== undefined) return { ...s, x: s.x + ox, y: s.y === undefined ? s.y : s.y + oy };
    return s;
  });
}

type Tick = { pointer?: object; key?: object; wheel?: object };

function withDuration<T extends object>(action: T, duration: number | undefined): T {
  return duration === undefined ? action : { ...action, duration };
}

const PAUSE = { type: "pause", duration: 0 };

function stepTicks(s: Step): Tick[] {
  switch (s.type) {
    case "move":
      return [{ pointer: withDuration({ type: "pointerMove", x: Math.round(s.x), y: Math.round(s.y) }, s.duration) }];
    case "moveBy":
      return [{ pointer: withDuration({ type: "pointerMove", x: Math.round(s.dx), y: Math.round(s.dy), origin: "pointer" }, s.duration) }];
    case "down":
      return [{ pointer: { type: "pointerDown", button: BUTTONS[s.button ?? "left"] } }];
    case "up":
      return [{ pointer: { type: "pointerUp", button: BUTTONS[s.button ?? "left"] } }];
    case "click": {
      const b = BUTTONS[s.button ?? "left"];
      const ticks: Tick[] = [];
      if (s.x !== undefined && s.y !== undefined) ticks.push({ pointer: { type: "pointerMove", x: Math.round(s.x), y: Math.round(s.y) } });
      for (let i = 0; i < (s.count ?? 1); i++) {
        ticks.push({ pointer: { type: "pointerDown", button: b } }, { pointer: { type: "pointerUp", button: b } });
      }
      return ticks;
    }
    case "wheel":
      return [{ wheel: { type: "scroll", x: Math.round(s.x), y: Math.round(s.y), deltaX: s.dx, deltaY: s.dy } }];
    case "keyDown":
      return [{ key: { type: "keyDown", value: s.key } }];
    case "keyUp":
      return [{ key: { type: "keyUp", value: s.key } }];
    case "pause":
      return [{ key: { type: "pause", duration: s.ms } }];
  }
}

export function buildActions(steps: Step[]): object[] {
  const ticks = steps.flatMap(stepTicks);
  const sources = [
    { type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" }, actions: ticks.map((t) => t.pointer ?? PAUSE) },
    { type: "key", id: "fb-keys", actions: ticks.map((t) => t.key ?? PAUSE) },
    { type: "wheel", id: "fb-wheel", actions: ticks.map((t) => t.wheel ?? PAUSE) },
  ];
  const live = sources.filter((s) => s.actions.some((a: any) => a.type !== "pause" || a.duration > 0));
  return live.length > 0 ? live : [sources[1]!];
}
