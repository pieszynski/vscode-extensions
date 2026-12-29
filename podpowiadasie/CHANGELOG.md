# Change Log

All notable changes to the "podpowiadasie" extension will be documented in this file.

## [Unreleased]

### Added

- Join conditions after `ON`, shown as ghost text and accepted with `Tab`. They come from foreign keys, or from matching column names if there are none
- Suggestions while typing `ON`, and after clicking behind an `ON` that has no condition yet
- Suggestions from the database named in a `use` statement above the cursor, even before it runs
- Status bar item that shows whether suggestions are ready, and what to do if they aren't
- Commands `Allow access to MSSQL connections` and `Refresh database schema`
- Settings to turn suggestions off, ignore column names, and change how often the schema is checked
- Polish translation
