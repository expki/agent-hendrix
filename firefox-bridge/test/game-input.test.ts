import { describe, expect, test } from "bun:test";
import { GAME_TOOLS, GAME_TOOL_NAMES, KEY_CODES, applyOffset, buildActions, resolveKey, toolToSteps } from "../src/game-input.ts";

describe("resolveKey", () => {
  test("maps names ignoring case and passes single characters through", () => {
    expect(resolveKey("Enter")).toBe("");
    expect(resolveKey("NumpadEnter")).toBe("");
    expect(resolveKey("Shift")).toBe("");
    expect(resolveKey("w")).toBe("w");
    expect(resolveKey("F12")).toBe("");
    expect(resolveKey("Numpad9")).toBe("");
  });

  test("throws on unknown names", () => {
    expect(() => resolveKey("bogus")).toThrow('Unknown key "bogus"');
  });

  test("rejects inherited object property names", () => {
    for (const n of ["constructor", "__proto__", "toString"]) expect(() => resolveKey(n)).toThrow(`Unknown key "${n}"`);
  });

  test("table keys are lowercase", () => {
    for (const k of Object.keys(KEY_CODES)) expect(k).toBe(k.toLowerCase());
  });
});

describe("buildActions", () => {
  test("a lone keyDown yields only the key source", () => {
    expect(buildActions([{ type: "keyDown", key: "w" }])).toEqual([{ type: "key", id: "fb-keys", actions: [{ type: "keyDown", value: "w" }] }]);
  });

  test("click rounds coordinates and emits move, down, up", () => {
    expect(buildActions([{ type: "click", x: 50.4, y: 60 }])).toEqual([
      {
        type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
        actions: [{ type: "pointerMove", x: 50, y: 60 }, { type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }],
      },
    ]);
  });

  test("click without coordinates repeats count times with the given button", () => {
    expect(buildActions([{ type: "click", button: "right", count: 2 }])).toEqual([
      {
        type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
        actions: [
          { type: "pointerDown", button: 2 }, { type: "pointerUp", button: 2 },
          { type: "pointerDown", button: 2 }, { type: "pointerUp", button: 2 },
        ],
      },
    ]);
  });

  test("steps interleave across sources in order", () => {
    expect(buildActions([{ type: "keyDown", key: "w" }, { type: "moveBy", dx: 10, dy: 5 }, { type: "keyUp", key: "w" }])).toEqual([
      {
        type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
        actions: [{ type: "pause", duration: 0 }, { type: "pointerMove", x: 10, y: 5, origin: "pointer" }, { type: "pause", duration: 0 }],
      },
      { type: "key", id: "fb-keys", actions: [{ type: "keyDown", value: "w" }, { type: "pause", duration: 0 }, { type: "keyUp", value: "w" }] },
    ]);
  });

  test("a timed pause keeps the key source and duration is copied onto moves", () => {
    expect(buildActions([{ type: "move", x: 1.6, y: 2, duration: 100 }, { type: "pause", ms: 250 }, { type: "down", button: "middle" }])).toEqual([
      {
        type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
        actions: [{ type: "pointerMove", x: 2, y: 2, duration: 100 }, { type: "pause", duration: 0 }, { type: "pointerDown", button: 1 }],
      },
      { type: "key", id: "fb-keys", actions: [{ type: "pause", duration: 0 }, { type: "pause", duration: 250 }, { type: "pause", duration: 0 }] },
    ]);
  });

  test("wheel becomes a scroll in the wheel source", () => {
    expect(buildActions([{ type: "wheel", x: 10.2, y: 20, dx: 0, dy: 120 }])).toEqual([
      { type: "wheel", id: "fb-wheel", actions: [{ type: "scroll", x: 10, y: 20, deltaX: 0, deltaY: 120 }] },
    ]);
  });

  test("a timed pause survives in a mouse only sequence", () => {
    expect(buildActions([{ type: "move", x: 1, y: 1 }, { type: "pause", ms: 250 }, { type: "move", x: 2, y: 2 }])).toEqual([
      {
        type: "pointer", id: "fb-mouse", parameters: { pointerType: "mouse" },
        actions: [{ type: "pointerMove", x: 1, y: 1 }, { type: "pause", duration: 0 }, { type: "pointerMove", x: 2, y: 2 }],
      },
      { type: "key", id: "fb-keys", actions: [{ type: "pause", duration: 0 }, { type: "pause", duration: 250 }, { type: "pause", duration: 0 }] },
    ]);
  });

  test("sources are ordered pointer, key, wheel", () => {
    const out = buildActions([{ type: "wheel", x: 0, y: 0, dx: 0, dy: 1 }, { type: "keyDown", key: "a" }, { type: "up" }]);
    expect(out.map((s: any) => s.id)).toEqual(["fb-mouse", "fb-keys", "fb-wheel"]);
  });

  test("an all-pause input keeps the key source", () => {
    expect(buildActions([{ type: "pause", ms: 5 }])).toEqual([{ type: "key", id: "fb-keys", actions: [{ type: "pause", duration: 5 }] }]);
    expect(buildActions([])).toEqual([{ type: "key", id: "fb-keys", actions: [] }]);
  });
});

describe("toolToSteps", () => {
  test("key_hold presses, waits and releases", () => {
    expect(toolToSteps("key_hold", { key: "Shift", ms: 500 }).steps).toEqual([
      { type: "keyDown", key: "" }, { type: "pause", ms: 500 }, { type: "keyUp", key: "" },
    ]);
  });

  test("mouse_click carries defaults and the selector", () => {
    expect(toolToSteps("mouse_click", { x: 5, y: 6, selector: "#c", button: "right" })).toEqual({
      steps: [{ type: "click", x: 5, y: 6, button: "right", count: 1 }],
      selector: "#c",
    });
    expect(toolToSteps("mouse_click", {})).toEqual({ steps: [{ type: "click", button: "left", count: 1 }] });
  });

  test("mouse_click rejects a lone x or y", () => {
    expect(() => toolToSteps("mouse_click", { x: 1 })).toThrow("Give both x and y, or neither");
    expect(() => toolToSteps("mouse_click", { y: 1 })).toThrow("Give both x and y, or neither");
  });

  test("mouse_move includes duration only when given", () => {
    expect(toolToSteps("mouse_move", { x: 1, y: 2 }).steps).toEqual([{ type: "move", x: 1, y: 2 }]);
    expect(toolToSteps("mouse_move", { x: 1, y: 2, duration: 50 }).steps).toEqual([{ type: "move", x: 1, y: 2, duration: 50 }]);
  });

  test("simple tools map to single steps", () => {
    expect(toolToSteps("mouse_move_relative", { dx: 3, dy: -4 }).steps).toEqual([{ type: "moveBy", dx: 3, dy: -4 }]);
    expect(toolToSteps("mouse_down", { button: "middle" }).steps).toEqual([{ type: "down", button: "middle" }]);
    expect(toolToSteps("mouse_up", {}).steps).toEqual([{ type: "up", button: "left" }]);
    expect(toolToSteps("mouse_wheel", { x: 1, y: 2, dx: 3, dy: 4 }).steps).toEqual([{ type: "wheel", x: 1, y: 2, dx: 3, dy: 4 }]);
    expect(toolToSteps("key_down", { key: "Space" }).steps).toEqual([{ type: "keyDown", key: "" }]);
    expect(toolToSteps("key_up", { key: "a" }).steps).toEqual([{ type: "keyUp", key: "a" }]);
  });

  test("input_sequence resolves keys and keeps the selector", () => {
    expect(
      toolToSteps("input_sequence", {
        selector: "canvas",
        steps: [{ type: "keyDown", key: "Enter" }, { type: "pause", ms: 10 }, { type: "move", x: 1, y: 2 }],
      }),
    ).toEqual({
      steps: [{ type: "keyDown", key: "" }, { type: "pause", ms: 10 }, { type: "move", x: 1, y: 2 }],
      selector: "canvas",
    });
  });

  test("input_sequence needs a steps array", () => {
    for (const steps of [undefined, "w", { type: "pause", ms: 1 }]) {
      expect(() => toolToSteps("input_sequence", { steps })).toThrow("input_sequence needs a steps array");
    }
  });

  test("rejects unknown buttons in tools and steps", () => {
    expect(() => toolToSteps("mouse_down", { button: "Left" })).toThrow('Unknown button "Left"');
    expect(() => toolToSteps("mouse_up", { button: "toString" })).toThrow('Unknown button "toString"');
    expect(() => toolToSteps("mouse_click", { button: "x" })).toThrow('Unknown button "x"');
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "down", button: "back" }] })).toThrow('Unknown button "back"');
  });

  test("rejects missing or non finite numbers", () => {
    expect(() => toolToSteps("mouse_move", { x: 1 })).toThrow("y must be a finite number");
    expect(() => toolToSteps("mouse_move", { x: "1", y: 2 })).toThrow("x must be a finite number");
    expect(() => toolToSteps("mouse_move_relative", { dx: NaN, dy: 1 })).toThrow("dx must be a finite number");
    expect(() => toolToSteps("mouse_wheel", { x: 1, y: 2, dx: 3 })).toThrow("dy must be a finite number");
    expect(() => toolToSteps("key_hold", { key: "a" })).toThrow("ms must be a finite number");
    expect(() => toolToSteps("mouse_click", { x: Infinity, y: 1 })).toThrow("x must be a finite number");
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "pause" }] })).toThrow("ms must be a finite number");
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "wheel", x: 1, y: 1, dx: 1 }] })).toThrow("dy must be a finite number");
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "moveBy", dx: 1 }] })).toThrow("dy must be a finite number");
  });

  test("count must be a positive integer", () => {
    for (const count of [0, -1, 1.5, "2", NaN]) {
      expect(() => toolToSteps("mouse_click", { count })).toThrow("count must be a positive integer");
    }
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "click", count: 0 }] })).toThrow("count must be a positive integer");
  });

  test("ms and duration must not be negative", () => {
    expect(() => toolToSteps("key_hold", { key: "a", ms: -1 })).toThrow("ms must not be negative");
    expect(() => toolToSteps("mouse_move", { x: 1, y: 1, duration: -5 })).toThrow("duration must not be negative");
    expect(() => toolToSteps("mouse_move_relative", { dx: 1, dy: 1, duration: -5 })).toThrow("duration must not be negative");
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "pause", ms: -1 }] })).toThrow("ms must not be negative");
    expect(toolToSteps("key_hold", { key: "a", ms: 0 }).steps[1]).toEqual({ type: "pause", ms: 0 });
  });

  test("input_sequence rejects non object steps", () => {
    expect(() => toolToSteps("input_sequence", { steps: [null] })).toThrow('Unknown step type "undefined"');
  });

  test("throws on unknown key, step type and tool", () => {
    expect(() => toolToSteps("key_down", { key: "nope" })).toThrow('Unknown key "nope"');
    expect(() => toolToSteps("input_sequence", { steps: [{ type: "zap" }] })).toThrow('Unknown step type "zap"');
    expect(() => toolToSteps("nope", {})).toThrow('Unknown game tool "nope"');
  });
});

describe("applyOffset", () => {
  test("shifts move, click with x and wheel but not relative or bare click", () => {
    expect(applyOffset([{ type: "move", x: 1, y: 2 }, { type: "moveBy", dx: 1, dy: 1 }], 100, 200)).toEqual([
      { type: "move", x: 101, y: 202 }, { type: "moveBy", dx: 1, dy: 1 },
    ]);
    expect(
      applyOffset([{ type: "click", x: 1, y: 2, button: "left" }, { type: "click" }, { type: "wheel", x: 5, y: 6, dx: 1, dy: 2 }], 10, 20),
    ).toEqual([{ type: "click", x: 11, y: 22, button: "left" }, { type: "click" }, { type: "wheel", x: 15, y: 26, dx: 1, dy: 2 }]);
  });
});

describe("GAME_TOOLS", () => {
  test("has the 11 tool names", () => {
    expect(GAME_TOOLS.map((t) => t.name).sort()).toEqual(
      ["input_sequence", "key_down", "key_hold", "key_up", "mouse_click", "mouse_down", "mouse_move", "mouse_move_relative", "mouse_up", "mouse_wheel", "release_inputs"],
    );
    expect(GAME_TOOL_NAMES.size).toBe(11);
  });

  test("every schema is type object", () => {
    for (const t of GAME_TOOLS) expect((t.inputSchema as any).type).toBe("object");
  });

  test("required fields and enums match the contract", () => {
    const by = Object.fromEntries(GAME_TOOLS.map((t) => [t.name, t.inputSchema as any]));
    expect(by.mouse_move.required).toEqual(["x", "y"]);
    expect(by.mouse_wheel.required).toEqual(["x", "y", "dx", "dy"]);
    expect(by.key_hold.required).toEqual(["key", "ms"]);
    expect(by.input_sequence.required).toEqual(["steps"]);
    expect(by.mouse_down.properties.button.enum).toEqual(["left", "middle", "right"]);
    expect(by.input_sequence.properties.steps.type).toBe("array");
    for (const t of GAME_TOOLS) expect(t.description).toContain("CSS pixels");
  });
});
