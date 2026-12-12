import { POINTER_LOCK_PREFS } from "./config.ts";
import type { JsonRpcId, JsonRpcMessage } from "./framing.ts";
import { GAME_TOOLS, GAME_TOOL_NAMES } from "./game-input.ts";
import { bounded } from "./host-process.ts";
import { PATH_KEYS, rewriteWindowsPaths, toWindowsPath, translateArgs } from "./paths.ts";

export interface ToolResult {
  content: { type: string; text?: string; [k: string]: unknown }[];
  isError?: boolean;
}

export type CallChild = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

export const OUTPUT_PATH_TOOLS = new Set(["list_downloads", "set_download_behavior", "screencast_stop", "get_firefox_info"]);

export interface ProxyDeps {
  sendToClient(m: JsonRpcMessage): void;
  sendToChild(m: JsonRpcMessage): void;
  cwd: string;
  distro: string;
  bridgeProfile: string;
  gameToolsEnabled: boolean;
  acquireLock(): Promise<string | null>;
  releaseLock(): void;
  handleGameTool(name: string, args: Record<string, unknown>, call: CallChild): Promise<ToolResult>;
  prepareSession?: (call: CallChild) => Promise<void>;
  prepareWaitMs?: number;
  firstPrepareWaitMs?: number;
}

type Pending = { kind: "list"; firstPage: boolean } | { kind: "call"; name: string; rewrite: boolean };

const INTERNAL_PREFIX = "firefox-bridge-internal-";
const SESSION_ENDING_TOOLS = new Set(["close_firefox_session", "restart_firefox"]);
const PREPARE_ATTEMPTS = 3;
const PREPARE_WAIT_MS = 10_000;
// The first attempt of a session includes a cold Firefox launch.
const FIRST_PREPARE_WAIT_MS = 30_000;
const RESET_DURING_PREPARE = "the Firefox session was reset during preparation";
const PATH_NOTE = "WSL paths are accepted.";

function isObject(v: unknown): v is Record<string, any> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function log(message: string): void {
  console.error(`[firefox-bridge] ${message}`);
}

function describe(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Returns the first pointer lock pref a set_firefox_prefs call tries to change, or null.
function lockedPref(prefs: unknown): string | null {
  if (!isObject(prefs)) return null;
  return Object.keys(POINTER_LOCK_PREFS).find((key) => Object.hasOwn(prefs, key)) ?? null;
}

// Mozilla merges these into the relaunch only while Firefox runs, so user.js covers a restart while it is down.
function withLockPrefs(args: Record<string, any> | undefined): Record<string, unknown> {
  return { ...args, prefs: { ...(isObject(args?.prefs) ? args.prefs : {}), ...POINTER_LOCK_PREFS } };
}

const comparablePath = (p: string) => p.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

// True when a restart_firefox profilePath would leave the bridge profile, which user.js and the sweep cover.
function leavesProfile(args: Record<string, unknown>, d: ProxyDeps): boolean {
  if (args.profilePath === undefined) return false;
  if (typeof args.profilePath !== "string" || args.profilePath === "") return true;
  return comparablePath(toWindowsPath(args.profilePath, d.cwd, d.distro)) !== comparablePath(d.bridgeProfile);
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text: `Error: ${text}` }], isError: true };
}

export class Proxy {
  private pending = new Map<JsonRpcId, Pending>();
  private internal = new Map<JsonRpcId, (r: ToolResult) => void>();
  private nextInternal = 1;
  private prepared = false;
  private preparing: Promise<void> | null = null;
  private generation = 0;
  private attemptedGeneration = -1;

  constructor(private d: ProxyDeps) {}

  callChild: CallChild = (name, args) =>
    new Promise<ToolResult>((resolve, reject) => {
      const id = `${INTERNAL_PREFIX}${this.nextInternal++}`;
      this.internal.set(id, resolve);
      try {
        this.d.sendToChild({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
      } catch (e) {
        this.internal.delete(id);
        reject(e);
      }
    });

  async fromClient(m: JsonRpcMessage): Promise<void> {
    if (m.method === "tools/call" && m.id !== undefined) return this.clientCall(m);
    if (m.method === "tools/list" && m.id !== undefined) this.pending.set(m.id, { kind: "list", firstPage: m.params?.cursor === undefined });
    this.d.sendToChild(m);
  }

  fromChild(m: JsonRpcMessage): void {
    const isResponse = m.id !== undefined && m.method === undefined;
    if (!isResponse) return this.d.sendToClient(m);
    const waiter = this.internal.get(m.id!);
    if (waiter) {
      this.internal.delete(m.id!);
      return waiter(m.error ? errorResult(m.error.message) : (m.result as ToolResult));
    }
    if (typeof m.id === "string" && m.id.startsWith(INTERNAL_PREFIX)) return log(`dropped orphan internal response ${m.id}`);
    const entry = this.pending.get(m.id!);
    if (!entry) return this.d.sendToClient(m);
    this.pending.delete(m.id!);
    if (m.error || !isObject(m.result)) return this.d.sendToClient(m);
    const result = entry.kind === "list" ? this.listResult(entry, m.result) : this.callResult(entry, m.result);
    this.d.sendToClient({ ...m, result });
    if (entry.kind !== "call" || m.result.isError || !SESSION_ENDING_TOOLS.has(entry.name)) return;
    this.sessionReset();
    if (entry.name === "close_firefox_session") this.release();
  }

  // Marks the Firefox session as gone so the next call prepares the new one.
  sessionReset(): void {
    this.prepared = false;
    this.preparing = null;
    this.generation++;
  }

  private prepare(): Promise<void> {
    const prepareSession = this.d.prepareSession;
    if (!prepareSession || this.prepared) return Promise.resolve();
    if (this.preparing) return this.preparing;
    const generation = this.generation;
    const first = this.attemptedGeneration !== generation;
    this.attemptedGeneration = generation;
    const waitMs = first ? (this.d.firstPrepareWaitMs ?? FIRST_PREPARE_WAIT_MS) : (this.d.prepareWaitMs ?? PREPARE_WAIT_MS);
    const run = Promise.resolve()
      .then(() => bounded(prepareSession(this.callChild), waitMs))
      .then(() => {
        if (generation === this.generation) this.prepared = true;
      });
    const settle = () => {
      if (this.preparing === run) this.preparing = null;
    };
    run.then(settle, settle);
    this.preparing = run;
    return run;
  }

  // Returns null once the current session is prepared, or the reason it could not be.
  private async ensurePrepared(): Promise<string | null> {
    let reason = RESET_DURING_PREPARE;
    for (let attempt = 0; attempt < PREPARE_ATTEMPTS && !this.prepared; attempt++) {
      try {
        await this.prepare();
        reason = RESET_DURING_PREPARE;
      } catch (e) {
        reason = describe(e).replace(/^Error: /, "");
      }
    }
    return this.prepared ? null : reason;
  }

  private async clientCall(m: JsonRpcMessage): Promise<void> {
    const id = m.id!;
    let lockError: string | null;
    try {
      lockError = await this.d.acquireLock();
    } catch (e) {
      lockError = describe(e);
    }
    if (lockError !== null) return this.respond(id, errorResult(lockError));

    const name = m.params?.name;
    const rawArgs = m.params?.arguments;
    const blocked = name === "set_firefox_prefs" && isObject(rawArgs) ? lockedPref(rawArgs.prefs) : null;
    if (blocked !== null) return this.respond(id, errorResult(`firefox-bridge keeps pointer lock disabled: ${blocked} cannot be changed`));
    if (name === "restart_firefox" && isObject(rawArgs) && leavesProfile(rawArgs, this.d)) {
      return this.respond(id, errorResult("firefox-bridge keeps its own Firefox profile: profilePath cannot be changed"));
    }
    // Tools that end the session need no preparation and must work when it keeps failing.
    if (this.d.prepareSession && !SESSION_ENDING_TOOLS.has(name)) {
      const reason = await this.ensurePrepared();
      if (reason !== null) return this.respond(id, errorResult(`could not install pointer-lock emulation: ${reason}`));
    }
    if (typeof name !== "string" || (rawArgs !== undefined && !isObject(rawArgs))) return this.d.sendToChild(m);
    const forcePrefs = name === "restart_firefox";
    const args: Record<string, unknown> = forcePrefs ? withLockPrefs(rawArgs) : (rawArgs ?? {});

    if (this.d.gameToolsEnabled && GAME_TOOL_NAMES.has(name)) {
      this.runGameTool(id, name, args).catch((e) => log(`game tool ${name} failed: ${describe(e)}`));
      return;
    }
    const rewrite = OUTPUT_PATH_TOOLS.has(name) || PATH_KEYS.some((k) => k in args);
    this.pending.set(id, { kind: "call", name, rewrite });
    const params = rawArgs === undefined && !forcePrefs ? m.params : { ...m.params, arguments: translateArgs(args, this.d.cwd, this.d.distro) };
    this.d.sendToChild({ ...m, params });
  }

  private async runGameTool(id: JsonRpcId, name: string, args: Record<string, unknown>): Promise<void> {
    let result: ToolResult;
    try {
      result = await this.d.handleGameTool(name, args, this.callChild);
    } catch (e) {
      result = errorResult(describe(e));
    }
    this.respond(id, result);
  }

  private respond(id: JsonRpcId, result: ToolResult): void {
    this.d.sendToClient({ jsonrpc: "2.0", id, result });
  }

  private release(): void {
    try {
      this.d.releaseLock();
    } catch (e) {
      log(`failed to release lock: ${describe(e)}`);
    }
  }

  private listResult(entry: Extract<Pending, { kind: "list" }>, result: Record<string, any>): Record<string, any> {
    if (!Array.isArray(result.tools)) return result;
    const tools = result.tools.map((tool: any) => this.annotate(tool));
    return { ...result, tools: this.d.gameToolsEnabled && entry.firstPage ? [...tools, ...GAME_TOOLS] : tools };
  }

  private annotate(tool: any): any {
    const props = tool?.inputSchema?.properties;
    if (!isObject(props)) return tool;
    const properties: Record<string, any> = { ...props };
    for (const key of PATH_KEYS) {
      const prop = properties[key];
      if (!isObject(prop)) continue;
      const base = typeof prop.description === "string" && prop.description !== "" ? `${prop.description} ` : "";
      properties[key] = { ...prop, description: `${base}${PATH_NOTE}` };
    }
    return { ...tool, inputSchema: { ...tool.inputSchema, properties } };
  }

  private callResult(entry: Extract<Pending, { kind: "call" }>, result: Record<string, any>): Record<string, any> {
    if (!entry.rewrite || !Array.isArray(result.content)) return result;
    const content = result.content.map((item: any) =>
      isObject(item) && item.type === "text" && typeof item.text === "string"
        ? { ...item, text: rewriteWindowsPaths(item.text, this.d.distro) }
        : item,
    );
    return { ...result, content };
  }
}
