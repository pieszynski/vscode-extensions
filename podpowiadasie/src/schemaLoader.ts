import type { Column, DatabaseSchema, ForeignKey, Table } from "./core/types.ts";

/** Runs one read-only query and returns its rows. Every value is text as the server shows it, or null. */
export type RunQuery = (sql: string) => Promise<readonly (readonly (string | null)[])[]>;

// Every cell costs extra when it comes through mssql, so the lists inside a row are packed as JSON. JSON also keeps
// names with any characters intact. The property names are short because they repeat for every column.

interface PackedColumn {
    readonly n: string;
    /** Missing for a CLR type the user has no permission to see. */
    readonly t?: string;
    /** Position in the primary key, missing for other columns. */
    readonly k?: number;
    /** 1 for a column that can't be written, otherwise missing. */
    readonly g?: number;
}

interface PackedColumnPair {
    /** Column names, missing when the user has no permission to see the table. */
    readonly f?: string;
    readonly t?: string;
}

interface PackedName {
    /** Missing when the user has no permission to see it. */
    readonly n?: string;
}

const DEFAULT_SCHEMA_QUERY = "select schema_name()";

// mssql cuts off cells longer than 65,535 characters. 40 columns always fit, even with the longest names and every
// character escaped, so wider tables are split into several rows.
const COLUMNS_PER_ROW = 40;

// system_type_id is the base type of an alias type, and the user can always see it. Only CLR types share one number,
// 240, and need user_type_id.
const TABLES_QUERY = `
select t.object_id, schema_name(t.schema_id), t.name,
    (select c.name as n,
            type_name(case when c.system_type_id = 240 then c.user_type_id else c.system_type_id end) as t,
            nullif(k.key_ordinal, 0) as k,
            -- 189 is rowversion. Then the period columns of temporal tables, columns that a graph table fills in, and
            -- column sets, which can't be written together with their columns.
            case when c.is_identity = 1 or c.is_computed = 1 or c.system_type_id = 189
                or c.generated_always_type <> 0 or c.is_hidden = 1 or c.is_column_set = 1
                or c.name like '$node[_]id[_]%' or c.name like '$edge[_]id[_]%' then 1 end as g
        from sys.columns c
        left join sys.index_columns k
            on k.object_id = c.object_id and k.index_id = pk.index_id and k.column_id = c.column_id
        where c.object_id = t.object_id and (c.column_id - 1) / ${COLUMNS_PER_ROW} = p.part
        order by c.column_id
        for json path)
from sys.tables t
left join sys.indexes pk on pk.object_id = t.object_id and pk.is_primary_key = 1
cross apply (
    -- Counting parts only for wide tables saves a permission check on every column.
    select 0 as part
    union all
    select distinct (column_id - 1) / ${COLUMNS_PER_ROW} from sys.columns
        where object_id = t.object_id and column_id > ${COLUMNS_PER_ROW}
) p
where t.is_ms_shipped = 0
order by t.object_id, p.part`;

const FOREIGN_KEYS_QUERY = `
select f.name, f.parent_object_id, f.referenced_object_id,
    (select col_name(c.parent_object_id, c.parent_column_id) as f,
            col_name(c.referenced_object_id, c.referenced_column_id) as t
        from sys.foreign_key_columns c
        where c.constraint_object_id = f.object_id
        order by c.constraint_column_id
        for json path)
from sys.foreign_keys f
where f.is_ms_shipped = 0
order by f.object_id`;

// A filtered index allows several rows with the same values, and a disabled one isn't enforced.
const UNIQUE_KEYS_QUERY = `
select i.object_id,
    (select col_name(c.object_id, c.column_id) as n
        from sys.index_columns c
        where c.object_id = i.object_id and c.index_id = i.index_id and c.key_ordinal > 0
        order by c.key_ordinal
        for json path)
from sys.indexes i
where i.is_unique = 1 and i.is_primary_key = 0 and i.has_filter = 0 and i.is_disabled = 0 and i.is_hypothetical = 0
    and objectproperty(i.object_id, 'IsUserTable') = 1
order by i.object_id, i.index_id`;

// Changing or renaming a column or constraint also moves modify_date of its table, see test/db. The checksum notices
// changes that leave the count and latest date alone, e.g. when the server's clock goes back an hour in autumn, or
// when the user gets access to other tables.
const FINGERPRINT_QUERY = `
select count(*), convert(varchar(30), max(modify_date), 121),
    checksum_agg(binary_checksum(object_id, modify_date)), schema_name()
from sys.objects
where type in ('U', 'PK', 'F') and is_ms_shipped = 0`;

/** Reads tables, columns and keys of the current database. */
export async function loadSchema(run: RunQuery): Promise<DatabaseSchema> {
    const userRows = await run(DEFAULT_SCHEMA_QUERY);
    const tableRows = await run(TABLES_QUERY);
    const tables = readTables(tableRows, readUniqueKeys(await run(UNIQUE_KEYS_QUERY)));
    const foreignKeys = readForeignKeys(await run(FOREIGN_KEYS_QUERY), tables);
    return { defaultSchema: userRows[0]?.[0] ?? "dbo", tables: [...tables.values()], foreignKeys };
}

/**
 * A short text that changes when the schema changes. Much cheaper than loading the schema.
 * Read it before loadSchema, so that a change made while loading is noticed at the next check.
 */
export async function readSchemaFingerprint(run: RunQuery): Promise<string> {
    const rows = await run(FINGERPRINT_QUERY);
    return (rows[0] ?? []).join("|");
}

/** True if the database exists and the user can open it. */
export async function canOpenDatabase(run: RunQuery, name: string): Promise<boolean> {
    const rows = await run(`select has_dbaccess(N'${name.replaceAll("'", "''")}')`);
    return rows[0]?.[0] === "1";
}

/** Unique keys by object_id of their table. Leaves out keys with a column that the user has no permission to see. */
function readUniqueKeys(rows: Awaited<ReturnType<RunQuery>>): Map<string, string[][]> {
    const keys = new Map<string, string[][]>();
    for (const [id, json] of rows) {
        const packed: PackedName[] = id && json ? JSON.parse(json) : [];
        const names = packed.flatMap(({ n }) => n ?? []);
        if (id && names.length > 0 && names.length === packed.length) {
            keys.set(id, [...(keys.get(id) ?? []), names]);
        }
    }
    return keys;
}

/** Tables by object_id. */
function readTables(
    rows: Awaited<ReturnType<RunQuery>>,
    uniqueKeysById: ReadonlyMap<string, string[][]>,
): Map<string, Table> {
    // Collected first, because a wide table has several rows.
    const packedTables = new Map<string, { schema: string; name: string; columns: PackedColumn[] }>();
    for (const [id, schema, name, json] of rows) {
        // There are no columns in a row if all of its part of the table was dropped.
        if (!id || !schema || !name || !json) {
            continue;
        }
        const columns: PackedColumn[] = JSON.parse(json);
        const table = packedTables.get(id);
        if (table) {
            table.columns.push(...columns);
        } else {
            packedTables.set(id, { schema, name, columns });
        }
    }

    const tables = new Map<string, Table>();
    for (const [id, { schema, name, columns }] of packedTables) {
        const uniqueKeys = uniqueKeysById.get(id);
        tables.set(id, {
            schema,
            name,
            columns: columns.map(
                (column): Column => ({
                    name: column.n,
                    type: (column.t ?? "unknown").toLowerCase(),
                    ...(column.g === 1 ? { isGenerated: true } : {}),
                }),
            ),
            primaryKey: columns
                .filter((column) => column.k !== undefined)
                .sort((a, b) => (a.k ?? 0) - (b.k ?? 0))
                .map((column) => column.n),
            ...(uniqueKeys ? { uniqueKeys } : {}),
        });
    }
    return tables;
}

/** Leaves out keys to tables that the user has no permission to see. */
function readForeignKeys(rows: Awaited<ReturnType<RunQuery>>, tables: ReadonlyMap<string, Table>): ForeignKey[] {
    const foreignKeys: ForeignKey[] = [];
    for (const [name, fromId, toId, json] of rows) {
        const from = tables.get(fromId ?? "");
        const to = tables.get(toId ?? "");
        if (!name || !from || !to || !json) {
            continue;
        }
        const pairs: PackedColumnPair[] = JSON.parse(json);
        const fromColumns = pairs.flatMap((pair) => pair.f ?? []);
        const toColumns = pairs.flatMap((pair) => pair.t ?? []);
        // Half a key would give a wrong condition.
        if (fromColumns.length !== pairs.length || toColumns.length !== pairs.length) {
            continue;
        }
        foreignKeys.push({
            name,
            from: { schema: from.schema, table: from.name, columns: fromColumns },
            to: { schema: to.schema, table: to.name, columns: toColumns },
        });
    }
    return foreignKeys;
}
