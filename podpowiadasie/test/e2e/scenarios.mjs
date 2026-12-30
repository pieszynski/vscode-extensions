// Each scenario starts VS Code with an empty profile and two saved connections: podpowiadasie_test and master.
import fs from "node:fs";
import path from "node:path";
import { Connection, Request } from "tedious";

export const SERVER = "127.0.0.1", PASSWORD = "Podpowiada-Test1";
/** Tooltip of our status bar item once the schema is loaded, e.g. "Suggestions come from master (0 tables)." */
export const READY = /from \w+ \(\d+ tables?\)/;

const sql = (db, text) => new Promise((ok, no) => { const c = new Connection({ server: SERVER, authentication: { type: "default", options: { userName: "sa", password: PASSWORD } }, options: { database: db, port: 1433, trustServerCertificate: true, connectTimeout: 8000, requestTimeout: 60000, appName: "podp-e2e" } });
  const rows = []; c.connect((e) => { if (e) return no(e); const r = new Request(text, (e2) => { c.close(); e2 ? no(e2) : ok(rows); }); r.on("row", (x) => rows.push(x.map((v) => v.value))); c.execSqlBatch(r); }); });

/** Reads the suggestion list. */
const listOf = (w, until) => {
  /** Entries of the open list, with * at the selected one. */
  const rows = async (n = 8) => (await w.locator(".suggest-widget.visible .monaco-list-row").evaluateAll((r) => r.map((e) => (e.classList.contains("focused") ? "*" : "") + e.getAttribute("aria-label")))).slice(0, n);
  const first = async (re, ms = 4000) => !!(await until(async () => re.test((await rows(1))[0] ?? ""), ms));
  const open = async () => (await w.locator(".suggest-widget.visible").count()) > 0;
  return { rows, first, open };
};

export const scenarios = {
  // From first use to accepted suggestion, plus the dropdown
  async basic({ shot, bar, barText, waitBar, state, ghost, focus, clear, type, w, ready, allow, connect, connected, check, sleep, Q }) {
    check("asks for access first", /allow access/.test(await bar()), await bar());
    await connect("podp-podpowiadasie_test"); await connected("podpowiadasie_test"); await sleep(500);
    await allow(); await waitBar(READY, 15000); check("ready after approval, with a short text", (await barText()) === "podpowiadasie", await barText()); check("the tooltip names the database", /from podpowiadasie_test \(8 tables\)/.test(await bar()), await bar()); await shot("ready");
    await focus(); await clear(); await type(Q); check("suggests a.id = b.userid", (await ghost()) === "a.id = b.userid", await state()); await shot("ghost");
    await w.keyboard.press("Tab"); await sleep(400); check("Tab accepts", (await state()).text === Q + "a.id = b.userid", (await state()).text);
    await clear(); await type("select * from [user] u join orders o on "); const first = await ghost(); await w.keyboard.press("Alt+]"); await sleep(600);
    check("cycles two foreign keys", first === "u.id = o.created_by" && (await state()).ghost === "u.id = o.updated_by", [first, (await state()).ghost]);
    await clear(); await type("select * from [user] a join address b on b."); check("flipped for b.", /userid = a\.id$/.test((await ghost()) || ""), await state()); await shot("flipped");
    await clear(); await type(Q); await ghost(); await w.keyboard.press("Control+Space"); await sleep(1500); check("Ctrl+Space keeps the dropdown open", (await state()).dropdown, await state());
  },
  async dropdown({ settings, save, state, ghost, focus, clear, type, w, ready, check, sleep, shot, Q }) {
  Object.assign(settings, { "[sql]": { "editor.quickSuggestions": { other: "on", comments: "off", strings: "off" }, "editor.suggestOnTriggerCharacters": true } }); save();
  await ready(); await focus();
  for (const [sql, want] of [["select * from [user] a join address b on b.", "userid = a.id"], ["select * from [user] a join address b on a.", "id = b.userid"], ["select * from [user] u join orders o on o.", "created_by = u.id"]]) {
    await clear(); await type(sql); await sleep(1500); const s = await state(); check("ghost after " + sql.slice(-5), s.ghost === want, s); }
  await clear(); await type("select * from [user] a join address b on b."); await sleep(1200); await w.keyboard.press("Tab"); await sleep(400); check("Tab after b.", (await state()).text.endsWith("on b.userid = a.id"), (await state()).text);
  await clear(); await type("select * from [user] a join address b on b."); await sleep(1200); await w.keyboard.press("Control+Space"); await sleep(1200); check("Ctrl+Space after b. stays open", (await state()).dropdown);
  await clear(); await type("select * from [user] a join address b on b."); await sleep(900); await type("s"); await sleep(1200); await shot("letter"); check("column list returns on typing a letter", (await state()).dropdown, await state());
  let bad = 0; for (let i = 0; i < 5; i++) { await clear(); await type(Q, 70); await sleep(600); const s = await state(); if (s.dropdown || !s.ghost) bad++; } check("typed 5 times, dropdown never hides it", bad === 0, bad);
  },
  async files({ mssqlItem, state, ghost, focus, clear, type, w, ready, connected, waitBar, bar, open, check, sleep, settings, save, pick, Q }) {
    await ready(); await open("u.sql"); check("mssql connects the second file, we follow", READY.test(await waitBar(READY, 8000)), await bar());
    await focus(); await type(Q); check("suggestion in the second file", (await ghost()) === "a.id = b.userid");
    await mssqlItem("podpowiadasie_test").click(); await pick("master"); await connected("master"); await sleep(400);
    const master = /from master \(\d+ tables?\)/; check("shows the new database", master.test(await waitBar(master, 12000)), await bar());
    await focus(); await clear(); await type(Q); await sleep(900); check("nothing in the other database", !(await state()).ghost, await state());
    await open("t.sql"); await sleep(500); await focus(); await clear(); await type(Q); check("first file unaffected", (await ghost()) === "a.id = b.userid");
    for (let i = 0; i < 3; i++) { await open("u.sql"); await open("t.sql"); } await focus(); await clear(); await type(Q); check("right after quick switching", (await ghost()) === "a.id = b.userid", await bar());
    await open("n.txt"); await sleep(600); check("hidden in a text file", (await bar()) === undefined, await bar()); await open("t.sql"); await waitBar(READY, 5000);
    settings["podpowiadasie.join.nameMatching"] = false; save(); await sleep(1000); await focus(); await clear(); await type(Q); await sleep(700); check("name matching off", !(await state()).ghost);
    await clear(); await type("select * from [user] u join phone p on "); check("foreign key still works", (await ghost()) === "u.id = p.userid");
    settings["podpowiadasie.join.enabled"] = false; save(); await sleep(1000); await clear(); await type("select * from [user] u join phone p on "); await sleep(700); check("join setting off", !(await state()).ghost);
    settings["podpowiadasie.enabled"] = false; save(); await sleep(1000); check("item hidden when off", (await bar()) === undefined, await bar());
  },
  async changes({ state, ghost, focus, clear, type, ourItem, waitBar, bar, connect, connected, allow, check, sleep, until, settings, save, profile, shot }) {
    const DB = "podpowiadasie_e2e", drop = `if db_id('${DB}') is not null begin alter database ${DB} set single_user with rollback immediate; drop database ${DB} end`;
    await sql("master", drop); await sql("master", `create database ${DB}`);
    try {
      await sql(DB, "create table person (id int primary key); create table assets (id int primary key)"); settings["mssql.connections"].push(profile(3, DB)); save(); await sleep(800);
      await connect("podp-" + DB); await connected(DB); await allow(); await waitBar(READY, 12000); await focus();
      const J = (t) => `select * from person p join ${t} x on `;
      await type("select 1\n\nas"); await sleep(1200); await type("\n1"); await sleep(400); check("Enter after AS is a new line", (await state()).text === "select 1\n\nas\n1", (await state()).text); await clear();
      await type(J("pet")); await sleep(600); check("unknown table gives nothing", !(await state()).ghost);
      await sql(DB, "create table pet (id int primary key, person_id int references person(id))");
      await ourItem().click(); await sleep(300); await waitBar(READY, 8000); await sleep(1200); await focus(); await clear(); await type(J("pet")); check("click refreshes the schema", (await ghost()) === "p.id = x.person_id", await state());
      settings["podpowiadasie.schemaCheckInterval"] = 0.05; save(); await sql(DB, "create table car (id int primary key, owner_id int references person(id))"); await sleep(3500);
      await clear(); await type("select 1 "); await sleep(1800); await clear(); await type(J("car")); check("light check finds a new table", (await ghost()) === "p.id = x.owner_id", await state());
      await sql(DB, "exec sp_rename 'car.owner_id', 'driver_id', 'COLUMN'"); await sleep(3500); await clear(); await type("select 1 "); await sleep(1800); await clear(); await type(J("car")); check("light check finds a renamed column", (await ghost()) === "p.id = x.driver_id", await state());
      settings["podpowiadasie.schemaCheckInterval"] = 0; save(); await sleep(2500);
      const s = await sql("master", `select program_name, status, count(*) from sys.dm_exec_sessions where database_id = db_id('${DB}') and program_name <> 'podp-e2e' group by program_name, status`); console.log("sessions on the database:", JSON.stringify(s));
      await sql("master", drop); await ourItem().click(); check("error state when the database is gone", /error/.test(await waitBar(/error/, 15000)), await bar()); await shot("error");
    } finally { await sql("master", drop); }
  },
  async access({ state, ghost, focus, clear, type, w, ourItem, waitBar, bar, connect, connected, allow, check, sleep, settings, save, shot, Q }) {
    await connect("podp-podpowiadasie_test"); await connected("podpowiadasie_test"); await allow("Cancel"); await sleep(800); check("cancel keeps asking quietly", /allow access/.test(await bar()), await bar());
    await focus(); await type(Q); await sleep(700); check("nothing without access", !(await state()).ghost);
    check("the item is highlighted", await ourItem().evaluate((e) => e.classList.contains("warning-kind")));
    const palette = async (text) => { await focus(); await w.keyboard.press("F1"); await sleep(400); await w.keyboard.type(text); await sleep(900); return w.locator(".quick-input-widget .monaco-list-row").allTextContents(); };
    const before = await palette("podpowiadasie"); check("the palette offers access", before.some((x) => /Allow access/.test(x)), before);
    await w.locator(".quick-input-widget .monaco-list-row", { hasText: "Allow access" }).first().click(); const button = w.locator(".monaco-dialog-box .monaco-button", { hasText: /^Allow$/ }).first(); await button.waitFor({ timeout: 6000 }); await button.click();
    await waitBar(READY, 12000); await focus(); await clear(); await type(Q); check("works after allowing", (await ghost()) === "a.id = b.userid");
    check("no longer highlighted", !(await ourItem().evaluate((e) => e.classList.contains("warning-kind"))));
    const after = await palette("podpowiadasie"); check("the palette no longer offers access", after.some((x) => /Refresh/.test(x)) && !after.some((x) => /Allow access/.test(x)), after); await w.keyboard.press("Escape");
  },
  // Needs its own database, because it counts the sessions of everyone who uses it.
  async leak({ connect, connected, allow, ourItem, waitBar, bar, check, sleep, settings, save, profile }) {
    const DB = "podpowiadasie_e2e_leak", drop = `if db_id('${DB}') is not null begin alter database ${DB} set single_user with rollback immediate; drop database ${DB} end`;
    const count = async () => (await sql("master", `select program_name, count(*) from sys.dm_exec_sessions where database_id = db_id('${DB}') and program_name <> 'podp-e2e' group by program_name order by 1`));
    const total = (r) => r.reduce((n, x) => n + x[1], 0);
    await sql("master", drop); await sql("master", `create database ${DB}`);
    try {
      settings["mssql.connections"].push(profile(5, DB)); save(); await sleep(800);
      await connect("podp-" + DB); await connected(DB); await allow(); check("ready", READY.test(await waitBar(READY, 15000)), await bar());
      await sleep(2500); const before = await count();
      for (let i = 0; i < 8; i++) { await ourItem().click(); await sleep(900); await waitBar(READY, 5000); }
      await sleep(3000); const after = await count(); check("8 refreshes leave no extra sessions", total(after) <= total(before) + 1, { before, after });
    } finally { await sql("master", drop); }
  },
  async revoke({ ready, focus, type, ghost, state, w, waitBar, bar, check, sleep, shot, clear, Q }) {
    await ready(); await focus(); await type(Q); check("works before", (await ghost()) === "a.id = b.userid");
    await w.locator('.activitybar [aria-label^="Accounts"]').first().click(); await sleep(600);
    await w.locator(".monaco-menu .action-label", { hasText: "Shared connections" }).first().hover(); await sleep(900); await w.locator(".monaco-menu .action-label", { hasText: "Sign Out" }).first().click({ timeout: 4000 }); await sleep(900); await shot("signout");
    const b = w.locator(".monaco-dialog-box .monaco-button", { hasText: /Sign Out/ }); if (await b.count()) await b.first().click();
    check("asks for access again after sign out", /allow access/.test(await waitBar(/allow access/, 6000)), await bar());
    await focus(); await clear(); await type(Q); await sleep(800); check("no suggestions after sign out", !(await state()).ghost, await state());
  },
  async click({ ready, state, ghost, focus, clear, typeLines, clickAfter, w, check, sleep, shot }) {
    await ready(); await focus(); await clear(); await typeLines("select *\nfrom [user] a\njoin address b on\nwhere a.id = 1"); await sleep(600); check("nothing at the end of the script", !(await state()).ghost, await state());
    await clickAfter("join address"); check("a click after ON suggests", (await ghost()) === " a.id = b.userid", await state()); await shot("click");
    await clickAfter("from"); await sleep(700); check("gone after a click elsewhere", !(await state()).ghost, await state());
    await clickAfter("join address"); await ghost(); await w.keyboard.press("Control+Space"); await sleep(1300); check("Ctrl+Space opens the dropdown", (await state()).dropdown, await state()); await w.keyboard.press("Escape");
    await clickAfter("select"); await clickAfter("join address"); await ghost(); await w.keyboard.press("Tab"); await sleep(500); check("Tab accepts", (await state()).text.includes("join address b on a.id = b.userid\nwhere"), (await state()).text);
    await clear(); await typeLines("select * from [user] a join address b on\na.id = b.userid"); await clickAfter("join address"); await sleep(900); check("nothing if there is a condition already", !(await state()).ghost, await state());
  },
  async shorthand({ ready, state, focus, clear, type, typeLines, w, check, sleep, until, shot, settings, save }) {
    const { rows, first, open } = listOf(w, until), text = async () => (await state()).text;
    await ready(); await focus(); await clear();
    await type("us"); check("table first", await first(/^\*user,/), await rows()); await shot("1-table");
    await w.keyboard.press("Tab"); check("Tab takes the table, the query comes next", await first(/^\*select … from/), [await text(), await rows()]);
    await type(","); check("only related tables after the comma", await first(/^\*address/) && (await rows()).length === 4, await rows()); await shot("2-related");
    await type("ad"); check("narrows down", await until(async () => { const r = await rows(); return r.length === 1 && /^\*address/.test(r[0]); }, 4000), await rows()); await w.keyboard.press("Tab");
    check("then the whole query", await first(/^\*select … join.*u\.id = a\.userid/), [await text(), await rows()]); await shot("3-query");
    await w.keyboard.press("Tab"); await sleep(500); check("Tab writes it", (await text()) === "select *\nfrom [user] u\njoin address a on u.id = a.userid", await text());
    await type("u.name", 60); await sleep(400); check("the star was selected", (await text()).startsWith("select u.name\nfrom"), await text());
    await clear(); await type("user,address", 40); check("works without stopping", await first(/^\*select … join/), await rows()); await w.keyboard.press("Tab"); await sleep(500); check("Tab after fast typing", (await text()).endsWith("on u.id = a.userid"), await text());
    await clear(); await type("user,orders", 60); check("one entry for each foreign key", await until(async () => /created_by.*updated_by/.test((await rows(2)).join()), 4000), await rows());
    const all = async (...want) => until(async () => { const r = await rows(); return r.length === want.length && want.every((re, i) => re.test(r[i])); }, 4000);
    await clear(); await type("user,address:", 60); check("a colon lists all statements", await all(/^\*select \*/, /^select top 30/, /^select count/, /^insert/, /^update/, /^delete/, /^merge/), await rows()); await shot("4-kinds");
    await type("s"); await sleep(700); check("s leaves the kinds of select", await all(/^\*select \*/, /^select top 30/, /^select count/), await rows());
    await type("5"); check("a digit leaves only top", await all(/^\*select top 5\s/), await rows()); await type("8"); check("two digits", await all(/^\*select top 58\s/), await rows());
    await w.keyboard.press("Tab"); await sleep(500); check("Tab writes top 58", (await text()) === "select top 58 *\nfrom [user] u\njoin address a on u.id = a.userid", await text());
    await type("u.name", 60); await sleep(400); check("the star was selected after top", (await text()).startsWith("select top 58 u.name\nfrom"), await text());
    await clear(); await type("user, address:sc", 30); check("sc after fast typing, with a space after the comma", await all(/^\*select count/), await rows()); await w.keyboard.press("Tab"); await sleep(500); check("Tab writes count", (await text()) === "select count(*)\nfrom [user] u\njoin address a on u.id = a.userid", await text());
    await clear(); await type("address,user:i", 40); check("insert", await all(/^\*insert\s/), await rows()); await shot("5-insert"); await w.keyboard.press("Tab"); await sleep(500); await type("7"); await w.keyboard.press("Tab"); await sleep(200); await type("8"); await sleep(300);
    check("Tab moves through the values of insert", (await text()) === "insert into address (id, userid, street)\nselect 7, u.id, 8\nfrom [user] u", await text());
    await clear(); await type("address,user:u", 40); check("update", await all(/^\*update\s/), await rows()); await w.keyboard.press("Tab"); await sleep(500); await type("street = 1"); await w.keyboard.press("Tab"); await sleep(200); await type("u.id = 2"); await sleep(300);
    check("Tab moves from set to where", (await text()) === "update a\nset street = 1\nfrom address a\njoin [user] u on a.userid = u.id\nwhere u.id = 2", await text());
    await clear(); await type("order_line,shipment:m", 40); check("merge", await all(/^\*merge.*ol\.order_id = s\.order_id/, /^merge.*on …/), await rows()); await shot("6-merge"); await w.keyboard.press("Tab"); await sleep(500);
    check("Tab writes merge", (await text()) === "merge into order_line as ol\nusing shipment as s on ol.order_id = s.order_id and ol.line_no = s.line_no\nwhen not matched then\n    insert (order_id, line_no) values (s.order_id, s.line_no);", await text());
    await clear(); await type("address:d", 40); check("delete", await all(/^\*delete\s/), await rows()); await w.keyboard.press("Tab"); await sleep(500); await type("id = 3"); await sleep(300); check("the cursor is after where", (await text()) === "delete from address\nwhere id = 3", await text());
    await clear(); await type("us"); await first(/^\*user/); await w.keyboard.press("Tab"); await first(/^\*select … from/); await type(":"); check("a colon after a table from the list", await all(/^\*select \*/, /^select top 30/, /^select count/, /^insert/, /^update/, /^delete/), await rows());
    await w.keyboard.press("Escape"); await sleep(300); await type("s"); await sleep(900); check("Escape keeps the kinds closed", !(await open()), await rows());
    for (const t of ["retry:", "user::", "user:x"]) { await clear(); await type(t, 60); await sleep(1000); check("no list after " + t, !(await open()), await rows()); }
    await clear(); await type("us"); await first(/user/); await w.keyboard.press("Escape"); await sleep(300); await type("er"); await sleep(900); check("Escape keeps it closed", !(await open()), await rows());
    await clear(); await type("us"); await first(/^\*user/); await w.keyboard.press("Backspace"); await w.keyboard.press("Backspace"); await type("ad"); check("a list for the next name", await first(/^\*address/), await rows());
    await clear(); await type("user,address:s", 60); await w.keyboard.press("Backspace"); await type("i"); check("a list after correcting the operation", await first(/^\*insert\s/), await rows());
    await clear(); await type("address:u", 60); await first(/^\*update\s/); await w.keyboard.press("Tab"); await sleep(500); await w.keyboard.press("Control+Space"); await sleep(1500); await type("s"); await sleep(900); check("a list opened by the user stays open", await open(), await rows());
    await clear(); await w.keyboard.press("Control+Space"); await sleep(1500); await type("ad"); check("tables in a list that was already open", await first(/^\*address/), await rows());
    await clear(); await type("user,[address]", 60); check("a query after typing the brackets", await first(/^\*select … join/), await rows());
    for (const [t, opens] of [["select", false], ["sh", true], ["select * from us", false], ["select a.", false]]) { await clear(); await type(t, 90); await sleep(1100); check(`${opens ? "a" : "no"} list after ${t}`, (await open()) === opens, await rows(3)); }
    await clear(); await type("select * from us"); await sleep(1100); check("quiet elsewhere", !(await open()), await rows());
    await clear(); await typeLines("select 1\ngo\nuser,phone"); check("below other statements", await first(/^\*select … join/), await rows()); await w.keyboard.press("Enter"); await sleep(500); check("Enter works too", (await text()).endsWith("go\nselect *\nfrom [user] u\njoin phone p on u.id = p.userid"), await text());
    await clear(); await type("select * from [user] a join address b on "); await sleep(600); await w.keyboard.press("Control+Space"); check("Ctrl+Space puts our condition first", await first(/^\*a\.id = b\.userid/), await rows());
    await clear(); await type("select * from [user] u join orders o on "); await sleep(600); await w.keyboard.press("Control+Space"); await first(/^\*u\.id = o\.created_by/); await w.keyboard.press("ArrowDown"); await sleep(600); await w.keyboard.press("Tab"); await sleep(400); check("the second condition from the list", (await text()).endsWith("on u.id = o.updated_by"), await text());
    settings["editor.snippetSuggestions"] = "none"; save(); await sleep(1000); await clear(); await type("user,address", 60); check("queries with snippets turned off", await first(/^\*select … join/), await rows()); delete settings["editor.snippetSuggestions"]; save(); await sleep(1000);
  },
  // The command that turns automatic lists on and off
  async automatic({ ready, focus, clear, type, w, check, sleep, until, settings, save, user, ws }) {
    const { rows, open } = listOf(w, until), file = path.join(user, "User/settings.json");
    /** Returns the message, which Escape would close. */
    const toggle = async () => { await focus(); await clear(); await w.keyboard.press("F1"); await sleep(400); await w.keyboard.type("Turn automatic suggestion lists"); await sleep(900); await w.keyboard.press("Enter"); await sleep(1500); return (await w.locator(".notification-toast").allTextContents()).join(); };
    const opens = async (t = "select * from us") => { await focus(); await clear(); await type(t); await sleep(1300); return open(); };
    await ready(); check("off by default", !(await opens()));
    const on = await toggle(); check("the command turns them on", /now open while you type/.test(on) && (await opens()), on);
    check("we don't close automatic lists", await opens("ins"), await rows());
    const off = await toggle(); check("and off again", /now open only|no longer open/.test(off) && !(await opens()), off);
    // The user's own value for all lists, in the short form.
    settings["[sql]"] = { "editor.quickSuggestions": false }; save(); await sleep(1000); const own = await toggle(); check("on with one run, from the user's own value", /now open while you type/.test(own) && (await opens()), own);
    fs.mkdirSync(path.join(ws, ".vscode"), { recursive: true }); fs.writeFileSync(path.join(ws, ".vscode/settings.json"), JSON.stringify({ "[sql]": { "editor.quickSuggestions": { other: "off", comments: "off", strings: "off" } } })); await sleep(1500);
    const before = fs.readFileSync(file, "utf8"), message = await toggle(); check("says so if the workspace decides", /this workspace decide/.test(message), message); check("and leaves the user's settings alone", fs.readFileSync(file, "utf8") === before);
  },
  // Needs no connection.
  async insert({ state, focus, clear, type, typeLines, w, check, sleep, until, shot, settings, save }) {
    /** The hint is drawn by CSS, so it isn't in the text. */
    const hint = () => w.evaluate(() => [...document.querySelectorAll(".monaco-editor .view-line span")].map((e) => getComputedStyle(e, "::after").content).filter((c) => c && c !== "none" && c !== "normal").map((c) => c.replace(/^"|"$/g, "")).join("|"));
    const shows = (name) => until(async () => (await hint()) === name, 3000);
    await focus(); await clear(); await typeLines("insert into [user] (id, name, [birth date])\nvalues ("); check("first column", await shows("id"), await hint());
    await type("5"); await sleep(300); check("still there after a value", await shows("id"), await hint()); await shot("filled"); await type(","); check("second column", await shows("name"), await hint()); await shot("hint");
    const box = await w.evaluate(() => { const span = [...document.querySelectorAll(".monaco-editor .view-line span")].find((e) => /name/.test(getComputedStyle(e, "::after").content)); const c = document.querySelector(".monaco-editor .cursor").getBoundingClientRect(), r = span.getBoundingClientRect(); return { cursor: c.left, hintStart: r.left, hintEnd: r.right }; });
    check("the cursor is in front of the hint", Math.abs(box.cursor - box.hintStart) < 4, box);
    await type("'a, b', "); check("a comma in a string doesn't count", await shows("birth date"), await hint());
    await w.keyboard.press("Tab"); await sleep(300); check("Tab doesn't write the name", !(await state()).text.includes("birth date", 50), (await state()).text);
    await w.keyboard.press("ControlOrMeta+ArrowLeft"); await w.keyboard.press("ArrowLeft"); await w.keyboard.press("ArrowLeft"); await w.keyboard.press("ArrowLeft"); check("moving into a filled value", await shows("name"), await hint()); await shot("inside");
    await w.keyboard.press("ArrowUp"); check("gone when the cursor leaves", await shows(""), await hint());
    await clear(); await typeLines("insert into [user] (id, name)\nselect 1, "); check("select list", await shows("name"), await hint());
    const look = () => w.evaluate(() => { const s = [...document.querySelectorAll(".monaco-editor .view-line span")].map((e) => getComputedStyle(e, "::after")).find((c) => /name/.test(c.content)); return s && { color: s.color, border: s.borderTopWidth + " " + s.borderTopStyle + " " + s.borderTopColor }; });
    const visible = (l) => !!l && !/^rgba\(.*, 0\)$/.test(l.color); const dark = await look(); check("the hint has a colour", visible(dark), dark);
    for (const theme of ["Default High Contrast", "Default High Contrast Light"]) { settings["workbench.colorTheme"] = theme; save(); await sleep(2500); const l = await look(); check("and in " + theme, visible(l) && l.color !== dark?.color, l); await shot(theme.replaceAll(" ", "-")); }
    delete settings["workbench.colorTheme"]; save(); await sleep(2000);
    settings["podpowiadasie.insert.enabled"] = false; save(); check("setting off", await shows(""), await hint());
  },
  // The file stays connected to master, because nothing here runs the script.
  async use({ connect, connected, allow, waitBar, bar, state, ghost, focus, clear, type, typeLines, clickAfter, w, check, sleep, shot, Q }) {
    const inTest = /from podpowiadasie_test \(8 tables\)/, inMaster = /from master \(\d+ tables?\)/;
    const PASTED = "podpowiadasie_e2e_use1", CLICKED = "podpowiadasie_e2e_use2";
    const drop = [PASTED, CLICKED].map((db) => `if db_id('${db}') is not null begin alter database ${db} set single_user with rollback immediate; drop database ${db} end`).join("; ");
    await sql("master", drop);
    try {
      for (const db of [PASTED, CLICKED]) { await sql("master", `create database ${db}`); await sql(db, "create table person (id int primary key); create table pet (id int primary key, person_id int references person(id))"); }
      await connect("podp-master"); await connected("master"); await allow(); check("starts in master", inMaster.test(await waitBar(inMaster, 15000)), await bar());
      await focus(); await clear(); await type(Q); await sleep(900); check("nothing without USE", !(await state()).ghost, await state());
      await clear(); await typeLines("use podpowiadasie_test\ngo\n\n" + Q); check("suggests from the database in USE", (await ghost(600)) === "a.id = b.userid", await state());
      check("shows that database", inTest.test(await bar()), await bar()); await connected("master"); await shot("use");
      await w.keyboard.press("Tab"); await sleep(400); check("Tab accepts", (await state()).text.endsWith("on a.id = b.userid"), (await state()).text);
      await w.keyboard.press("ControlOrMeta+Home"); check("master again above the USE", inMaster.test(await waitBar(inMaster, 5000)), await bar());
      // Pasted, so the schema can't be ready when the user reaches the end.
      await clear(); await w.keyboard.insertText(`use ${PASTED}\ngo\nselect * from person p join pet x on`); await w.keyboard.press("Space"); const early = (await state()).ghost;
      check("appears by itself once the schema is ready", !early && (await ghost(8000)) === "p.id = x.person_id", [early, await state()]);
      await clear(); await w.keyboard.insertText(`use ${CLICKED}\ngo\nselect * from person p join pet x on\nwhere 1 = 1`); await clickAfter("join pet"); const atClick = (await state()).ghost;
      check("also after a click", !atClick && (await ghost(8000)) === " p.id = x.person_id", [atClick, await state()]);
      await clear(); await typeLines("use podpowiadasie_missing\ngo\n\n" + Q); await sleep(2500);
      check("a missing database changes nothing", inMaster.test(await bar()) && !(await state()).ghost, [await bar(), await state()]);
      check("and shows no popups", (await w.locator(".notification-toast").count()) === 0, await w.locator(".notification-toast").allTextContents()); await shot("missing");
    } finally { await sql("master", drop); }
  },
};
