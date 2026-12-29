import { isRegularIdentifier, quoteIdentifier } from "./identifiers.ts";
import { scanUntil, unquote } from "./tokenizer.ts";
import type { CompletionModule, SchemaIndex, Table, TableRef } from "./types.ts";

// `user,address` on a line of its own turns into a SELECT that joins both tables. No T-SQL statement starts like this.

/** The shorthand up to the cursor. */
export interface Shorthand {
    /** Where the first name starts. */
    readonly start: number;
    /** Name parts of the tables that already have a comma after them. */
    readonly tables: readonly (readonly string[])[];
    /** Parts of the name being typed, empty right after a comma. The last part is empty after a dot. */
    readonly typed: readonly string[];
    readonly typedStart: number;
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

const NAMES_ONLY = /^[ \t]*[\p{L}_["][\p{L}\p{Nd}_@#$.,[\]" \t]*$/u;

// A finished keyword is never the start of a table name, so that Enter after GO or BEGIN gives a new line.
const STATEMENT_WORDS = new Set(
    (
        "alter begin break close commit continue create deallocate declare delete deny drop else end exec execute " +
        "fetch go goto grant if insert merge open print raiserror return revoke rollback save select set throw " +
        "truncate update use waitfor while with"
    ).split(" "),
);

const MAX_TABLES = 50;
const MAX_QUERIES = 6;
/** Checking whether two tables are related takes a few microseconds, so there is a limit for huge databases. */
const MAX_RELATION_CHECKS = 2000;

/** Recognises the shorthand. Returns undefined anywhere else, so normal SQL is left alone. */
export function readShorthand(sql: string, offset: number): Shorthand | undefined {
    const lineStart = offset === 0 ? 0 : sql.lastIndexOf("\n", offset - 1) + 1;
    const lineEnd = sql.indexOf("\n", offset);
    const after = sql.slice(offset, lineEnd < 0 ? undefined : lineEnd);
    // Checked before the slower scan, because this runs on every key press.
    if (after.trim() !== "" || !NAMES_ONLY.test(sql.slice(lineStart, offset))) {
        return undefined;
    }
    const { tokens, inComment, database } = scanUntil(sql, offset);
    const first = tokens.findIndex((token) => token.end > lineStart);
    const start = tokens[first]?.start ?? -1;
    if (inComment || start < lineStart || (first > 0 && !startsNewBlock(sql, lineStart, start))) {
        return undefined;
    }

    const tables: string[][] = [];
    let typed: string[] = [];
    let typedStart = offset;
    let needsName = true;
    for (const token of tokens.slice(first)) {
        const text = sql.slice(token.start, token.end);
        if (token.kind === "word" || token.kind === "name") {
            if (!needsName || token.end > offset) {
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
            typedStart = offset;
            needsName = true;
        } else {
            return undefined;
        }
    }
    if (needsName && typed.length > 0) {
        typed.push("");
    }
    // In `user |` the name is finished, but there is no comma.
    if (!needsName && tokens.at(-1)?.end !== offset) {
        return undefined;
    }
    return { start, tables, typed, typedStart, ...(database === undefined ? {} : { database }) };
}

/** True after an empty line, if the line isn't indented. Then it doesn't continue the statement above. */
function startsNewBlock(sql: string, lineStart: number, start: number): boolean {
    return start === lineStart && /\n[ \t]*\r?\n$/.test(sql.slice(Math.max(0, lineStart - 200), lineStart));
}

/** Whole queries first, then tables: related ones, then the rest. `join` finds the join conditions. */
export function completeShorthand(shorthand: Shorthand, schema: SchemaIndex, join: CompletionModule): ListEntry[] {
    const { tables, typed } = shorthand;
    if (tables.length === 0 && typed.length === 1 && STATEMENT_WORDS.has((typed[0] ?? "").toLowerCase())) {
        return [];
    }
    const earlier = tables.map((nameParts) => schema.findTable(nameParts));
    if (!earlier.every((table) => table !== undefined)) {
        return [];
    }
    return [...queryEntries(shorthand, earlier, schema, join), ...tableEntries(shorthand, earlier, schema, join)];
}

/** A table with its place in the query. */
interface Source {
    /** As written in FROM, e.g. `[user]` or `sales.invoice`. */
    readonly name: string;
    readonly alias: string;
    readonly ref: TableRef;
}

function queryEntries(
    { start, tables, typed }: Shorthand,
    earlier: readonly Table[],
    schema: SchemaIndex,
    join: CompletionModule,
): ListEntry[] {
    const last = schema.findTable(typed);
    if (!last) {
        return [];
    }
    const nameParts = [...tables, typed];
    const sources = addAliases([...earlier, last], (table, i) =>
        nameParts[i]?.length === 2 ? fullName(table) : shortName(table, schema),
    );
    const filterText = nameParts.map((parts) => parts.join(".")).join(",");
    return joinOrders(sources, schema, join).map((joins) => {
        const [from, ...rest] = joins;
        const conditions = rest.map(({ condition }) => condition ?? "…");
        const write = (escape: (text: string) => string, columns: string, missing: () => string) =>
            [
                `select ${columns}`,
                `from ${escape(`${from?.source.name} ${from?.source.alias}`)}`,
                ...rest.map(
                    ({ source, condition }) =>
                        `join ${escape(`${source.name} ${source.alias}`)} on ` +
                        (condition === undefined ? missing() : escape(condition)),
                ),
            ].join("\n");
        let tabStop = 1;
        return {
            label: rest.length === 0 ? "select … from" : "select … join",
            detail: rest.length === 0 ? `${from?.source.name}` : conditions.join(", "),
            start,
            filterText,
            text: write((text) => text, "*", () => "…"),
            snippet: `${write(escapeSnippet, "${1:*}", () => `$${++tabStop}`)}$0`,
        };
    });
}

interface Join {
    readonly source: Source;
    /** Undefined for the first table, and if no relation was found. */
    readonly condition?: string;
}

/**
 * The query with its best conditions, then versions that differ in one of them. Tables without a relation to the ones
 * before them are moved back until there is one.
 */
function joinOrders(sources: readonly Source[], schema: SchemaIndex, join: CompletionModule): Join[][] {
    const [first, ...waiting] = sources;
    if (!first) {
        return [];
    }
    const joined: Source[] = [first];
    const best: Join[] = [{ source: first }];
    const choices: string[][] = [[]];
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
    return [best, ...versions].slice(0, MAX_QUERIES);
}

function findConditions(
    left: readonly Source[],
    right: Source,
    schema: SchemaIndex,
    join: CompletionModule,
): readonly string[] {
    return join.complete(
        {
            kind: "on",
            left: left.map(({ ref }) => ref),
            right: [right.ref],
            keyword: "on",
            typed: "",
            needsSpace: false,
            followedByCondition: false,
        },
        schema,
    );
}

function tableEntries(
    { typed, typedStart }: Shorthand,
    earlier: readonly Table[],
    schema: SchemaIndex,
    join: CompletionModule,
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
        const [condition] =
            source && sources.length > 0 && i < MAX_RELATION_CHECKS ? findConditions(sources, source, schema, join) : [];
        const entry = {
            label: text,
            detail: condition ?? "",
            start: typedStart,
            filterText: schemaName === undefined ? table.name : `${table.schema}.${table.name}`,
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
        const ref = { nameParts: [table.schema, table.name], refText: alias, supported: true };
        return { name: nameOf(table, i), alias, ref };
    });
}

/** `order_line` and `OrderLine` give "ol". */
function initials(name: string): string {
    const words = name.replace(/(\p{Ll})(?=\p{Lu})/gu, "$1 ").match(/\p{L}[\p{L}\p{Nd}]*/gu) ?? [];
    return words.map((word) => [...word][0]?.toLowerCase()).join("") || "t";
}

function escapeSnippet(text: string): string {
    return text.replace(/[\\$}]/g, "\\$&");
}
