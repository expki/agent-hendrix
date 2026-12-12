import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BridgeLock, isWslPidAlive, type LockDeps, type LockInfo } from "../src/lock.ts";

let dir: string;
let lockPath: string;
let killed: number[];
let alive: Set<number>;

function deps(): LockDeps {
  return {
    isWslPidAlive: (pid) => alive.has(pid),
    reclaimOrphan: async (pid) => {
      killed.push(pid);
    },
  };
}

const info = (wslPid: number, winPid: number | null = null): LockInfo => ({
  wslPid,
  winPid,
  startedAt: "2026-12-12T00:00:00.000Z",
});

const onDisk = () => JSON.parse(readFileSync(lockPath, "utf8"));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "fb-lock-"));
  lockPath = join(dir, "nested", "bridge.lock");
  killed = [];
  alive = new Set();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BridgeLock", () => {
  test("acquires a free lock and writes LockInfo as JSON", async () => {
    const lock = new BridgeLock(lockPath, deps());
    expect(await lock.tryAcquire(info(100, 7))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(100, 7));
    expect(lock.held).toBe(true);
  });

  test("re-acquiring by the same wslPid succeeds", async () => {
    const lock = new BridgeLock(lockPath, deps());
    await lock.tryAcquire(info(100));
    const again = new BridgeLock(lockPath, deps());
    expect(await again.tryAcquire(info(100, 9))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(100, 9));
    expect(killed).toEqual([]);
  });

  test("re-entry with identical info does not touch the file", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(100, 7));
    const calls: string[] = [];
    class Spy extends BridgeLock {
      protected override remove(): void {
        calls.push("remove");
        super.remove();
      }
      protected override create(i: LockInfo): boolean {
        const made = super.create(i);
        if (made) calls.push("create");
        return made;
      }
    }
    const before = statSync(lockPath);
    expect(await new Spy(lockPath, deps()).tryAcquire(info(100, 7))).toEqual({ ok: true });
    expect(calls).toEqual([]);
    expect(statSync(lockPath).ino).toBe(before.ino);
    expect(statSync(lockPath).mtimeMs).toBe(before.mtimeMs);
  });

  test("re-entry with a new winPid updates the content and never removes the file", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(100, null));
    const calls: string[] = [];
    class Spy extends BridgeLock {
      protected override remove(): void {
        calls.push("remove");
        super.remove();
      }
    }
    expect(await new Spy(lockPath, deps()).tryAcquire(info(100, 9))).toEqual({ ok: true });
    expect(calls).toEqual([]);
    expect(onDisk()).toEqual(info(100, 9));
    expect(existsSync(`${lockPath}.100.tmp`)).toBe(false);
  });

  test("re-entry with a null winPid keeps the recorded winPid", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(100, 7));
    expect(await new BridgeLock(lockPath, deps()).tryAcquire(info(100, null))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(100, 7));
  });

  test("refuses when a live holder exists", async () => {
    const holder = info(200, 5);
    await new BridgeLock(lockPath, deps()).tryAcquire(holder);
    alive.add(200);
    const lock = new BridgeLock(lockPath, deps());
    expect(await lock.tryAcquire(info(300))).toEqual({ ok: false, holder });
    expect(onDisk()).toEqual(holder);
    expect(lock.held).toBe(false);
    expect(killed).toEqual([]);
  });

  test("reclaims a stale lock and kills the orphan tree", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 4242));
    const lock = new BridgeLock(lockPath, deps());
    expect(await lock.tryAcquire(info(300, 8))).toEqual({ ok: true });
    expect(killed).toEqual([4242]);
    expect(onDisk()).toEqual(info(300, 8));
    expect(lock.held).toBe(true);
  });

  test("reclaims a stale lock without a winPid and kills nothing", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, null));
    expect(await new BridgeLock(lockPath, deps()).tryAcquire(info(300))).toEqual({ ok: true });
    expect(killed).toEqual([]);
  });

  test("reclaims a corrupt lock file", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200));
    writeFileSync(lockPath, "{not json");
    expect(await new BridgeLock(lockPath, deps()).tryAcquire(info(300))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(300));
    expect(killed).toEqual([]);
  });

  test("reclaims a lock file with a zero or non-integer pid", async () => {
    alive.add(0);
    alive.add(1.5);
    mkdirSync(dirname(lockPath), { recursive: true });
    for (const bad of [{ ...info(0) }, { ...info(1.5) }, { ...info(-3) }, { ...info(200, 0) }]) {
      writeFileSync(lockPath, JSON.stringify(bad));
      expect(await new BridgeLock(lockPath, deps()).tryAcquire(info(300))).toEqual({ ok: true });
      expect(onDisk()).toEqual(info(300));
      expect(killed).toEqual([]);
      rmSync(lockPath);
    }
  });

  test("reclaims a lock file with the wrong shape", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200));
    writeFileSync(lockPath, JSON.stringify({ wslPid: "x" }));
    expect(await new BridgeLock(lockPath, deps()).tryAcquire(info(300))).toEqual({ ok: true });
  });

  test("a failed kill does not block the reclaim", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 4242));
    const log = spyOn(console, "error").mockImplementation(() => {});
    const failing: LockDeps = {
      isWslPidAlive: (pid) => alive.has(pid),
      reclaimOrphan: async () => {
        throw new Error("taskkill failed");
      },
    };
    const lock = new BridgeLock(lockPath, failing);
    expect(await lock.tryAcquire(info(300))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(300));
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  test("returns the new holder when the retry loses the race", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 1));
    const winner = info(400, 2);
    class Racing extends BridgeLock {
      protected override remove(): void {
        super.remove();
        writeFileSync(lockPath, JSON.stringify(winner));
      }
    }
    const lock = new Racing(lockPath, deps());
    expect(await lock.tryAcquire(info(300))).toEqual({ ok: false, holder: winner });
    expect(lock.held).toBe(false);
    expect(onDisk()).toEqual(winner);
  });

  test("does not unlink when a new holder took the lock during the orphan kill", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 4242));
    const winner = info(400, 2);
    const calls: string[] = [];
    class Spy extends BridgeLock {
      protected override remove(): void {
        calls.push("remove");
        super.remove();
      }
    }
    const racing: LockDeps = {
      isWslPidAlive: (pid) => alive.has(pid),
      reclaimOrphan: async () => void writeFileSync(lockPath, JSON.stringify(winner)),
    };
    const lock = new Spy(lockPath, racing);
    expect(await lock.tryAcquire(info(300))).toEqual({ ok: false, holder: winner });
    expect(calls).toEqual([]);
    expect(onDisk()).toEqual(winner);
    expect(lock.held).toBe(false);
  });

  test("a holder with a new startedAt counts as a different holder", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 4242));
    const winner = { ...info(200, 4242), startedAt: "2026-12-12T01:00:00.000Z" };
    const racing: LockDeps = {
      isWslPidAlive: (pid) => alive.has(pid),
      reclaimOrphan: async () => void writeFileSync(lockPath, JSON.stringify(winner)),
    };
    expect(await new BridgeLock(lockPath, racing).tryAcquire(info(300))).toEqual({ ok: false, holder: winner });
    expect(onDisk()).toEqual(winner);
  });

  test("takes the lock without unlinking when the stale file vanished during the orphan kill", async () => {
    await new BridgeLock(lockPath, deps()).tryAcquire(info(200, 4242));
    const racing: LockDeps = {
      isWslPidAlive: (pid) => alive.has(pid),
      reclaimOrphan: async () => rmSync(lockPath),
    };
    const lock = new BridgeLock(lockPath, racing);
    expect(await lock.tryAcquire(info(300))).toEqual({ ok: true });
    expect(onDisk()).toEqual(info(300));
  });

  test("release removes our own lock and clears held", async () => {
    const lock = new BridgeLock(lockPath, deps());
    await lock.tryAcquire(info(100));
    lock.release();
    expect(existsSync(lockPath)).toBe(false);
    expect(lock.held).toBe(false);
  });

  test("release removes only our own lock", async () => {
    const lock = new BridgeLock(lockPath, deps());
    await lock.tryAcquire(info(100));
    writeFileSync(lockPath, JSON.stringify(info(999)));
    lock.release();
    expect(onDisk()).toEqual(info(999));
    expect(lock.held).toBe(false);
  });

  test("release does nothing when the file is missing", async () => {
    const lock = new BridgeLock(lockPath, deps());
    await lock.tryAcquire(info(100));
    rmSync(lockPath);
    expect(() => lock.release()).not.toThrow();
    expect(lock.held).toBe(false);
  });
});

describe("isWslPidAlive", () => {
  test("is true for this process", () => {
    expect(isWslPidAlive(process.pid)).toBe(true);
  });

  test("is false for a pid that does not exist", () => {
    expect(isWslPidAlive(0x7ffffffe)).toBe(false);
  });
});
