import { fileURLToPath, pathToFileURL } from "node:url";

process.stderr.write(`FIREFOX_BRIDGE_PID=${process.pid}\n`);
const entry = new URL("./node_modules/@mozilla/firefox-mcp/dist/index.js", pathToFileURL(import.meta.filename));
// The package only starts when its own file is argv[1], so present it as the main module.
process.argv[1] = fileURLToPath(entry);
await import(entry.href);
