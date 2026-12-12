import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export interface LockInfo {
  wslPid: number;
  winPid: number | null;
  startedAt: string;
}

export interface LockDeps {
  isWslPidAlive(pid: number): boolean;
  reclaimOrphan(winPid: number): Promise<void>;
}

export type AcquireResult = { ok: true } | { ok: false; holder: LockInfo };

export function isWslPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const isPid = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v > 0;

function isLockInfo(v: unknown): v is LockInfo {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    isPid(o.wslPid) &&
    (o.winPid === null || isPid(o.winPid)) &&
    typeof o.startedAt === "string"
  );
}

function sameHolder(a: LockInfo, b: LockInfo | null): boolean {
  return b !== null && a.wslPid === b.wslPid && a.winPid === b.winPid && a.startedAt === b.startedAt;
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException).code;
}

export class BridgeLock {
  private ownPid: number | null = null;

  constructor(
    private readonly path: string,
    private readonly deps: LockDeps,
  ) {}

  get held(): boolean {
    return this.ownPid !== null;
  }

  async tryAcquire(self: LockInfo): Promise<AcquireResult> {
    mkdirSync(dirname(this.path), { recursive: true });
    if (this.create(self)) return this.won(self);

    const holder = this.read();
    if (holder?.wslPid === self.wslPid) {
      this.reenter(holder, self);
      return this.won(self);
    }
    if (holder && this.deps.isWslPidAlive(holder.wslPid)) return { ok: false, holder };

    if (holder?.winPid != null) await this.killOrphan(holder.winPid);
    // The orphan kill takes time, so a new holder may have taken the lock meanwhile.
    const now = this.read();
    if (now && !sameHolder(now, holder)) return { ok: false, holder: now };
    if (now || holder === null) this.remove();
    if (this.create(self)) return this.won(self);

    const winner = this.read();
    if (!winner) throw new Error(`lock file ${this.path} changed during reclaim and is unreadable`);
    return { ok: false, holder: winner };
  }

  release(): void {
    const own = this.ownPid;
    this.ownPid = null;
    if (own === null) return;
    if (this.read()?.wslPid === own) this.remove();
  }

  private won(self: LockInfo): AcquireResult {
    this.ownPid = self.wslPid;
    return { ok: true };
  }

  // Returns false when the file already exists.
  protected create(info: LockInfo): boolean {
    let fd: number;
    try {
      fd = openSync(this.path, "wx");
    } catch (err) {
      if (errCode(err) === "EEXIST") return false;
      throw err;
    }
    try {
      writeSync(fd, JSON.stringify(info));
    } finally {
      closeSync(fd);
    }
    return true;
  }

  // Never unlinks our live lock. Rewrites through a temp file and an atomic rename.
  private reenter(holder: LockInfo, self: LockInfo): void {
    const next: LockInfo = { ...self, winPid: self.winPid ?? holder.winPid };
    if (next.winPid === holder.winPid && next.startedAt === holder.startedAt) return;
    const tmp = `${this.path}.${self.wslPid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, this.path);
  }

  private async killOrphan(winPid: number): Promise<void> {
    try {
      await this.deps.reclaimOrphan(winPid);
    } catch (err) {
      console.error(`[firefox-bridge] failed to kill orphan tree ${winPid}: ${err}`);
    }
  }

  private read(): LockInfo | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return isLockInfo(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  protected remove(): void {
    try {
      unlinkSync(this.path);
    } catch (err) {
      if (errCode(err) !== "ENOENT") throw err;
    }
  }
}
