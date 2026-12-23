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

// Deliberately absent: the app only takes the client-callback sign-in path when this member
// exists, and that path needs a custom URL scheme this shell does not register. Leaving it
// undefined makes providers fall back to the browser flow (open externally, paste the code).
const omitted = ["receiveProviderAuthCallback", "cancelProviderAuthCallback"];

const declared = [...js.matchAll(/^    ([a-zA-Z][\w]*)\s*:/gm)].map((m) => m[1]);
const missing = required.filter((name) => !declared.includes(name) && !omitted.includes(name));
if (missing.length) {
  console.error(`missing desktopBridge members: ${missing.join(", ")}`);
  process.exit(1);
}

console.log(`bridge script ok: ${js.split("\n").length} lines, ${declared.length} members`);
