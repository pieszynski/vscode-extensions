import { normalizeName, quoteIdentifier, quoteReference } from "./identifiers.ts";
import type { Column, CompletionModule, ForeignKey, SchemaIndex, Table, TableRef } from "./types.ts";

export interface JoinOptions {
    /** Allow name matches between tables that have no foreign key. */
    readonly nameMatching: boolean;
}

/** One way to join two tables. */
export interface JoinCondition {
    /** With the left table's side first: `a.id = b.userid`. */
    readonly text: string;
    /** The same as column names, left table first. */
    readonly pairs: readonly (readonly [left: string, right: string])[];
}

export interface JoinCompletion extends CompletionModule {
    /** The conditions between any of the left tables and the right one, best first. */
    findConditions(left: readonly TableRef[], right: TableRef, schema: SchemaIndex): JoinCondition[];
}

/** A table on one side of the JOIN, found in the schema. */
interface JoinSide {
    readonly refText: string;
    readonly table: Table;
}

interface Candidate extends JoinCondition {
    /** With the right table's side first: `b.userid = a.id`. */
    readonly flippedText: string;
    /** Where the foreign key or matched columns are in their table, used for ranking. */
    readonly positions: readonly number[];
    /** True when those columns are in the left table. */
    readonly onLeft: boolean;
}

// Primary key names that say nothing about the table, so two equal ones don't mean the tables are related.
const GENERIC_NAMES = new Set([
    "id", "code", "key", "name", "guid", "uuid", "uid", "rowid", "rowguid", "no", "nr", "number", "type", "value",
    "status", "date",
]);

// Types that can be compared with each other. A type not listed here only matches itself.
const TYPE_FAMILIES = new Map([
    ...["tinyint", "smallint", "int", "bigint", "decimal", "numeric"].map((type) => [type, "number"] as const),
    ...["char", "varchar", "nchar", "nvarchar"].map((type) => [type, "character"] as const),
    ...["date", "datetime", "datetime2", "smalldatetime", "datetimeoffset"].map(
        (type) => [type, "date"] as const,
    ),
    ...["binary", "varbinary"].map((type) => [type, "binary"] as const),
]);

/** Expects a name from normalizeName. */
export function isGenericName(name: string): boolean {
    return GENERIC_NAMES.has(name);
}

/** True if the column names point to a relation, also when the user doesn't want conditions from names. */
export function areRelatedByName(a: Table, b: Table): boolean {
    return nameMatches(a, b).length > 0 || nameMatches(b, a).length > 0;
}

export function createJoinCompletion(options: JoinOptions): JoinCompletion {
    return {
        id: "join",
        complete(context, schema) {
            if (context.kind !== "on") {
                return [];
            }
            const and = context.keyword === context.keyword.toUpperCase() ? " AND " : " and ";
            const candidates = findCandidates(context.left, context.right, schema, options, and);
            const texts = candidates.map((candidate) => candidate.text);
            // The flipped texts are only for users who start with the right table, as in `on b.`.
            const flippedTexts = context.typed === "" ? [] : candidates.map((candidate) => candidate.flippedText);
            return [...new Set([...texts, ...flippedTexts])];
        },
        findConditions(left, right, schema) {
            const candidates = findCandidates(left, [right], schema, options, " and ");
            return [...new Map(candidates.map((candidate) => [candidate.text, candidate])).values()];
        },
    };
}

/** Best first. */
function findCandidates(
    leftRefs: readonly TableRef[],
    rightRefs: readonly TableRef[],
    schema: SchemaIndex,
    options: JoinOptions,
    and: string,
): Candidate[] {
    // The most recently written tables come first.
    const leftSides = findSides(leftRefs, schema).reverse();
    const rightSides = findSides(rightRefs, schema).reverse();

    const byForeignKey: Candidate[] = [];
    const byName: Candidate[] = [];
    for (const left of leftSides) {
        for (const right of rightSides) {
            if (haveSameRef(left, right)) {
                continue;
            }
            const keys = schema.foreignKeysBetween(left.table, right.table);
            if (keys.length > 0) {
                byForeignKey.push(...rank(foreignKeyCandidates(left, right, keys, and)));
            } else if (options.nameMatching) {
                byName.push(...rank(nameCandidates(left, right, and)));
            }
        }
    }
    return [...byForeignKey, ...byName];
}

/** Finds the tables in the schema and leaves out those we can't look up. */
function findSides(refs: readonly TableRef[], schema: SchemaIndex): JoinSide[] {
    return refs.flatMap((ref) => {
        const table = ref.supported ? schema.findTable(ref.nameParts) : undefined;
        return table ? [{ refText: quoteReference(ref.refText), table }] : [];
    });
}

/** True when both sides are referred to by the same name, so a condition would be ambiguous. */
function haveSameRef(left: JoinSide, right: JoinSide): boolean {
    // Quotes make no difference: `user` and `[user]` are the same name.
    const plain = (side: JoinSide) => side.refText.replace(/[[\]"]/g, "").toLowerCase();
    return plain(left) === plain(right);
}

function foreignKeyCandidates(
    left: JoinSide,
    right: JoinSide,
    keys: readonly ForeignKey[],
    and: string,
): Candidate[] {
    const candidates: Candidate[] = [];
    for (const { from, to } of keys) {
        // In a self-join both conditions are true, which gives both directions.
        if (isSameTable(left.table, from)) {
            candidates.push({
                ...conditionTexts(left, from.columns, right, to.columns, and),
                positions: columnPositions(left.table, from.columns),
                onLeft: true,
            });
        }
        if (isSameTable(right.table, from)) {
            candidates.push({
                ...conditionTexts(left, to.columns, right, from.columns, and),
                positions: columnPositions(right.table, from.columns),
                onLeft: false,
            });
        }
    }
    return candidates;
}

function isSameTable(table: Table, end: ForeignKey["from"]): boolean {
    return table.schema === end.schema && table.name === end.table;
}

function nameCandidates(left: JoinSide, right: JoinSide, and: string): Candidate[] {
    const candidates: Candidate[] = [];
    for (const { key, column } of nameMatches(right.table, left.table)) {
        candidates.push({
            ...conditionTexts(left, [column], right, [key], and),
            positions: columnPositions(left.table, [column]),
            onLeft: true,
        });
    }
    for (const { key, column } of nameMatches(left.table, right.table)) {
        candidates.push({
            ...conditionTexts(left, [key], right, [column], and),
            positions: columnPositions(right.table, [column]),
            onLeft: false,
        });
    }
    return candidates;
}

/** Columns of `other` that look like references to the single-column primary key of `keyTable`. */
function nameMatches(keyTable: Table, other: Table): { key: string; column: string }[] {
    const key = keyTable.columns.find((column) => column.name === keyTable.primaryKey[0]);
    if (!key || keyTable.primaryKey.length !== 1) {
        return [];
    }
    return other.columns
        // In a self-join, the key compared with itself only matches each row with itself.
        .filter((column) => keyTable !== other || column !== key)
        .filter((column) => haveCompatibleTypes(key, column) && isNameMatch(keyTable.name, key.name, column.name))
        .map((column) => ({ key: key.name, column: column.name }));
}

function haveCompatibleTypes(a: Column, b: Column): boolean {
    const family = TYPE_FAMILIES.get(a.type);
    return a.type === b.type || (family !== undefined && family === TYPE_FAMILIES.get(b.type));
}

function isNameMatch(tableName: string, keyName: string, columnName: string): boolean {
    const key = normalizeName(keyName);
    const column = normalizeName(columnName);
    if (column === key) {
        return !GENERIC_NAMES.has(key);
    }
    // `userid` refers to the key `id` of the table `user` or `users`.
    const table = normalizeName(tableName);
    const prefix = column.slice(0, -key.length);
    return column.endsWith(key) && (prefix === table || plural(prefix) === table || prefix === plural(table));
}

/** Simple English plural. Irregular ones such as "people" are not covered. */
function plural(name: string): string {
    if (/(s|x|z|ch|sh)$/.test(name)) {
        return `${name}es`;
    }
    return /[^aeiou]y$/.test(name) ? `${name.slice(0, -1)}ies` : `${name}s`;
}

/** Pairs up the columns by position. */
function conditionTexts(
    left: JoinSide,
    leftColumns: readonly string[],
    right: JoinSide,
    rightColumns: readonly string[],
    and: string,
): Pick<Candidate, "text" | "flippedText" | "pairs"> {
    const columnText = (side: JoinSide, name: string) => `${side.refText}.${quoteIdentifier(name)}`;
    const pairs = leftColumns.map((name, i) => [name, rightColumns[i] ?? ""] as const);
    const texts = pairs.map(([leftName, rightName]) => [columnText(left, leftName), columnText(right, rightName)]);
    return {
        pairs,
        text: texts.map(([leftText, rightText]) => `${leftText} = ${rightText}`).join(and),
        flippedText: texts.map(([leftText, rightText]) => `${rightText} = ${leftText}`).join(and),
    };
}

function columnPositions(table: Table, names: readonly string[]): number[] {
    return names.map((name) => {
        const position = table.columns.findIndex((column) => column.name === name);
        return position === -1 ? table.columns.length : position;
    });
}

/** Candidates in column order, with the condition where the left table holds the columns first if they are equal. */
function rank(candidates: readonly Candidate[]): Candidate[] {
    return candidates.toSorted(compareCandidates);
}

function compareCandidates(a: Candidate, b: Candidate): number {
    for (let i = 0; i < Math.min(a.positions.length, b.positions.length); i++) {
        const difference = (a.positions[i] ?? 0) - (b.positions[i] ?? 0);
        if (difference !== 0) {
            return difference;
        }
    }
    if (a.positions.length !== b.positions.length) {
        return a.positions.length - b.positions.length;
    }
    if (a.onLeft !== b.onLeft) {
        return a.onLeft ? -1 : 1;
    }
    // Only to keep the order the same whatever order the keys were loaded in.
    return a.text < b.text ? -1 : Number(a.text > b.text);
}
