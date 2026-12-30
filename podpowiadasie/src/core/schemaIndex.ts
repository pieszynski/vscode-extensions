import type { DatabaseSchema, ForeignKey, SchemaIndex, Table } from "./types.ts";

/** Combines both names into one map key. The length keeps `a.b` + `c` apart from `a` + `b.c`. */
function tableKey(schema: string, name: string): string {
    return `${schema.length}:${schema}${name}`;
}

/** False for keys that can't be turned into a condition. */
function hasColumnPairs(key: ForeignKey): boolean {
    return key.from.columns.length > 0 && key.from.columns.length === key.to.columns.length;
}

export function createSchemaIndex(schema: DatabaseSchema): SchemaIndex {
    const exactTables = new Map<string, Table>();
    const lowerCaseTables = new Map<string, Table>();
    // Each key is stored under both of its tables, so one lookup finds both directions.
    const keysByTables = new Map<Table, Map<Table, ForeignKey[]>>();

    function addTable(tables: Map<string, Table>, key: string, table: Table): void {
        // The first one wins if names repeat or differ only in case.
        if (!tables.has(key)) {
            tables.set(key, table);
        }
    }

    function addForeignKey(table: Table, other: Table, key: ForeignKey): void {
        let keysByOther = keysByTables.get(table);
        if (!keysByOther) {
            keysByOther = new Map();
            keysByTables.set(table, keysByOther);
        }
        const keys = keysByOther.get(other);
        if (keys) {
            keys.push(key);
        } else {
            keysByOther.set(other, [key]);
        }
    }

    for (const table of schema.tables) {
        addTable(exactTables, tableKey(table.schema, table.name), table);
        addTable(lowerCaseTables, tableKey(table.schema.toLowerCase(), table.name.toLowerCase()), table);
    }

    for (const key of schema.foreignKeys) {
        const from = exactTables.get(tableKey(key.from.schema, key.from.table));
        const to = exactTables.get(tableKey(key.to.schema, key.to.table));
        if (!from || !to || !hasColumnPairs(key)) {
            continue;
        }
        addForeignKey(from, to, key);
        if (from !== to) {
            addForeignKey(to, from, key);
        }
    }

    function find(schemaName: string, name: string): Table | undefined {
        return (
            exactTables.get(tableKey(schemaName, name)) ??
            lowerCaseTables.get(tableKey(schemaName.toLowerCase(), name.toLowerCase()))
        );
    }

    return {
        tables: schema.tables,
        findTable(nameParts) {
            const [first, second] = nameParts;
            if (first === undefined || nameParts.length > 2) {
                return undefined;
            }
            // Without a schema name, SQL Server looks in the user's default schema and then in dbo.
            return second === undefined ? (find(schema.defaultSchema, first) ?? find("dbo", first)) : find(first, second);
        },
        foreignKeysBetween(a, b) {
            return keysByTables.get(a)?.get(b) ?? [];
        },
    };
}
