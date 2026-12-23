#!/usr/bin/env node
// Extracts the injected desktopBridge script from src/main.rs and syntax-checks it.
// The script lives inside a Rust raw string, so a malformed edit compiles fine and only
// breaks at runtime, where the webview is not observable from the host.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "src", "main.rs"), "utf8");

const start = source.indexOf('r##"(async () => {{');
if (start < 0) throw new Error("injected bridge script start marker not found");
const body = source.slice(start + 4);
const end = body.indexOf('}})();"##');
if (end < 0) throw new Error("injected bridge script end marker not found");

const doubled = body.slice(0, end + '}})();'.length);
const js = doubled
  .replaceAll("{{", "\u0001")
  .replaceAll("}}", "\u0002")
  .replaceAll("\u0001", "{")
  .replaceAll("\u0002", "}")
  .replaceAll("{http}", '"http://127.0.0.1:0"')
  .replaceAll("{seed}", '"seed"')
  .replaceAll("{report_port}", "0");

const out = join("/tmp", "t3-shell-bridge.check.js");
writeFileSync(out, js);

const check = spawnSync(process.execPath, ["--check", out], { encoding: "utf8" });
if (check.status !== 0) {
  console.error(check.stderr.split("\n").slice(0, 12).join("\n"));
  console.error(`\nextracted script: ${out}`);
  process.exit(1);
}

// The bridge must define every member the web app reads through window.desktopBridge.
const required = JSON.parse(readFileSync(join(here, "bridge-contract.json"), "utf8"));

// Deliberately absent. Each of these is feature-detected by the web app (`!== undefined`, or
// `desktopBridge?.X` followed by an availability branch), so omitting it disables the desktop-only
// feature cleanly. Stubbing them instead is what broke the app: a `preview` Proxy returning null
// made `listPortForwards()` feed null into an atom typed as an array, and the command palette
// crashed on `forwards.length`.
const omitted = [
  "receiveProviderAuthCallback", // needs a custom URL scheme this shell does not register
  "cancelProviderAuthCallback",
  "preview", // built-in browser: 40 members, all desktop-only
  "cliCommand", // "t3" launcher install: not applicable to a bundled app
  "webLinks", // OS default-browser claim
  "appActivation", // URL-scheme activation
];

const declared = [...js.matchAll(/^    ([a-zA-Z][\w]*)\s*:/gm)].map((m) => m[1]);
const missing = required.filter((name) => !declared.includes(name) && !omitted.includes(name));
if (missing.length) {
  console.error(`missing desktopBridge members: ${missing.join(", ")}`);
  process.exit(1);
}

// The bridge must be assigned synchronously: apps/web/src/env.ts reads window.desktopBridge while
// its modules load, and an assignment that waits for anything silently downgrades the app to
// browser behaviour (localStorage settings, English, the first-run wizard).
const lines = js.split("\n");
const assignLine = lines.findIndex((l) => l.includes("window.desktopBridge ="));
if (assignLine < 0) {
  console.error("window.desktopBridge assignment not found");
  process.exit(1);
}
let depth = 0;
const earlyAwaits = [];
for (const [i, line] of lines.slice(0, assignLine).entries()) {
  const code = line.split("//")[0];
  if (i > 0 && depth === 1 && code.includes("await ")) earlyAwaits.push(i + 1);
  depth += (code.match(/[{(]/g) ?? []).length - (code.match(/[})]/g) ?? []).length;
}
if (earlyAwaits.length) {
  console.error(`await before the bridge assignment (lines ${earlyAwaits.join(", ")})`);
  process.exit(1);
}

console.log(`bridge script ok: ${js.split("\n").length} lines, ${declared.length} members`);
