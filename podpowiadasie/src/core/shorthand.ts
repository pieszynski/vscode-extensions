import { isRegularIdentifier, quoteIdentifier } from "./identifiers.ts";
import type { JoinCompletion, JoinCondition } from "./joinCompletion.ts";
import { STATEMENT_STARTS } from "./sqlContext.ts";
import { findOperations, PLAIN_SELECT, toSnippet, toText } from "./statements.ts";
import type { Join, Joins, Source } from "./statements.ts";
import { scanUntil, unquote } from "./tokenizer.ts";
import type { SchemaIndex, Table, TableRef } from "./types.ts";

// `user,address` on a line of its own turns into a SELECT that joins both tables. No T-SQL statement starts like this.
// `user,address:` lists the statements for these tables, and letters after the colon filter them.

/** The shorthand up to the cursor. */
export interface Shorthand {
    /** Where the first name starts. */
    readonly start: number;
    /** Name parts of the tables that already have a comma after them. */
    readonly tables: readonly (readonly string[])[];
    /** Parts of the name being typed, empty right after a comma. The last part is empty after a dot. */
    readonly typed: readonly string[];
    readonly typedStart: number;
    /** What follows the colon, e.g. "s58". Undefined without a colon. */
    readonly operation?: string;
    /** Everything from `start` to the cursor, as written. */
    readonly text: string;
    /** Database of the last USE statement above, see SqlContext. */
    readonly database?: string;
}

/** An entry for the suggestion list. */
export interface ListEntry {
    readonly label: string;
    /** Shown in grey after the label. */
    readonly detail: string;
    /** Replaces everything from `start` to the cursor. */
    readonly start: number;
    /** What VS Code compares with the replaced text. */
    readonly filterText: string;
    readonly text: string;
    /** The same as a VS Code snippet with tab stops. Only for whole queries. */
    readonly snippet?: string;
}

/** Names, then an optional operation. A double colon, as in `geography::Point`, doesn't match. */
const SHORTHAND_LINE =
    /^[ \t]*(?=[\p{L}_["])(?:[\p{L}\p{M}\p{N}_@#$., \t]|\[(?:[^\]]|\]\])*\]|"[^"]*")+(?::(?<operation>[a-z]*\d*))?$/iu;

// A finished keyword is never the start of a table name, so that Enter after GO, BEGIN or AS gives a new line. USE is
// left out, because its database follows on the same line and many tables are called `user`.
const KEYWORDS = new Set([
    ...STATEMENT_STARTS.filter((word) => word !== "use"),
    ...["go", "throw", "as", "except", "intersect", "union", "checkpoint", "reconfigure", "revert"],
]);

const MAX_TABLES = 50;
const MAX_QUERIES = 6;
/** Comparing the column names of two tables takes a few microseconds, so there is a limit for huge databases. */
const MAX_RELATION_CHECKS = 2000;

/** Recognises the shorthand. Returns undefined anywhere else, so normal SQL is left alone. */
export function readShorthand(sql: string, offset: number): Shorthand | undefined {
    const lineStart = offset === 0 ? 0 : sql.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = sql.indexOf("\n", offset);
    const after = sql.slice(offset, lineEnd < 0 ? undefined : lineEnd);
    // Checked before the slower scan, because this runs on every key press.
    const line = after.trim() === "" ? SHORTHAND_LINE.exec(sql.slice(lineStart, offset)) : null;
    if (!line) {
        return undefined;
    }
    const operation = line.groups?.operation;
    const namesEnd = operation === undefined ? offset : offset - operation.length - 1;
    const { tokens, inComment, database } = scanUntil(sql, namesEnd);
    const first = tokens.findIndex((token) => token.end > lineStart);
    const start = tokens[first]?.start ?? -1;
    const previousEnd = tokens[first - 1]?.end ?? 0;
    if (inComment || start < lineStart || (first > 0 && !startsNewBlock(sql, previousEnd, lineStart, start))) {
        return undefined;
    }

    const tables: string[][] = [];
    let typed: string[] = [];
    let typedStart = namesEnd;
    let needsName = true;
    for (const token of tokens.slice(first)) {
        const text = sql.slice(token.start, token.end);
        if (token.kind === "word" || token.kind === "name") {
            if (!needsName || token.end > namesEnd) {
                return undefined;
            }
            typedStart = typed.length === 0 ? token.start : typedStart;
            typed.push(unquote(text));
            needsName = false;
        } else if (text === "." && !needsName && typed.length === 1) {
            needsName = true;
        } else if (text === "," && !needsName) {
            tables.push(typed);
            typed = [];
            typedStart = namesEnd;
            needsName = true;
        } else {
            return undefined;
        }
    }
    if (needsName && typed.length > 0) {
        typed.push("");
    }
    // In `user |` the name is finished, but there is no comma.
    if (!needsName && tokens.at(-1)?.end !== namesEnd) {
        return undefined;
    }
    // An operation needs finished names.
    if (needsName && operation !== undefined) {
        return undefined;
    }
    return {
        start,
        tables,
        typed,
        typedStart,
        text: sql.slice(start, offset),
        ...(operation === undefined ? {} : { operation }),
        ...(database === undefined ? {} : { database }),
    };
}

/** True after an empty line, maybe with comments in between, if the line isn't indented. */
function startsNewBlock(sql: string, previousEnd: number, lineStart: number, start: number): boolean {
    return (
        start === lineStart &&
        // The statement above goes on, e.g. with the next CTE.
        !",(".includes(sql.charAt(previousEnd - 1)) &&
        /\n[ \t]*\r?\n/.test(sql.slice(previousEnd, lineStart))
    );
}

/** Whole queries first, then tables: related ones, then the rest. `join` finds the join conditions. */
export function completeShorthand(shorthand: Shorthand, schema: SchemaIndex, join: JoinCompletion): ListEntry[] {
    const { tables, operation, text } = shorthand;
    // As written, because `[grant]` is a table.
    if (KEYWORDS.has(text.toLowerCase())) {
        return [];
    }
    const earlier = tables.map((nameParts) => schema.findTable(nameParts));
    if (!earlier.every((table) => table !== undefined)) {
        return [];
    }
    const queries = queryEntries(shorthand, earlier, schema, join);
    return operation === undefined ? [...queries, ...tableEntries(shorthand, earlier, schema, join)] : queries;
}

function queryEntries(
    { start, tables, typed, operation, text: written }: Shorthand,
    earlier: readonly Table[],
    schema: SchemaIndex,
    join: JoinCompletion,
): ListEntry[] {
    const last = schema.findTable(typed);
    const all = operation === undefined ? [PLAIN_SELECT] : findOperations(operation);
    const operations = all.filter(({ tableCounts }) => tableCounts?.includes(earlier.length + 1) ?? true);
    if (!last || operations.length === 0) {
        return [];
    }
    const nameParts = [...tables, typed];
    const sources = addAliases([...earlier, last], (table, i) =>
        nameParts[i]?.length === 2 ? fullName(table) : shortName(table, schema),
    );
    // Every operation with the best joins comes first.
    const entries = joinOrders(sources, schema, join).flatMap((joins) =>
        operations.flatMap(({ label, write }) =>
            write(joins).map(({ parts, detail }): ListEntry => ({
                label: label ?? (joins.length === 1 ? "select … from" : "select … join"),
                detail,
                start,
                // The list must show all of these, so it has to match whatever the user wrote, e.g. a space after a comma.
                filterText: written,
                text: toText(parts),
                snippet: toSnippet(parts),
            })),
        ),
    );
    // INSERT and MERGE can be the same for two joins.
    return entries.filter(({ text }, i) => entries.findIndex((entry) => entry.text === text) === i);
}

/**
 * The query with its best conditions, then versions that differ in one of them. Tables without a relation to the ones
 * before them are moved back until there is one.
 */
function joinOrders([first, ...waiting]: readonly Source[], schema: SchemaIndex, join: JoinCompletion): Joins[] {
    if (!first) {
        return [];
    }
    const joined: Source[] = [first];
    const best: Join[] = [];
    const choices: JoinCondition[][] = [];
    while (waiting.length > 0) {
        const found = waiting.map((source) => findConditions(joined, source, schema, join));
        const next = Math.max(0, found.findIndex((conditions) => conditions.length > 0));
        const [source] = waiting.splice(next, 1);
        const [condition, ...others] = found[next] ?? [];
        if (source) {
            joined.push(source);
            best.push(condition === undefined ? { source } : { source, condition });
            choices.push(others);
        }
    }
    const versions = choices.flatMap((others, i) =>
        others.map((condition) => best.map((item, k) => (k === i ? { ...item, condition } : item))),
    );
    return [best, ...versions].slice(0, MAX_QUERIES).map((rest): Joins => [{ source: first }, ...rest]);
}

function findConditions(
    left: readonly Source[],
    right: Source,
    schema: SchemaIndex,
    join: JoinCompletion,
): JoinCondition[] {
    return join.findConditions(left.map(toRef), toRef(right), schema);
}

function toRef({ alias, table }: Source): TableRef {
    return { nameParts: [table.schema, table.name], refText: alias, supported: true };
}

function tableEntries(
    { start: shorthandStart, typed, typedStart, text: written }: Shorthand,
    earlier: readonly Table[],
    schema: SchemaIndex,
    join: JoinCompletion,
): ListEntry[] {
    const [schemaName, prefix] = typed.length === 2 ? [typed[0]?.toLowerCase(), typed[1]] : [undefined, typed[0]];
    const start = (prefix ?? "").toLowerCase();
    const matches = schema.tables.filter(
        (table) =>
            table.name.toLowerCase().startsWith(start) &&
            (schemaName === undefined || table.schema.toLowerCase() === schemaName),
    );

    const related: ListEntry[] = [];
    const others: ListEntry[] = [];
    for (const [i, table] of matches.entries()) {
        const text = schemaName === undefined ? shortName(table, schema, true) : fullName(table);
        // Accepting it would change nothing.
        if (schema.findTable(typed) === table) {
            continue;
        }
        const sources = addAliases([...earlier, table], (each) => each.name);
        const source = sources.pop();
        // A foreign key is only a lookup, so the limit is for comparing names.
        const hasKey = earlier.some((each) => schema.foreignKeysBetween(each, table).length > 0);
        const [condition] =
            source && sources.length > 0 && (hasKey || i < MAX_RELATION_CHECKS)
                ? findConditions(sources, source, schema, join)
                : [];
        const entry = {
            label: text,
            detail: condition?.text ?? "",
            start: typedStart,
            // What the user wrote, as for queries. We have already filtered and sorted.
            filterText: written.slice(typedStart - shorthandStart),
            text,
        };
        (condition === undefined ? others : related).push(entry);
    }
    // Tables that need no schema come first. A bracket would otherwise put the others at the top.
    const sortKey = ({ label }: ListEntry): string => `${label.includes(".") ? 1 : 0}${label.replace(/[[\]]/g, "")}`;
    const byLabel = (a: ListEntry, b: ListEntry): number => (sortKey(a) < sortKey(b) ? -1 : 1);
    // Right after a comma, the related tables are enough if there are any.
    const rest = start === "" && related.length > 0 ? [] : others.sort(byLabel);
    return [...related.sort(byLabel), ...rest].slice(0, MAX_TABLES);
}

function fullName(table: Table): string {
    return `${quoteIdentifier(table.schema)}.${quoteIdentifier(table.name)}`;
}

/** Without the schema where possible. In the shorthand, reserved words such as `user` need no brackets. */
function shortName(table: Table, schema: SchemaIndex, inShorthand = false): string {
    if (schema.findTable([table.name]) !== table) {
        return fullName(table);
    }
    if (inShorthand && KEYWORDS.has(table.name.toLowerCase())) {
        return `[${table.name}]`;
    }
    return inShorthand && isRegularIdentifier(table.name) ? table.name : quoteIdentifier(table.name);
}

function addAliases(tables: readonly Table[], nameOf: (table: Table, i: number) => string): Source[] {
    const taken = new Set<string>();
    return tables.map((table, i) => {
        const base = initials(table.name);
        let alias = base;
        for (let n = 2; taken.has(alias) || quoteIdentifier(alias) !== alias; n++) {
            alias = `${base}${n}`;
        }
        taken.add(alias);
        return { name: nameOf(table, i), alias, table };
    });
}

/** `order_line` and `OrderLine` give "ol". Never needs brackets for its letters, or addAliases would not end. */
function initials(name: string): string {
    const words = name.replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ").match(/\p{L}[\p{L}\p{Nd}]*/gu) ?? [];
    const letters = words.map((word) => [...word.toLowerCase()][0]).join("");
    return isRegularIdentifier(letters) ? letters : "t";
}
