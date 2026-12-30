// Contract between the shared parts and the completion modules.
// Nothing in src/core may import vscode or talk to a database.

/** A table source in a FROM clause. */
export interface TableRef {
    /** Name parts without quotes, e.g. `dbo.[user]` gives ["dbo", "user"]. Empty when unsupported and unnamed. */
    readonly nameParts: readonly string[];
    /** What the user must write to refer to it: the alias, or else the name, exactly as written in the SQL. */
    readonly refText: string;
    /**
     * False for sources we can't look up: CTEs, subqueries, temp tables, table variables, function calls,
     * PIVOT results, and names with more than two parts (other databases and linked servers).
     */
    readonly supported: boolean;
}

interface AnyContext {
    /** Database of the last finished USE statement before the cursor, without quotes. */
    readonly database?: string;
}

/** The cursor is in the condition of a JOIN ... ON. */
export interface OnClause extends AnyContext {
    readonly kind: "on";
    /**
     * Tables on the left of this JOIN that its condition can refer to, in the order written. Excludes tables
     * separated by a comma, and outer tables not visible to a nested join.
     */
    readonly left: readonly TableRef[];
    /** Tables on the right of this JOIN. Normally one; more for nested joins such as `a join (b join c on ...) on`. */
    readonly right: readonly TableRef[];
    /** The keyword as the user wrote it, e.g. "ON" or "on". */
    readonly keyword: string;
    /** Source text from the first token after ON up to the cursor. Leading whitespace and comments are dropped. */
    readonly typed: string;
    /** True when the cursor touches the ON keyword, so a space must be inserted first. */
    readonly needsSpace: boolean;
    /** True when more of a condition already follows the cursor, so there is nothing to complete. */
    readonly followedByCondition: boolean;
}

/** Anywhere else, including inside strings and comments. */
export interface OtherClause extends AnyContext {
    readonly kind: "other";
}

export type SqlContext = OnClause | OtherClause;

export interface Column {
    readonly name: string;
    /** Base system type name in lower case, without length, e.g. "int" or "nvarchar". */
    readonly type: string;
    /**
     * Set if it can't or shouldn't be written: identity, computed and rowversion columns, period columns, columns that
     * a graph table fills in, and column sets.
     */
    readonly isGenerated?: true;
}

export interface Table {
    readonly schema: string;
    readonly name: string;
    /** In table order. */
    readonly columns: readonly Column[];
    /** Primary key column names in key order, empty if there is none. */
    readonly primaryKey: readonly string[];
    /** Columns of each other unique index and constraint, missing if there are none. */
    readonly uniqueKeys?: readonly (readonly string[])[];
}

export interface ForeignKey {
    readonly name: string;
    /** The table that declares the key. */
    readonly from: { readonly schema: string; readonly table: string; readonly columns: readonly string[] };
    /** The referenced table. Columns pair up with `from.columns` by position. */
    readonly to: { readonly schema: string; readonly table: string; readonly columns: readonly string[] };
}

/** Plain data as loaded from the database. */
export interface DatabaseSchema {
    /** Searched first for table names written without a schema, followed by "dbo". Normally "dbo" itself. */
    readonly defaultSchema: string;
    readonly tables: readonly Table[];
    readonly foreignKeys: readonly ForeignKey[];
}

/** Fast lookups over a DatabaseSchema. Built once per load, then used on every keystroke. */
export interface SchemaIndex {
    readonly tables: readonly Table[];
    /** Finds a table by one or two name parts. Prefers an exact match, then ignores case. */
    findTable(nameParts: readonly string[]): Table | undefined;
    /** Foreign keys between two tables, in either direction. Both arguments may be the same table. */
    foreignKeysBetween(a: Table, b: Table): readonly ForeignKey[];
}

/** One kind of completion, e.g. join conditions. Must be pure and fast. */
export interface CompletionModule {
    readonly id: string;
    /** Whole texts that could stand where `typed` starts, best first. The caller matches them against `typed`. */
    complete(context: SqlContext, schema: SchemaIndex): readonly string[];
}
