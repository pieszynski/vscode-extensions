# `podpowiadasie` extension

SQL Server code completion for VS Code, shown as ghost text. Works on top of Microsoft's [SQL Server (mssql)](https://marketplace.visualstudio.com/items?itemName=ms-mssql.mssql) extension, version 1.47 or later.

So far it completes join conditions. Type `ON` and a space, or click after an `ON` that has no condition yet, and press `Tab` to accept:

```sql
select a.name, b.street from [user] as a join address b on ▮
                                                           a.id = b.userid
```

Suggestions come from the foreign keys in your database. If two tables have none, matching column names are used. No AI is involved, and nothing about your database is written to disk.

## First use

1. Open a `.sql` file and connect it with the mssql extension. The connection must be saved there.
2. Click the highlighted `podpowiadasie: allow access` in the status bar and approve access to your connections. The same command is in the command palette.

The status bar then shows `podpowiadasie` with a tick. Hover over it to see which database the suggestions come from. If there is a `use` statement above the cursor, that database is used, even before you run it.

If several joins are possible, `Alt+]` and `Alt+[` show the others.

## Commands and settings

* `podpowiadasie: Allow access to MSSQL connections` - needed once, and only listed until you approve
* `podpowiadasie: Refresh database schema` - reads tables and keys again. Changes are also noticed automatically every few minutes
* `podpowiadasie.enabled` - turns all suggestions on or off
* `podpowiadasie.join.enabled` - turns join suggestions on or off
* `podpowiadasie.join.nameMatching` - uses column names when there is no foreign key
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

Needs Node.js only. Creates `podpowiadasie-<version>.vsix`.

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

The end-to-end tests read two environment variables: `PODPOWIADASIE_VSCODE` is the path of the VS Code executable, and `PODPOWIADASIE_EXTENSIONS` is the extensions folder. They have only been run on Linux. The requirements are in [PRD.md](PRD.md).
