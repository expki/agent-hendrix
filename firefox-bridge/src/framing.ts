export type JsonRpcId = string | number;

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

export class LineSplitter {
  private remainder = "";

  push(chunk: string): string[] {
    const parts = (this.remainder + chunk).split("\n");
    this.remainder = parts.pop() ?? "";
    return parts.map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  }
}

export function parseMessage(line: string): JsonRpcMessage | null {
  if (line.trim() === "") return null;
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as JsonRpcMessage;
}

export function serialize(msg: JsonRpcMessage): string {
  return `${JSON.stringify(msg)}\n`;
}
