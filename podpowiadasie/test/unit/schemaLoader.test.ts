import assert from "node:assert/strict";
import { test } from "node:test";
import { canOpenDatabase, loadSchema, readSchemaFingerprint } from "../../src/schemaLoader.ts";
import type { RunQuery } from "../../src/schemaLoader.ts";

type Rows = Awaited<ReturnType<RunQuery>>;

interface Results {
    readonly user?: Rows;
    readonly tables?: Rows;
    readonly foreignKeys?: Rows;
    readonly uniqueKeys?: Rows;
}

/** Answers each of the four load queries by the view it reads from. */
function fakeRun({ user = [["dbo"]], tables = [], foreignKeys = [], uniqueKeys = [] }: Results): RunQuery {
    return async (sql) => {
        if (sql.includes("from sys.foreign_keys")) {
            return foreignKeys;
        }
        if (sql.includes("from sys.indexes")) {
            return uniqueKeys;
        }
        return sql.includes("from sys.tables") ? tables : user;
    };
}

const orders = ["1", "dbo", "orders", '[{"n":"id","t":"int","k":1},{"n":"user_id","t":"int"}]'];
const user = ["2", "my sales", "user", '[{"n":"id","t":"int","k":1}]'];

test("builds tables and foreign keys", async () => {
    const schema = await loadSchema(
        fakeRun({
            user: [["my sales"]],
            tables: [orders, user],
            foreignKeys: [["fk_user", "1", "2", '[{"f":"user_id","t":"id"}]']],
        }),
    );
    assert.deepEqual(schema, {
        defaultSchema: "my sales",
        tables: [
            {
                schema: "dbo",
                name: "orders",
                columns: [{ name: "id", type: "int" }, { name: "user_id", type: "int" }],
                primaryKey: ["id"],
            },
            { schema: "my sales", name: "user", columns: [{ name: "id", type: "int" }], primaryKey: ["id"] },
        ],
        foreignKeys: [
            {
                name: "fk_user",
                from: { schema: "dbo", table: "orders", columns: ["user_id"] },
                to: { schema: "my sales", table: "user", columns: ["id"] },
            },
        ],
    });
});

test("handles an empty database and a missing default schema", async () => {
    const empty = { defaultSchema: "dbo", tables: [], foreignKeys: [] };
    assert.deepEqual(await loadSchema(fakeRun({ user: [[null]] })), empty);
    assert.deepEqual(await loadSchema(fakeRun({ user: [] })), empty);
});

test("joins the rows of a wide table and sorts its primary key", async () => {
    const { tables } = await loadSchema(
        fakeRun({
            tables: [
                ["1", "dbo", "wide", '[{"n":"a","t":"int","k":2}]'],
                ["1", "dbo", "wide", '[{"n":"b","t":"int"}]'],
                ["1", "dbo", "wide", '[{"n":"c","t":"int","k":1}]'],
            ],
        }),
    );
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0]?.columns.map((column) => column.name), ["a", "b", "c"]);
    assert.deepEqual(tables[0]?.primaryKey, ["c", "a"]);
});

test("adds unique keys to their tables", async () => {
    const { tables } = await loadSchema(
        fakeRun({
            tables: [orders, user],
            uniqueKeys: [
                ["1", '[{"n":"user_id"},{"n":"id"}]'],
                ["1", '[{"n":"user_id"}]'],
                // A column the user can't see, and a table that isn't loaded.
                ["2", '[{"n":"id"},{}]'],
                ["3", '[{"n":"id"}]'],
            ],
        }),
    );
    assert.deepEqual(tables.map(({ uniqueKeys }) => uniqueKeys), [[["user_id", "id"], ["user_id"]], undefined]);
});

test("marks columns that can't be written", async () => {
    const { tables } = await loadSchema(
        fakeRun({ tables: [["1", "dbo", "t", '[{"n":"id","t":"int","k":1,"g":1},{"n":"a","t":"int"}]']] }),
    );
    assert.deepEqual(tables[0]?.columns, [{ name: "id", type: "int", isGenerated: true }, { name: "a", type: "int" }]);
});

test("skips a row without columns, but not the rest of the table", async () => {
    const { tables } = await loadSchema(
        fakeRun({ tables: [["1", "dbo", "t", null], ["1", "dbo", "t", '[{"n":"a","t":"int"}]']] }),
    );
    assert.deepEqual(tables, [{ schema: "dbo", name: "t", columns: [{ name: "a", type: "int" }], primaryKey: [] }]);
});

test("writes types in lower case, also for a type the user can't see", async () => {
    const { tables } = await loadSchema(
        fakeRun({ tables: [["1", "dbo", "t", '[{"n":"a","t":"MyClrType"},{"n":"b"}]']] }),
    );
    assert.deepEqual(tables[0]?.columns, [{ name: "a", type: "myclrtype" }, { name: "b", type: "unknown" }]);
});

test("leaves out foreign keys that are only partly visible", async () => {
    const { foreignKeys } = await loadSchema(
        fakeRun({
            tables: [orders, user],
            foreignKeys: [
                ["to invisible table", "1", "99", '[{"f":"user_id"}]'],
                ["from invisible table", "99", "2", '[{"t":"id"}]'],
                ["invisible column", "1", "2", '[{"f":"id","t":"id"},{"f":"user_id"}]'],
                ["no columns", "1", "2", null],
                ["visible", "1", "2", '[{"f":"user_id","t":"id"}]'],
            ],
        }),
    );
    assert.deepEqual(foreignKeys.map((key) => key.name), ["visible"]);
});

test("passes on query errors", async () => {
    const run: RunQuery = async () => {
        throw new Error("no connection");
    };
    await assert.rejects(loadSchema(run), /no connection/);
    await assert.rejects(readSchemaFingerprint(run), /no connection/);
});

test("reads the fingerprint with one query", async () => {
    let queries = 0;
    const fingerprint = (row: (string | null)[]): Promise<string> =>
        readSchemaFingerprint(async () => {
            queries++;
            return [row];
        });
    assert.equal(await fingerprint(["2", "2026-12-29 20:00:00.000", "123", "dbo"]), "2|2026-12-29 20:00:00.000|123|dbo");
    assert.equal(queries, 1);
    // An empty database.
    assert.equal(await fingerprint(["0", null, null, null]), "0|||");
});

test("asks about a database with any name", async () => {
    const queries: string[] = [];
    const answer = (value: string | null): RunQuery => async (sql) => {
        queries.push(sql);
        return [[value]];
    };
    assert.equal(await canOpenDatabase(answer("1"), "it's"), true);
    assert.equal(await canOpenDatabase(answer("0"), "sales"), false);
    assert.equal(await canOpenDatabase(answer(null), "sales"), false);
    assert.deepEqual(queries[0], "select has_dbaccess(N'it''s')");
});
