// End-to-end smoke test against the real Windows Firefox. Run from firefox-bridge with: bun scripts/smoke.ts
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineSplitter } from "../src/framing.ts";
import { PINNED_VERSION, bridgePaths } from "../src/config.ts";
import { toWslPath } from "../src/paths.ts";
import { getWindowsDirs, realProbe } from "../src/windows.ts";

const ROOT = join(import.meta.dir, "..");
const CALL_TIMEOUT_MS = 120_000;
const EXIT_TIMEOUT_MS = 20_000;

const PAGE = `<!doctype html>
<html><head><title>firefox-bridge smoke</title>
<style>body { margin: 0 } #c { position: absolute; left: 40px; top: 30px; width: 300px; height: 200px; background: #234 }</style>
</head><body><canvas id="c" width="300" height="200"></canvas><script>
window.log = [];
addEventListener("mousedown", (e) => log.push(["down", e.clientX, e.clientY, e.isTrusted]));
addEventListener("mousemove", (e) => log.push(["move", e.movementX, e.movementY, e.isTrusted]));
addEventListener("keydown", (e) => log.push(["kd", e.key, e.isTrusted]));
addEventListener("keyup", (e) => log.push(["ku", e.key]));
window.lockErrors = [];
document.addEventListener("pointerlockerror", () => lockErrors.push("pointerlockerror"));
document.addEventListener("pointerlockchange", () => log.push(["plc", document.pointerLockElement && document.pointerLockElement.id]));
const c = document.getElementById("c");
c.addEventListener("click", () => {
  const r = c.requestPointerLock();
  if (r && r.catch) r.catch((e) => lockErrors.push(String(e)));
});
</script></body></html>`;

type Result = { text: string; isError: boolean };

// Minimal MCP client that speaks JSON-RPC lines to one wrapper process.
class Client {
  private proc = Bun.spawn([process.execPath, "src/index.ts"], { cwd: ROOT, stdin: "pipe", stdout: "pipe", stderr: "inherit" });
  private nextId = 1;
  private waiters = new Map<number, (m: any) => void>();
  readonly exited = this.proc.exited;

  constructor() {
    void this.pump();
  }

  private async pump(): Promise<void> {
    const splitter = new LineSplitter();
    const decoder = new TextDecoder();
    for await (const chunk of this.proc.stdout) {
      for (const line of splitter.push(decoder.decode(chunk, { stream: true }))) {
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          console.log(`non-JSON line on wrapper stdout: ${line}`);
          continue;
        }
        this.waiters.get(msg.id)?.(msg);
        this.waiters.delete(msg.id);
      }
    }
  }

  private write(msg: object): void {
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);
    void this.proc.stdin.flush();
  }

  request(method: string, params: object = {}): Promise<any> {
    const id = this.nextId++;
    const reply = new Promise<any>((resolve) => this.waiters.set(id, resolve));
    this.write({ id, method, params });
    return withTimeout(reply, CALL_TIMEOUT_MS, `${method} timed out`);
  }

  async initialize(): Promise<void> {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
    this.write({ method: "notifications/initialized" });
  }

  async call(name: string, args: object = {}): Promise<Result> {
    const m = await this.request("tools/call", { name, arguments: args });
    if (m.error) return { text: m.error.message, isError: true };
    const text = m.result.content.map((c: any) => c.text ?? "").join("\n");
    return { text, isError: m.result.isError === true };
  }

  private closing: Promise<number> | null = null;

  close(): Promise<number> {
    if (!this.closing) {
      void this.proc.stdin.end();
      this.closing = withTimeout(this.proc.exited, EXIT_TIMEOUT_MS, "wrapper did not exit");
    }
    return this.closing;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)));
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

async function evaluate(client: Client, fn: string): Promise<any> {
  const r = await client.call("evaluate_script", { function: fn });
  const m = /```json\n([\s\S]*?)\n```/.exec(r.text);
  if (r.isError || !m) throw new Error(`evaluate_script failed: ${r.text}`);
  return JSON.parse(m[1]!);
}

// Returns the page log since the last drain and empties it.
const drain = (client: Client) => evaluate(client, "() => { const l = window.log; window.log = []; return l; }");

async function game(client: Client, name: string, args: object): Promise<void> {
  const r = await client.call(name, args);
  if (r.isError || r.text !== `Done: ${name}`) throw new Error(`${name} failed: ${r.text}`);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// The canvas calls requestPointerLock on click, so it is never clicked unless the fake is in place.
async function requireFakeLock(client: Client): Promise<void> {
  const native = await evaluate(
    client,
    `() => [Element.prototype.requestPointerLock.toString().includes("[native code]"), Object.getOwnPropertyDescriptor(Document.prototype, "pointerLockElement").get.toString().includes("[native code]")]`,
  );
  if (!same(native, [false, false])) throw new Error(`pointer lock is not emulated (native request, native getter) ${JSON.stringify(native)}, so the canvas was not clicked`);
}

let failed = false;
async function check(n: number, title: string, body: () => Promise<{ status: "PASS" | "FAIL"; detail: string }>) {
  let out: { status: string; detail: string };
  try {
    out = await body();
  } catch (e) {
    out = { status: "FAIL", detail: e instanceof Error ? e.message : String(e) };
  }
  if (out.status === "FAIL") failed = true;
  console.log(`${out.status} ${n}. ${title}: ${out.detail}`);
}

const verdict = (ok: boolean, detail: string) => ({ status: ok ? ("PASS" as const) : ("FAIL" as const), detail });

function bridgeFirefoxCount(): string {
  const command = `(Get-CimInstance Win32_Process -Filter "Name='firefox.exe'" | Where-Object CommandLine -like '*firefox-bridge*').Count`;
  const r = Bun.spawnSync(["powershell.exe", "-NoProfile", "-Command", command], { cwd: "/mnt/c", stdout: "pipe", stderr: "pipe" });
  return new TextDecoder().decode(r.stdout).trim();
}

const distro = process.env.WSL_DISTRO_NAME ?? "";
const lockWsl = toWslPath(bridgePaths(getWindowsDirs(realProbe()).localAppData, PINNED_VERSION).lock, distro)!;
const scratch = mkdtempSync(join(tmpdir(), "firefox-bridge-smoke-"));
const server = Bun.serve({ port: 0, fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }) });
const url = `http://localhost:${server.port}/`;
console.log(`serving ${url} on ${server.hostname}, scratch ${scratch}`);

const first = new Client();
let second: Client | null = null;
try {
  await first.initialize();

  await check(1, "tools/list", async () => {
    const m = await first.request("tools/list");
    const names = new Set(m.result.tools.map((t: any) => t.name));
    const missing = ["send_bidi_command", "evaluate_privileged_script", "mouse_click", "key_down", "restart_firefox"].filter((n) => !names.has(n));
    return verdict(missing.length === 0, missing.length ? `missing ${missing.join(", ")}` : `${names.size} tools`);
  });

  await check(2, "WebGPU adapter", async () => {
    const nav = await first.call("navigate_page", { url });
    if (nav.isError) throw new Error(`navigate_page failed: ${nav.text}`);
    const adapter = await evaluate(first, "async () => !!(await navigator.gpu?.requestAdapter())");
    return verdict(adapter === true, `requestAdapter gave ${JSON.stringify(adapter)}`);
  });

  await check(3, "screenshot to a WSL path", async () => {
    const target = join(scratch, "smoke.png");
    const r = await first.call("screenshot_page", { saveTo: target });
    const magic = existsSync(target) ? readFileSync(target).subarray(1, 4).toString() : "";
    const ok = !r.isError && r.text.includes(target) && magic === "PNG";
    return verdict(ok, ok ? `${target} is a PNG` : `result ${JSON.stringify(r.text)}, file exists ${existsSync(target)}`);
  });

  await check(4, "mouse_click on the canvas", async () => {
    await requireFakeLock(first);
    await drain(first);
    await game(first, "mouse_click", { x: 50, y: 60, selector: "#c" });
    const log = await drain(first);
    const down = log.find((e: any[]) => e[0] === "down");
    return verdict(same(down, ["down", 90, 90, true]), `logged ${JSON.stringify(down)}`);
  });

  await check(5, "key held across two calls", async () => {
    await game(first, "key_down", { key: "w" });
    const afterDown = await drain(first);
    await game(first, "key_up", { key: "w" });
    const afterUp = await drain(first);
    const ok = afterDown.some((e: any) => same(e, ["kd", "w", true])) && same(afterUp, [["ku", "w"]]);
    return verdict(ok, `after key_down ${JSON.stringify(afterDown)}, after key_up ${JSON.stringify(afterUp)}`);
  });

  await check(6, "emulated pointer lock", async () => {
    await requireFakeLock(first);
    await evaluate(first, "() => { document.exitPointerLock(); return true; }");
    await Bun.sleep(100);
    await drain(first);
    await game(first, "mouse_click", { x: 50, y: 60, selector: "#c" });
    await Bun.sleep(100);
    const locked = await evaluate(first, "() => [document.pointerLockElement && document.pointerLockElement.id, window.lockErrors]");
    const afterClick = (await drain(first)).filter((e: any[]) => e[0] === "plc");
    await game(first, "mouse_move_relative", { dx: 10, dy: 5 });
    const moves = (await drain(first)).filter((e: any[]) => e[0] === "move");
    await game(first, "key_down", { key: "Escape" });
    await game(first, "key_up", { key: "Escape" });
    await Bun.sleep(100);
    const released = await evaluate(first, "() => [document.pointerLockElement, window.lockErrors]");
    const afterEscape = (await drain(first)).filter((e: any[]) => e[0] === "plc");
    const ok =
      same(locked, ["c", []]) && same(afterClick, [["plc", "c"]]) && same(moves, [["move", 10, 5, true]]) && same(released, [null, []]) && same(afterEscape, [["plc", null]]);
    return verdict(
      ok,
      `after click ${JSON.stringify(locked)} ${JSON.stringify(afterClick)}, relative moves ${JSON.stringify(moves)}, after Escape ${JSON.stringify(released)} ${JSON.stringify(afterEscape)}`,
    );
  });
  console.log("OPERATOR: please confirm the Windows mouse cursor stayed visible and free to move during check 6.");

  await check(7, "second session is refused", async () => {
    // A relaunched Firefox would lose this marker.
    await evaluate(first, "() => { window.smokeMarker = 1; return 1; }");
    second = new Client();
    await second.initialize();
    const r = await second.call("list_pages");
    const code = await second.close();
    second = null;
    const marker = await evaluate(first, "() => window.smokeMarker ?? null");
    const ok = r.isError && r.text.includes("in use by another Claude Code session") && marker === 1;
    return verdict(ok, `${JSON.stringify(r.text)}, second wrapper exited ${code}, first session kept its page marker ${JSON.stringify(marker)}`);
  });

  await check(8, "clean shutdown", async () => {
    const code = await first.close();
    const count = bridgeFirefoxCount();
    const lockGone = !existsSync(lockWsl);
    return verdict(count === "0" && lockGone, `wrapper exited ${code}, bridge firefox.exe count ${JSON.stringify(count)}, lock file gone ${lockGone}`);
  });
} finally {
  await Promise.allSettled([first.close(), (second as Client | null)?.close()]);
  server.stop(true);
  rmSync(scratch, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
