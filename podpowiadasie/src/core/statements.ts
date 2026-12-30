import { normalizeName, quoteIdentifier } from "./identifiers.ts";
import { areRelatedByName, isGenericName } from "./joinCompletion.ts";
import type { JoinCondition } from "./joinCompletion.ts";
import type { Table } from "./types.ts";

// Writes the statements that `user,address:` offers. The first table is the one that changes.

/** A table with its place in the query. */
export interface Source {
    /** As written in FROM, e.g. `[user]` or `sales.invoice`. */
    readonly name: string;
    readonly alias: string;
    readonly table: Table;
}

export interface Join {
    readonly source: Source;
    /** Undefined for the first table, and if no relation was found. */
    readonly condition?: JoinCondition;
}

/** At least one table. */
export type Joins = readonly [Join, ...Join[]];

/** Where the user types. The text is selected, so that typing replaces it. */
interface Blank {
    readonly blank: string;
}

type Part = string | Blank;

interface Statement {
    readonly parts: readonly Part[];
    /** Shown in grey after the label. */
    readonly detail: string;
}

export interface Operation {
    /** Undefined for the plain query without a colon, which is labelled by its shape. */
    readonly label?: string;
    /** Undefined if any number of tables will do. */
    readonly tableCounts?: readonly number[];
    /** Usually one statement, or none if it isn't possible for these tables. */
    readonly write: (joins: Joins) => Statement[];
}

const DEFAULT_TOP = 30;
const EMPTY: Blank = { blank: "" };
const ALL_COLUMNS: Blank = { blank: "*" };

/** What a shorthand without a colon stands for. */
export const PLAIN_SELECT: Operation = selectOperation("select ", ALL_COLUMNS);

/** The operations that the text after the colon stands for, e.g. `s` for every SELECT and `s58` for TOP 58. */
export function findOperations(typed: string): Operation[] {
    const [, letters = "", digits = ""] = /^(\D*)(\d*)$/.exec(typed.toLowerCase()) ?? [];
    // Letters are the start of the name or of its initials.
    const matches = (...words: string[]): boolean =>
        words.join("").startsWith(letters) || words.map((word) => word.charAt(0)).join("").startsWith(letters);

    const top = `select top ${digits.replace(/^0+(?=\d)/, "") || DEFAULT_TOP}`;
    const selectTop: Operation = { ...selectOperation(`${top} `, ALL_COLUMNS), label: top };
    if (digits !== "") {
        // A number needs a letter before it.
        return letters !== "" && matches("select", "top") ? [selectTop] : [];
    }
    const all: [words: string[], operation: Operation][] = [
        [["select"], { ...PLAIN_SELECT, label: "select *" }],
        [["select", "top"], selectTop],
        [["select", "count"], { ...selectOperation("select count(*)"), label: "select count(*)" }],
        [["insert"], { label: "insert", tableCounts: [1, 2], write: writeInsert }],
        [["update"], { label: "update", write: writeUpdate }],
        [["delete"], { label: "delete", write: writeDelete }],
        [["merge"], { label: "merge", tableCounts: [2], write: writeMerge }],
    ];
    return all.flatMap(([words, operation]) => (matches(...words) ? [operation] : []));
}

/** The table, or the conditions if there are several. */
function describeJoins([{ source }, ...rest]: Joins): string {
    return rest.length === 0 ? source.name : rest.map(({ condition }) => condition?.text ?? "…").join(", ");
}

/** The statement as plain text, with `…` for what is missing. */
export function toText(parts: readonly Part[]): string {
    return parts.map((part) => (typeof part === "string" ? part : part.blank || "…")).join("");
}

/** The statement as a VS Code snippet with tab stops. */
export function toSnippet(parts: readonly Part[]): string {
    let tabStop = 0;
    const texts = parts.map((part) => {
        if (typeof part === "string") {
            return part.replace(/[\\$}]/g, "\\$&");
        }
        tabStop++;
        return part.blank === "" ? `$${tabStop}` : `\${${tabStop}:${part.blank}}`;
    });
    return `${texts.join("")}$0`;
}

function selectOperation(...start: Part[]): Operation {
    return { write: (joins) => [{ parts: [...start, ...writeFrom(joins)], detail: describeJoins(joins) }] };
}

function writeFrom([{ source: from }, ...rest]: Joins): Part[] {
    return [
        `\nfrom ${from.name} ${from.alias}`,
        ...rest.flatMap(({ source, condition }) => [
            `\njoin ${source.name} ${source.alias} on `,
            condition?.text ?? EMPTY,
        ]),
    ];
}

// SET and WHERE stay empty in UPDATE and DELETE. Run by accident, the statement is then a syntax error, which is
// safer than changing every row.

function writeUpdate(joins: Joins): Statement[] {
    const [{ source }, ...rest] = joins;
    const parts =
        rest.length === 0
            ? [`update ${source.name}\nset `, EMPTY, "\nwhere ", EMPTY]
            : [`update ${source.alias}\nset `, EMPTY, ...writeFrom(joins), "\nwhere ", EMPTY];
    return [{ parts, detail: describeJoins(joins) }];
}

function writeDelete(joins: Joins): Statement[] {
    const [{ source }, ...rest] = joins;
    const parts =
        rest.length === 0
            ? [`delete from ${source.name}\nwhere `, EMPTY]
            : [`delete ${source.alias}`, ...writeFrom(joins), "\nwhere ", EMPTY];
    return [{ parts, detail: describeJoins(joins) }];
}

function writeInsert(joins: Joins): Statement[] {
    const [{ source: target }, from] = joins;
    const columns = target.table.columns.filter((column) => !column.isGenerated);
    if (!from) {
        const parts =
            columns.length === 0
                ? [`insert into ${target.name} default values`]
                : [`insert into ${target.name} (${nameList(columns)})\nvalues (`, EMPTY, ")"];
        return [{ parts, detail: describeJoins(joins) }];
    }
    if (columns.length === 0) {
        return [];
    }
    const { source, condition } = from;
    const sameRows = holdSameRows(target.table, from);
    const values = columns.map((column): Part => {
        // The join says more than the names do.
        const joined = condition?.pairs.find(([left]) => left === column.name)?.[1];
        const value = joined ?? findSameColumn(column.name, source.table, sameRows);
        return value === undefined ? EMPTY : columnOf(source, value);
    });
    const parts = [
        `insert into ${target.name} (${nameList(columns)})\nselect `,
        ...separate(values),
        `\nfrom ${source.name} ${source.alias}`,
    ];
    return [{ parts, detail: condition ? describeJoins(joins) : `from ${source.name}` }];
}

/**
 * One MERGE for each key of the first table that the second one has too, then one where the user writes the condition.
 * Foreign keys don't help here, because they connect related rows and not the same row.
 */
function writeMerge([{ source: target }, from]: Joins): Statement[] {
    if (!from) {
        return [];
    }
    const { source } = from;
    const { columns, primaryKey, uniqueKeys = [] } = target.table;
    const sameRows = holdSameRows(target.table, from);
    const shared = columns.flatMap(({ name, isGenerated }) => {
        const other = findSameColumn(name, source.table, sameRows);
        return other === undefined ? [] : [{ name, isGenerated, value: columnOf(source, other) }];
    });
    const writable = shared.filter(({ isGenerated }) => !isGenerated);
    const keys = [primaryKey, ...uniqueKeys].filter(
        (key) => key.length > 0 && key.every((name) => shared.some((column) => column.name === name)),
    );

    return [...keys, undefined].map((key): Statement => {
        const condition = key
            ?.map((name) => `${columnOf(target, name)} = ${shared.find((column) => column.name === name)?.value}`)
            .join(" and ");
        // The primary key identifies the row, so it stays as it is, also when another key finds the row.
        const changed = writable.filter(({ name }) => !key?.includes(name) && !primaryKey.includes(name));
        const updates = changed.map(({ name, value }) => `${quoteIdentifier(name)} = ${value}`).join(", ");
        const update: Part[] = ["\nwhen matched then\n    update set ", updates || EMPTY];
        const insert: Part[] =
            writable.length === 0
                ? ["(", EMPTY, ") values (", EMPTY, ")"]
                : [`(${nameList(writable)}) values (${writable.map(({ value }) => value).join(", ")})`];
        return {
            parts: [
                `merge into ${target.name} as ${target.alias}\nusing ${source.name} as ${source.alias} on `,
                condition ?? EMPTY,
                // With only key columns there is nothing to update.
                ...(updates !== "" || writable.length === 0 ? update : []),
                "\nwhen not matched then\n    insert ",
                ...insert,
                ";",
            ],
            detail: condition ?? "on …",
        };
    });
}

function nameList(columns: readonly { readonly name: string }[]): string {
    return columns.map(({ name }) => quoteIdentifier(name)).join(", ");
}

function columnOf({ alias }: Source, name: string): string {
    return `${alias}.${quoteIdentifier(name)}`;
}

function separate(parts: readonly Part[]): Part[] {
    return parts.flatMap((part, i) => (i === 0 ? [part] : [", ", part]));
}

/**
 * True if the second table holds the same rows as the first, as an import table does. General names such as `name`
 * then mean the same in both. That is so if the tables aren't related, or if the second one has a whole key of the
 * first by specific names, and no other primary key.
 */
function holdSameRows(target: Table, { source, condition }: Join): boolean {
    const other = source.table;
    if (!condition && !areRelatedByName(target, other)) {
        return true;
    }
    return [target.primaryKey, ...(target.uniqueKeys ?? [])].some((key) => {
        const names = key.map((name) => findSameColumn(name, other, false));
        return names.length > 0 && !names.includes(undefined) && other.primaryKey.every((name) => names.includes(name));
    });
}

/** The column of the second table that holds the same thing, judged by its name. */
function findSameColumn(columnName: string, { columns }: Table, sameRows: boolean): string | undefined {
    const name = normalizeName(columnName);
    // In related tables, `id` and `name` describe different things.
    if (!sameRows && isGenericName(name)) {
        return undefined;
    }
    const same =
        columns.find((other) => other.name === columnName) ??
        columns.find((other) => normalizeName(other.name) === name);
    return same?.name;
}
