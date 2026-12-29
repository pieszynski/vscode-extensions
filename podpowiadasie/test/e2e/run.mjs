// End-to-end tests in the real VS Code with the real mssql extension and SQL Server. See README.md for the setup.
// Usage: node test/e2e/run.mjs [scenario]. Without a name it runs all of them, three at a time.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { _electron } from "playwright-core";
import { PASSWORD, READY, SERVER, scenarios } from "./scenarios.mjs";

const ROOT = path.resolve(import.meta.dirname, "../.."), OUT = path.join(ROOT, ".vscode-test", "e2e"), NAME = process.argv[2];
const VSCODE = process.env.PODPOWIADASIE_VSCODE, EXTENSIONS = process.env.PODPOWIADASIE_EXTENSIONS;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const Q = "select a.name, b.street from [user] as a join address b on ";
let failed = 0;
const check = (name, ok, detail) => { if (!ok) failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === undefined ? "" : "  -> " + JSON.stringify(detail)}`); };
async function until(fn, ms = 10000) { const end = Date.now() + ms; let v; do { v = await fn(); if (v) return v; await sleep(150); } while (Date.now() < end); return v; }
async function main() {
  const user = path.join(OUT, NAME, "user"), ws = path.join(OUT, NAME, "files"), shots = path.join(OUT, NAME, "screenshots");
  for (const d of [user, ws, shots]) { fs.rmSync(d, { recursive: true, force: true }); fs.mkdirSync(d, { recursive: true }); }
  fs.mkdirSync(path.join(user, "User"));
  const profile = (n, db) => ({ id: `11111111-1111-4111-8111-11111111111${n}`, groupId: "ROOT", profileName: "podp-" + db, server: SERVER, database: db, authenticationType: "SqlLogin", user: "sa", password: PASSWORD, savePassword: true, encrypt: "Mandatory", trustServerCertificate: true });
  const settings = { "telemetry.telemetryLevel": "off", "window.dialogStyle": "custom", "update.mode": "none", "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false,
    "workbench.startupEditor": "none", "security.workspace.trust.enabled": false, "workbench.enableExperiments": false, "chat.disableAIFeatures": true, "mssql.showChangelogOnUpdate": false,
    "workbench.secondarySideBar.defaultVisibility": "hidden", "mssql.connectionGroups": [{ id: "ROOT", name: "ROOT" }], "mssql.connections": [profile(1, "podpowiadasie_test"), profile(2, "master")] };
  const settingsFile = path.join(user, "User/settings.json"), save = () => fs.writeFileSync(settingsFile, JSON.stringify(settings)); save();
  for (const f of ["t.sql", "u.sql", "n.txt"]) fs.writeFileSync(path.join(ws, f), "");
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({ executablePath: VSCODE, env, timeout: 30000,
    args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", "--skip-welcome", "--skip-release-notes", "--disable-updates", "--password-store=basic", "--user-data-dir=" + user,
      "--extensions-dir=" + EXTENSIONS, "--extensionDevelopmentPath=" + ROOT, ws, path.join(ws, "t.sql")] });
  try {
    const w = await app.firstWindow({ timeout: 30000 });
    const shot = (n) => w.screenshot({ path: path.join(shots, n + ".png") });
    /** Text of our status bar item. */
    const barText = () => w.evaluate(() => [...document.querySelectorAll(".statusbar-item")].map((e) => e.textContent.replace(/\u00a0/g, " ").trim()).find((t) => /^podpowiadasie(:|$)/.test(t)));
    /** The text together with the tooltip, which names the database. */
    const bar = () => w.evaluate(() => { const item = [...document.querySelectorAll(".statusbar-item")].find((e) => /^\s*podpowiadasie(:|\s*$)/.test(e.textContent)); return item && (item.getAttribute("aria-label") ?? item.querySelector("[aria-label]")?.getAttribute("aria-label")); });
    const ourItem = () => w.locator(".statusbar-item", { hasText: /^\s*podpowiadasie(:|\s*$)/ }).first();
    const waitBar = async (re, ms) => { await until(async () => re.test((await bar()) || ""), ms); return bar(); };
    const state = () => w.evaluate(() => ({ ghost: [...document.querySelectorAll('[class*="ghost-text"]')].map((e) => e.textContent.replace(/\u00a0/g, " ")).join(""), dropdown: !!document.querySelector(".suggest-widget.visible"),
      text: [...document.querySelectorAll(".monaco-editor .view-line")].map((e) => e.textContent.replace(/\u00a0/g, " ")).join("\n") }));
    const ghost = (ms = 2500) => until(async () => (await state()).ghost, ms);
    const focus = async () => { await w.click(".monaco-editor", { timeout: 5000, position: { x: 300, y: 70 } }); };
    const clear = async () => { await w.keyboard.press("Escape"); await w.keyboard.press("ControlOrMeta+a"); await w.keyboard.press("Delete"); await sleep(300); };
    const type = (t, delay = 45) => w.keyboard.type(t, { delay });
    // Escape closes mssql's list, which would take the Enter.
    const typeLines = async (text) => { for (const [i, line] of text.split("\n").entries()) { if (i) { await w.keyboard.press("Escape"); await w.keyboard.press("Enter"); } await type(line); } };
    /** Clicks right of the end of the line that contains the text. */
    const clickAfter = async (text) => { const line = w.locator(".monaco-editor .view-line", { hasText: text }).first().locator("xpath=./span");
      // There is no box while VS Code redraws the line.
      const box = await until(() => line.boundingBox(), 3000); await w.mouse.click(box.x + box.width + 40, box.y + box.height / 2); };
    const open = async (f) => { await w.keyboard.press("ControlOrMeta+p"); await sleep(300); await w.keyboard.type(f); await sleep(700); await w.keyboard.press("Enter"); await sleep(500); };
    const connect = async (name) => { await w.locator(".statusbar-item", { hasText: "Connect to MSSQL" }).first().click({ timeout: 8000 }); await pick(name); };
    const pick = async (name) => { await w.locator(".quick-input-widget .monaco-list-row", { hasText: name }).first().click({ timeout: 8000 }); };
    const mssqlItem = (db) => w.locator(".statusbar-item", { hasText: new RegExp(`^\\s*${db}\\s*$`) }).first();
    const connected = (db) => mssqlItem(db).waitFor({ timeout: 15000 });
    const allow = async (label = "Allow") => { await ourItem().click(); const b = w.locator(".monaco-dialog-box .monaco-button", { hasText: new RegExp(`^${label}$`) }); await b.first().waitFor({ timeout: 6000 }); await shot("dialog"); await b.first().click(); };
    const ready = async () => { await connect("podp-podpowiadasie_test"); await connected("podpowiadasie_test"); await allow(); return waitBar(READY, 15000); };
    await w.waitForSelector('.tab[data-resource-name="t.sql"]', { timeout: 30000 });
    await until(async () => (await bar()) !== undefined, 25000); await w.click('.tab[data-resource-name="t.sql"]'); await sleep(1500);
    try { await scenarios[NAME]({ w, app, shot, bar, barText, ourItem, waitBar, state, ghost, focus, clear, type, typeLines, clickAfter, open, connect, pick, connected, mssqlItem, allow, ready, check, sleep, until, settings, save, user, ws, Q, profile }); }
    catch (e) { failed++; console.log("FAIL scenario stopped:", e.message.slice(0, 500)); }
    await shot("end");
    const logs = []; const walk = (d) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else if (/podpowiadasie.*\.log$/.test(p)) logs.push(p); } }; walk(path.join(user, "logs"));
    for (const l of logs) console.log("LOG " + fs.readFileSync(l, "utf8").trim().split("\n").map((x) => x.replace(/^\S+ \S+ /, "")).slice(-8).join("\n    "));
  } finally { await Promise.race([app.close(), sleep(4000)]); }
}
async function runAll() {
  const names = Object.keys(scenarios);
  const run = (name) => new Promise((done) => {
    let output = ""; const child = spawn(process.execPath, [import.meta.filename, name]);
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => (output += d));
    child.on("close", (code) => { console.log(`=== ${name}: ${code ? "FAILED" : "passed"}\n${output}`); done(code); });
  });
  const codes = []; const worker = async () => { for (let n = names.shift(); n; n = names.shift()) codes.push(await run(n)); };
  await Promise.all([worker(), worker(), worker()]);
  return codes.filter(Boolean).length;
}
if (!VSCODE || !EXTENSIONS) { console.error("Set PODPOWIADASIE_VSCODE and PODPOWIADASIE_EXTENSIONS, see README.md"); process.exit(2); }
if (NAME && !scenarios[NAME]) { console.error(`Unknown scenario. Known: ${Object.keys(scenarios).join(", ")}`); process.exit(2); }
(NAME ? main().then(() => failed) : runAll()).then((n) => process.exit(n ? 1 : 0), (e) => { console.log("FAIL start:", e.message.slice(0, 600)); process.exit(1); });
