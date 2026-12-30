# PRD: `podpowiadasie`

SQL Server code completion for VS Code, shown as ghost text and in the suggestion list.

- **Status:** works in the editor, trying out queries from table names, release on hold, see [section 10](#10-plan)
- **Date:** 2026-12-30
- **Requires:** Microsoft's [`ms-mssql.mssql`](https://marketplace.visualstudio.com/items?itemName=ms-mssql.mssql) extension

## 1. Problem

Writing a join means remembering which columns connect two tables, or stopping to look them up. The database usually knows the answer already, through its foreign keys.

## 2. Goal

When the user reaches `ON` in a join, suggest the condition as grey text that `Tab` accepts:

```sql
select a.name, b.street from [user] as a join address b on ▮
                                                           a.id = b.userid
```

Suggestions must be fast, come from the connected database and work without AI.

**Joins are only the first completion.** The product is a general SQL Server completion extension, so names, settings and code structure must not assume joins. Likely next steps are in [section 11](#11-roadmap).

## 3. Decisions (Q&A)

| # | Question | Decision |
|---|---|---|
| Q1 | How do we work out the join columns? | Foreign keys first, then name matching if the two tables have no foreign key. No AI. |
| Q2 | Where does the suggestion appear? | Join conditions after `ON`, and queries from table names on a line of their own. |
| Q3 | What if the file isn't connected? | No ghost text or popups. A status bar item shows it, and clicking it starts the mssql connect command. |
| Q4 | Who is it for? | Everyone, through the public Marketplace. |
| Q5 | What if several joins are possible? | Show the best one. VS Code's next/previous inline suggestion keys cycle through the rest. |
| Q6 | How do we notice schema changes? | Load on connect, then run a light check and reload only if something changed. Also a manual refresh command. |
| Q7 | Which language? | TypeScript, bundled with esbuild. Confirmed after checking that it doesn't add build steps. |
| Q8 | What is it called? | `podpowiadasie` |
| Q9 | How is it built locally? | Two steps, `npm ci` and `npm run package`, with nothing installed globally except Node.js. |
| Q10 | Is this only about joins? | No, joins are the start. Each kind of completion is a separate module on a shared base. |
| Q11 | Do we still suggest if the user has started typing after `ON`, e.g. `on a.`? | Yes, as long as what they typed matches the start of a candidate. |
| Q12 | When do we ask for access to connections? | Only when the user clicks the status bar item or runs a command, never as a surprise popup. The item is highlighted until access is approved, because it is easy to miss. |
| Q13 | What if the connection isn't saved in mssql? | Show "save connection" in the status bar, with an explanation in the tooltip. |
| Q14 | Which licence? | AGPL-3.0-only, same as `uzywasie`. |
| Q15 | What if the user starts with the new table, e.g. `on b.`? | Suggest the flipped condition, `b.userid = a.id`. |
| Q16 | What if the script has `use sales`, but the user hasn't run it yet? | Below the `use`, suggest from `sales`, because that is where the script will run. If `sales` can't be opened, keep the file's own database. |
| Q17 | Do we suggest when the user only places the cursor after `ON`? | Yes, after a mouse click, if there is no condition yet. Not when moving with the arrow keys, because ghost text would flash by. |
| Q18 | How is it installed without internet access? | From two `.vsix` files: Microsoft's mssql package for the given system, which includes its database service, and ours. Tested on Linux with no network. The steps are in `README.md`. |
| Q19 | Can we turn off mssql's suggestions? | Not on their own, because VS Code can't tell extensions apart here. Instead, lists don't open while typing in SQL files. `Ctrl+Space` still opens them, and a command brings them back. This is a default in our `package.json`. Only a `[sql]` block in the user's or workspace's settings wins over it. A plain `editor.quickSuggestions` doesn't, because VS Code ranks language-specific defaults higher. |
| Q20 | How can a user write a whole query quickly? | Type table names on a line of its own: `user,address`. No keyword such as `:join`, because the comma is enough and no T-SQL statement starts like that. Table names in the list make it easy to discover. |
| Q21 | Does it have to work alongside GitHub Copilot? | No, it is for people who don't use Copilot. |
| Q22 | How does the user pick something other than a plain `select`? | With a colon after the tables, `user,address:`, which lists operations. Letters after it filter the list, so `:s` shows only selects. Without a colon nothing changes. |
| Q23 | Which table does an operation change? | The first one. |
| Q24 | Where does `merge` take its rows from? | Usually from another table, so the second table is the source. |
| Q25 | Does `merge` compare the primary key even if it is an identity? | Yes, and the list has an entry for each other way to match, so the user can pick. |
| Q26 | Can `insert` take its rows from another table? | Yes, `address,user:i` inserts into `address` from `user`. |
| Q27 | How does the user pick a kind of `select`? | `:s` lists them all, with 30 rows for `top`. `:s58` gives `top 58`, and `:sc` gives `count(*)`. |
| Q28 | How does the user keep track of the columns in a long `insert`? | Grey text names the column of the value at the cursor, empty or not. It can't be accepted, because the name is never the value. |

## 4. Scope

### In the first version

- `JOIN ... ON` with any join type that takes `ON`, in `SELECT`, `UPDATE` and `DELETE`
- Tables with or without an alias, with or without a schema, with or without `[brackets]`
- Queries with several joins, where the new table can join to any earlier table that SQL Server allows in that `ON`. Tables separated by a comma are not allowed there.
- Foreign keys with several columns
- Self-joins, e.g. `employee.manager_id` to `employee.id`
- Unfinished SQL, and files with several statements
- Whole queries from table names, see [section 5.4](#54-queries-from-table-names)

### Not in the first version

- Suggesting tables after `JOIN`, or typing `ON` for the user
- CTEs, subqueries used as tables, temp tables, table variables and synonyms
- Tables in other databases or on linked servers
- `MERGE ... USING ... ON`
- Left joins and filters in queries from table names
- AI suggestions
- Working offline from a saved schema

In unsupported cases the extension shows nothing.

## 5. Behaviour

Sections 5.1 to 5.3 describe the join completion, and section 5.4 queries from table names. The other sections apply to the whole extension.

### 5.1 Finding candidates

1. **Foreign keys**, in either direction. A key with several columns produces the whole condition, joined with `AND`.
2. **Names**, only if the two tables have no foreign key between them. One side must be a single-column primary key, and the data types must be comparable without converting between numbers and text. Case and underscores are ignored, and regular English plurals of the table name are allowed (`users`, `addresses`, `categories`). Either:
   - the other column is the table name plus the key name: `user.id` matches `userid`, `user_id` and `UserId`
   - both columns have the same specific name: `user.user_id` matches `address.user_id`. Generic names such as `id`, `code` or `name` don't count.

It never suggests `a.id = b.id` from names alone, or a column joined to itself in a self-join.

Tables written without a schema are looked up in the user's default schema, then in `dbo`.

### 5.2 Ranking

1. Foreign keys before name matches
2. Then the most recently joined table first
3. Then the order of the foreign key or matched column in its table
4. In a self-join, the direction where the earlier table holds the foreign key comes first: `e.manager_id = m.id`

### 5.3 Inserted text

- The earlier table goes on the left: `a.id = b.userid`. If the user starts with the new table, as in `on b.`, the sides are flipped: `b.userid = a.id`.
- Use the alias if there is one, otherwise the table name as the user wrote it.
- Add `[brackets]` only where a name needs them, including a table name the user wrote without them.
- Write `AND` in capitals if the user wrote `ON` in capitals, otherwise `and`.
- Add a space first if the cursor is directly after `ON`.

When the user types a space after `ON`, or the dot of `on b.`, and there is a suggestion, close the IntelliSense dropdown if it would hide the ghost text. `Ctrl+Space` opens it again, and so does a letter if automatic lists are on. Without this, the dropdown sometimes stays open and `Tab` replaces `on` with `OUTER JOIN`.

The same conditions are the first entries of the suggestion list, so the list and the ghost text agree.

### 5.4 Queries from table names

`user,address` becomes:

```sql
select *
from [user] u
join address a on u.id = a.userid
```

**Where it applies**

- On one line with nothing after the cursor, at the start of a statement. That is the start of the file, after `;` or `GO`, or after an empty line if the names aren't indented. Comments may come in between. An empty line after `,` or `(` doesn't count, because the statement above goes on.
- Not for a finished keyword such as `go`, `begin` or `as`, so that `Enter` still gives a new line.

**The list**

- It opens by itself after two letters, or after a comma, but only if a table matches. It closes when none does. `Esc` keeps it closed until the next name, or until this one is deleted. With automatic lists on, VS Code opens and closes it by itself.
- Order: finished queries, related tables with their condition, other tables.
- Right after a comma, only related tables are shown if there are any. Relations found only by column names are checked for the first 2,000 matching tables, foreign keys for all.
- Entries of other extensions can't be removed, so they follow ours.

**The query**

- Conditions follow sections 5.1 and 5.2. If there are several, each gets its own entry, up to 6.
- A table that isn't related to the ones before it moves back until it is. If it never is, the user fills in the condition.
- Aliases are the initials of the name, such as `ol` for `order_line`. A number is added to repeated ones and reserved words.
- `*` is selected, so the user can type the columns straight away.

#### Operations after a colon

Tables go on the left of the colon, the operation on the right. `▮` marks where the user types next.

| Typed | Tables | Entries |
|---|---|---|
| `user,address:` | 1 or more | All operations that fit the number of tables, in the order of this table |
| `user,address:s` | 1 or more | `select *`, `select top 30`, `select count(*)` |
| `user,address:s58` | 1 or more | `select top 58` |
| `user,address:sc` | 1 or more | `select count(*)` |
| `address:i` | 1 | `insert` with `values` |
| `address,user:i` | 2 | `insert` into `address` from `user` |
| `address,user:u` | 1 or more | `update` of `address` |
| `address,user:d` | 1 or more | `delete` from `address` |
| `user,user_import:m` | 2 | `merge` into `user` from `user_import` |

**Rules**

- Letters match the start of the operation's name or the first letters of its words, whatever the case: `s` and `sc` both find `select count(*)`. Digits after `s` are the number of rows for `top`, 30 without them.
- If the tables can be joined in several ways, the list shows every operation for the best one, then for the others.
- The first table is the one that changes. The other tables are joined as in a `select`.
- `set` and `where` are left empty. If the user runs an unfinished `update` or `delete`, it is a syntax error and changes nothing.
- `merge` doesn't use foreign keys, because they connect related rows, not the same row. It compares the primary key of the first table with columns of the same name in the second. An identity key is compared too.
- `merge` has one entry for each way to match, in this order: primary key, each unique index whose columns are all in the second table, and an empty condition for the user to fill in. Filtered and disabled indexes don't count.
- `merge` writes only columns that both tables have, by the same names as `insert` below. It never updates the primary key or the columns it matches on, and leaves out `when matched` if only such key columns are shared. If no shared column can be written, both branches are left for the user to fill in.
- `insert` from another table fills in what it can and leaves the rest empty:
  - If the tables are related, the columns of the join condition, and columns with the same specific name. Generic names such as `id` or `name` don't count, as in section 5.1, because `address.id` isn't `user.id`.
  - If they aren't related, as with an import table, all columns with the same name. Tables count as related by their column names even if `join.nameMatching` is off.
  - A table with a whole key of the first one, and no other primary key, counts as an import table even if section 5.1 finds a condition. If its key has only generic names, such as `id`, it doesn't.
  - Names are compared without case and underscores.
- `merge` never deletes rows. The user can add `when not matched by source`.
- Columns that can't be written, such as identity, computed and `rowversion` columns, are left out of `insert` and `merge`. A table with nothing else gets `insert into ... default values`.

**Not an operation**

- `retry:` is a `GOTO` label. We react only if every name on the left is a known table.
- `geography::Point`, because of the double colon.
- `:r` and `:setvar` are SQLCMD commands. They have no table before the colon.

**Expected text**

`user_import(id, name)` has the same columns as `user(id PK, name)`. No column is an identity.

`address:u`

```sql
update address
set ▮
where ▮
```

`address,user:u`

```sql
update a
set ▮
from address a
join [user] u on a.userid = u.id
where ▮
```

`address:d`

```sql
delete from address
where ▮
```

`address,user:d`

```sql
delete a
from address a
join [user] u on a.userid = u.id
where ▮
```

`address:i`

```sql
insert into address (id, userid, street)
values (▮)
```

`address,user:i`

```sql
insert into address (id, userid, street)
select ▮, u.id, ▮
from [user] u
```

`user,user_import:m`, first entry

```sql
merge into [user] as u
using user_import as ui on u.id = ui.id
when matched then
    update set name = ui.name
when not matched then
    insert (id, name) values (ui.id, ui.name);
```

### 5.5 Column names in INSERT

```sql
insert into [user] (id, name)
values (5, ▮name)
```

With many columns it is easy to lose track of the order, so grey text names the column that the value at the cursor goes into.

- It is a hint and not a suggestion. `Tab` must not write the name, and it moves to the next blank of our own `insert`.
- At an empty value it is right after the cursor. Otherwise it follows the whole value, e.g. `isnull(@a, 0) name`, or its part on the line of the cursor.
- Only the value at the cursor has one.
- For `values` with any number of rows, and for the columns of a `select`. Also in `merge`.
- Only if the SQL has a column list. The names come from there, so it works without a connection.

### 5.6 Status bar

Keep the text short, such as `podpowiadasie: allow access`. Explanations go into the tooltip.

Shown only while a `.sql` file is active. Until access is approved, mssql doesn't tell us whether the file is connected, so a new user sees "allow access" first. States where nothing works until the user acts have a warning colour: access not approved, connection not saved, and mssql too old.

| State | Click action |
|---|---|
| Not connected | Start the mssql connect command |
| Access not approved | Ask for access to mssql connections |
| Connection not saved | Explain that it must be saved in mssql |
| Loading schema | None |
| Ready: only a tick and the name, with the database and its number of tables in the tooltip | Refresh the schema |
| Error, or mssql is too old | Show the details |

### 5.7 Commands and settings

| Type | Name | Default | Purpose |
|---|---|---|---|
| Command | `podpowiadasie.allowAccess` | | Ask for access to mssql connections. In the command palette only while access is missing. |
| Command | `podpowiadasie.refreshSchema` | | Reload the schema now, or ask for access if it is missing |
| Command | `podpowiadasie.toggleAutomaticLists` | | Turn lists that open while typing in SQL files on or off, in the user's settings |
| Setting | `podpowiadasie.enabled` | `true` | Turn all suggestions on or off |
| Setting | `podpowiadasie.join.enabled` | `true` | Turn join suggestions on or off |
| Setting | `podpowiadasie.join.nameMatching` | `true` | Allow name matches when there is no foreign key |
| Setting | `podpowiadasie.shorthand.enabled` | `true` | Turn queries from table names on or off |
| Setting | `podpowiadasie.insert.enabled` | `true` | Turn column names in `INSERT` on or off |
| Setting | `podpowiadasie.schemaCheckInterval` | `5` | Minutes between light checks, `0` turns them off |

Each later completion gets its own group of settings, like `podpowiadasie.join.*`.

Texts are in English and Polish, like `uzywasie`.

## 6. Technical approach

### 6.1 Connection through mssql

Checked against the `vscode-mssql` source on 2026-12-29:

- Use `getSharedConnectionsApi(1)`. It is present in 1.47.0, 1.48.0 and 1.48.1. The older `connectionSharing` API is deprecated and shows users a warning.
- VS Code asks the user to approve access. Tokens last one hour, so request a session for each use.
- `connect()` opens a **separate** connection for our queries, so we don't interfere with the user's own session.
- `connect()` finds connections by ID among the **saved** ones, so an unsaved connection may not work.
- `onDidChangeActiveEditorConnection` fires on connect, disconnect, editor change and database change, including `USE`.
- `extensionDependencies` installs mssql automatically but can't require a minimum version. Check for the API at startup and ask the user to update if it is missing.

### 6.2 Parts

| Part | Job | Used by |
|---|---|---|
| Connection | Access approval, connecting and change events | Shared |
| Schema cache | Tables, columns, types, which columns can't be written, primary, unique and foreign keys, kept in memory per connection and database | Shared |
| SQL context | Small tolerant tokenizer that reports the current statement, the clause the cursor is in, and the tables and aliases in scope | Shared |
| Inline provider | The only one registered for the `sql` language. Asks each completion module for candidates, then ranks and shows them. | Shared |
| List provider | Puts our entries at the top of the suggestion list, and opens it for queries from table names | Shared |
| Join completion | Finds join conditions when the cursor is after `ON` | Join only |
| Shorthand | Recognises table names on a line of their own and lists tables and statements. Uses the join completion for the conditions. `statements.ts` writes the SQL. | Queries from table names only |
| Insert hint | Finds the column of the value at the cursor and shows its name | Column names in `INSERT` only |

A completion module takes the SQL context and the schema, and returns ranked candidates. It has no VS Code or database dependency, so it is easy to test. Adding a completion means adding a module and its settings, with small additions to the shared parts if it needs more information.

Keep this to a plain interface and a list of modules. No plugin system, and nothing built for a completion we haven't specified yet.

We write our own tokenizer because the SQL is unfinished while the user types, and full parsers generally expect complete statements.

### 6.3 Schema loading

- Read from the `sys` catalog views. Never read table data or change anything.
- Light check: compare the count, latest `modify_date` and a checksum of the relevant `sys.objects` rows. Run it only when a `.sql` file is in use and the interval has passed.
- Keep the old schema in use until the new one is ready.
- If the user has typed or clicked after `ON` and is waiting when a schema becomes ready, show the suggestion without another key press.
- For a database named by `use`, first ask over the file's own connection whether it can be opened, because mssql shows an error popup when connecting fails.
- Users see only objects they have permission to see, so suggestions may be incomplete.
- Give up after 60 seconds, because uncommitted schema changes of other users can block our queries.
- mssql's own query settings apply to us. A low `mssql.query.rowCount` can cut the schema short.

## 7. Quality requirements

- **Speed:** a suggestion takes under 50 ms once the schema is loaded, and typing never waits for the database.
- **Size:** loads a database with 5,000 tables without freezing the editor. Measured: 2.5 seconds, with typing unaffected.
- **Privacy:** no telemetry of our own, no network calls other than through mssql, nothing about the schema written to disk. mssql records its own telemetry about API use.
- **Easy to build:** a fresh clone builds with `npm ci` and `npm run package`. `vsce` is a dev dependency, and `vscode:prepublish` does the type check and bundling. F5 starts debugging without manual steps.
- **Quiet:** errors go to the status bar and an output channel, not popups.

### Acceptance examples

Tables: `user(id PK)`, `address(id PK, userid)`, `orders(id PK, created_by, updated_by)`. Both `orders` columns are foreign keys to `user.id`. `address` has no foreign key unless stated.

| Input, cursor at the end | Expected |
|---|---|
| `from [user] as a join address b on `, foreign key exists | `a.id = b.userid` |
| Same, without the foreign key | `a.id = b.userid` from names |
| Same, with name matching off | Nothing |
| `from [user] join address on ` | `[user].id = address.userid` |
| `from [user] u join orders o on ` | `u.id = o.created_by`, then `u.id = o.updated_by` when cycling |
| `from address a join orders o on ` | Nothing |
| `-- join address b on ` | Nothing, it is a comment |
| `user,address` on a line of its own | The query in section 5.4 |
| `user,address:s58` on a line of its own | The same query with `select top 58 *` |
| `user,orders` on a line of its own | One query for `created_by` and one for `updated_by` |
| `use sales`, `go`, then any of these, connected to another database | The suggestion from `sales` |
| Any of these when not connected | Nothing, status bar shows "not connected" |

`user` is a reserved word in T-SQL, so a working query needs `[user]`. The extension should still accept it without brackets while typing.

## 8. Risks

| Risk | Plan |
|---|---|
| mssql's IntelliSense dropdown hides the ghost text | Confirmed and intermittent: 3 of 27 tries. Closing the dropdown when we have a suggestion fixed it, 0 of 49 tries. Keep an end-to-end test for it. |
| Users wonder where their suggestion lists went | Say so at the top of the README, and offer a command to bring them back |
| Microsoft adds the same feature. Its AI version is in private preview and off by default. | Stay fast, predictable and free of AI |
| The mssql API changes | Keep all mssql calls in one part of the code |
| Name matching suggests a wrong join | Strict rules, ranked below foreign keys, can be turned off |
| The light check misses a schema change | Tested with 24 kinds of change on SQL Server 2019, including renamed columns. Not tested on other versions or Azure SQL. Manual refresh is the fallback. |

## 9. Testing

| Level | What it covers | Needs |
|---|---|---|
| Unit | SQL context, join finder, ranking and the acceptance examples | Node.js only |
| Database | Catalog queries and change checks against real tables and keys | SQL Server |
| End to end | Real VS Code with mssql: approval, status bar, ghost text, `Tab`, cycling, the suggestion list, and queries from table names | VS Code, mssql and SQL Server |

- `test/schema.sql` creates the tables from the acceptance examples in its own database. See `README.md` for how to run each level.
- The local test server is SQL Server 2019, defined in `test/compose.yaml`. Catalog queries must work on that version.
- Microsoft's SQL Server container is x64 only. On an ARM machine it needs x64 emulation, such as Rosetta in Docker Desktop.
- GitHub Actions' `ubuntu-latest` runners are x64, so the database tests can also run there.

## 10. Plan

1. **Prototype (done 2026-12-29):** tested in VS Code 1.151.1 with mssql 1.48.1 and SQL Server 2019.
   - Ghost text, `Tab` and cycling work, connected and not connected.
   - Approval, connecting and reading foreign keys through mssql work. Connecting took 96 ms and the query 106 ms on a small test database.
   - After `on a.` the dropdown lists the columns of `a`. `Tab` takes the column first, and the ghost text then offers the rest.
2. **Core (done 2026-12-29):** SQL context, the module interface and the join completion, with unit tests for the acceptance examples.
   - SQL Server 2019 accepted all 19 queries completed by the core with the schema of the test database.
   - Finding joins takes about 0.1 ms with 5,000 tables. Reading a 1 MB script takes 7 to 30 ms, and up to about 120 ms for extreme cases.
   - Known limit: no suggestion while the cursor is inside a closed pair of brackets, e.g. `on a.[na▮]`. VS Code adds the closing bracket by itself, so this happens whenever the user types `[`. Accepted for now, because it matters only for names that need brackets.
3. **Integration (done 2026-12-29):** schema cache, change checks, status bar, commands and settings.
   - Tested end to end in VS Code: approval, cancelling and revoking it, suggestions, `Tab`, cycling, several files, switching databases, `use` in the script, settings, schema changes, errors and leftover connections.
   - Not tested yet: the "connection not saved" state in the real editor, the Polish texts on screen, and Windows.
4. **Queries from table names (built 2026-12-30):** kept after a first try. Next: use it on real databases, then decide on left joins, maybe as `user,address?`. Operations after a colon are specified in section 5.4, and built.
5. **Release (workflow added 2026-12-30):** `publish-podpowiadasie.yml` works like the one for `uzywasie`. It publishes version `1.0.<run number>` on every push to `main` that touches the extension's folder, so merging it is the first release. No Marketplace extension used the name `podpowiadasie` on 2026-12-29. Check again before publishing.

## 11. Roadmap

Not committed or in order. Each one gets its own Q&A before work starts.

- After `JOIN`, suggest a related table with alias and condition
- After the table name, suggest `ON` and the condition
- Column lists for `INSERT` and `GROUP BY`
- Joins with CTEs, temp tables and synonyms
