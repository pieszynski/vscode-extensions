# `podpowiadasie` extension

SQL Server code completion for VS Code: join conditions, whole queries from table names, and column names in `INSERT`. Works on top of Microsoft's [SQL Server (mssql)](https://marketplace.visualstudio.com/items?itemName=ms-mssql.mssql) extension, version 1.47 or later.

**It turns off suggestion lists that open while you type in SQL files**, including those of other extensions. `Ctrl+Space` still opens them. To get them back, run `podpowiadasie: Turn automatic suggestion lists in SQL files on or off` from the command palette.

## Join conditions

Type `ON` and a space, or click after an `ON` that has no condition yet, and press `Tab` to accept:

```sql
select a.name, b.street from [user] as a join address b on ▮
                                                           a.id = b.userid
```

If several joins are possible, `Alt+]` and `Alt+[` show the others. The same conditions are at the top of the list that `Ctrl+Space` opens.

## Queries from table names

On a line of its own, at the start of the file or after `;`, `GO` or an empty line, type the first two letters of a table and pick it from the list. After a comma, the list shows the tables related to it. When the names are complete, `Tab` turns them into a query:

```sql
user,address
```

```sql
select *
from [user] u
join address a on u.id = a.userid
```

You can also type the names without using the list. It works with one table or several, in any order. If two tables can be joined in several ways, the list has an entry for each, up to 6.

Add a colon to choose another statement. Letters after it narrow down the list:

| Type | To get |
|---|---|
| `user,address:` | A list of all statements |
| `user,address:s` | `select *`, `select top 30` or `select count(*)` |
| `user,address:s58` | `select top 58 *` |
| `user,address:sc` | `select count(*)` |
| `address:i` | `insert into address (...) values (...)` |
| `address,user:i` | `insert into address (...) select ... from [user]` |
| `address:u`, `address,user:u` | `update` of `address` |
| `address:d`, `address,user:d` | `delete` from `address` |
| `user,user_import:m` | `merge` into `user` from `user_import` |

The first table is the one that changes. `set` and `where` are left empty, so an unfinished `update` or `delete` is a syntax error and changes nothing.

For `merge`, the list has an entry for each way to find the same row in both tables: the primary key, every other unique key, and an empty condition for you to write. Only columns that both tables have are written, and no rows are deleted. If the second table looks related rather than a copy, for example an import table with an ID column of its own, general names such as `name` or `status` are left out, so check the columns.

## Column names in INSERT

Grey text shows which column the value at the cursor goes into:

```sql
insert into [user] (id, name)
values (5, ▮name)
```

Click on a value you have already written, and the name appears after it. It is only a hint, so `Tab` doesn't write it. It works for `values` and `select`, needs the column list in the SQL, and doesn't need a connection.

## Where suggestions come from

From the foreign keys in your database. If two tables have none, matching column names are used. No AI is involved, and nothing about your database is written to disk.

## First use

1. Open a `.sql` file and connect it with the mssql extension. The connection must be saved there.
2. Click the highlighted `podpowiadasie: allow access` in the status bar and approve access to your connections. The same command is in the command palette.

The status bar then shows `podpowiadasie` with a tick. Hover over it to see which database the suggestions come from. If there is a `use` statement above the cursor, that database is used, even before you run it.

## Commands and settings

* `podpowiadasie: Allow access to MSSQL connections` - needed once, and only listed until you approve
* `podpowiadasie: Refresh database schema` - reads tables and keys again. Changes are also noticed automatically every few minutes
* `podpowiadasie: Turn automatic suggestion lists in SQL files on or off` - changes your VS Code settings for SQL files. It replaces your own `[sql]` values of `editor.quickSuggestions` and `editor.suggestOnTriggerCharacters`
* `podpowiadasie.enabled` - turns all suggestions on or off. Lists still don't open while you type. To get them back, use the command above or disable the extension
* `podpowiadasie.join.enabled` - turns join suggestions on or off
* `podpowiadasie.join.nameMatching` - uses column names when there is no foreign key
* `podpowiadasie.shorthand.enabled` - turns queries from table names on or off
* `podpowiadasie.insert.enabled` - turns column names in `INSERT` on or off
* `podpowiadasie.schemaCheckInterval` - minutes between checks for schema changes, `0` turns them off

## Offline installation

Normally mssql downloads its database service when it first starts. Microsoft also publishes packages with the service included, for machines without internet access.

On a computer with internet access, get two files:

1. **mssql:** open its [latest release](https://github.com/microsoft/vscode-mssql/releases/latest) and download the `.vsix` for the offline machine's system, not the one without a system name:

   | System | File |
   |---|---|
   | Windows | `mssql-<version>-win-x64.vsix` or `win-arm64` |
   | macOS, Apple Silicon | `mssql-<version>-osx-arm64.vsix` |
   | macOS, Intel | `mssql-<version>-osx.vsix` |
   | Linux | `mssql-<version>-linux-x64.vsix` or `linux-arm64` |

2. **podpowiadasie:** find it in the Extensions view of VS Code, right-click it and choose `Download VSIX`. Or build it as described below.

Copy both files to the offline machine and install them:

```bash
code --install-extension mssql-<version>-<system>.vsix
code --install-extension podpowiadasie-<version>.vsix
```

Or use `Extensions: Install from VSIX...` in the command palette. `podpowiadasie` itself never downloads anything. On Linux, mssql's service also needs the ICU library, for example `libicu76` on Debian 13.

To update, install newer files the same way.

## Build

Needs Node.js 22.18 or later, and nothing else. Creates `podpowiadasie-<version>.vsix`.

```bash
npm ci
npm run package
```

## Tests

| Command | Needs |
|---|---|
| `npm test` | Node.js 22.18 or later |
| `npm run test:db` | SQL Server, started with `docker compose up -d` in the `test` folder |
| `npm run test:e2e` | SQL Server with `test/schema.sql` loaded, VS Code, and an extensions folder with mssql installed |

The end-to-end tests read two environment variables: `PODPOWIADASIE_VSCODE` is the path of the VS Code executable, and `PODPOWIADASIE_EXTENSIONS` is the extensions folder. They have only been run on Linux. The requirements are in [PRD.md](https://github.com/pieszynski/vscode-extensions/blob/main/podpowiadasie/PRD.md).
