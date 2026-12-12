import { afterAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "fb-host-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

test("host.mjs reports its pid on stderr then loads the entry with the same argv", async () => {
  copyFileSync(join(import.meta.dir, "..", "host", "host.mjs"), join(tmp, "host.mjs"));
  const dist = join(tmp, "node_modules", "@mozilla", "firefox-mcp", "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.js"), 'process.stdout.write("ok " + process.argv.slice(2).join(","));\n');
  const proc = Bun.spawn([process.execPath, join(tmp, "host.mjs"), "a", "b"], { stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  await proc.exited;
  expect(err.split("\n")[0]).toMatch(/^FIREFOX_BRIDGE_PID=\d+$/);
  expect(out).toBe("ok a,b");
});

test("host.mjs presents the entry as the main module so Mozilla's run() starts", async () => {
  const dist = join(tmp, "node_modules", "@mozilla", "firefox-mcp", "dist");
  const guard = [
    'import { fileURLToPath } from "node:url";',
    'import { resolve } from "node:path";',
    'const main = resolve(process.argv[1]) === fileURLToPath(import.meta.url);',
    'process.stdout.write(main ? "main" : "not-main");',
  ].join("\n");
  writeFileSync(join(dist, "index.js"), guard);
  const proc = Bun.spawn([process.execPath, join(tmp, "host.mjs"), "a"], { stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  expect(out).toBe("main");
});
