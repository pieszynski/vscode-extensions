# Change Log

All notable changes to the "podpowiadasie" extension will be documented in this file.

## [Unreleased]

### Added

- Join conditions after `ON`, shown as ghost text and accepted with `Tab`. They come from foreign keys, or from matching column names if there are none
- Whole queries from table names: `user,address` becomes a `select` with a join. A list offers matching and related tables while you type
- Join conditions at the top of the list opened with `Ctrl+Space`
- Suggestions while typing `ON`, and after clicking behind an `ON` that has no condition yet
- Suggestions from the database named in a `use` statement above the cursor, even before it runs
- Status bar item that shows whether suggestions are ready, and what to do if they aren't
- Suggestion lists in SQL files no longer open while you type, unless you turn them back on with a command
- Commands `Allow access to MSSQL connections`, `Refresh database schema` and `Turn automatic suggestion lists in SQL files on or off`
- Settings to turn each kind of suggestion off, ignore column names, and change how often the schema is checked
- Polish translation
