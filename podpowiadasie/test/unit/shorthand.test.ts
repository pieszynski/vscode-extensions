import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createJoinCompletion } from "../../src/core/joinCompletion.ts";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import { completeShorthand, readShorthand } from "../../src/core/shorthand.ts";
import type { ListEntry } from "../../src/core/shorthand.ts";
import { database, foreignKey, table, withoutAddressKey } from "./fixtures.ts";

const join = createJoinCompletion({ nameMatching: true });

function entries(sql: string, schema = withoutAddressKey): ListEntry[] {
    const shorthand = readShorthand(sql, sql.length);
    return shorthand ? completeShorthand(shorthand, createSchemaIndex(schema), join) : [];
}

const labels = (sql: string, schema = withoutAddressKey) => entries(sql, schema).map(({ label }) => label);
const queries = (sql: string, schema = withoutAddressKey) =>
    entries(sql, schema).flatMap(({ snippet, text }) => (snippet ? [text] : []));

describe("where it applies", () => {
    const applies = (sql: string, offset = sql.length) => readShorthand(sql, offset) !== undefined;

    test("on a line of its own at the start of a statement", () => {
        for (const before of ["", "use x\ngo\n", "select 1;\n", "-- note\n", "select 1 from a\n\n", "select 1\r\n\r\n", "go\n  "]) {
            assert.ok(applies(`${before}us`), JSON.stringify(before));
            assert.ok(applies(`${before}dbo.user, address`), JSON.stringify(before));
        }
        assert.ok(applies("us\nselect 1", 2));
    });

    test("not inside other SQL", () => {
        for (const sql of [
            "", " ", "select us", "select id,\nus", "select *\nfrom user\nus", "select\n\n    id, us", "user ", "user u",
            "user,,", ",us", "user.", "a.b.c", "-- us", "/* us", "'us", "user;us er", "exec us", "user = 1", "us(", "[us",
        ]) {
            assert.equal(applies(sql), sql === "user.", JSON.stringify(sql));
        }
        assert.ok(!applies("user from x", 4));
        assert.ok(!applies("user", 2));
    });

    test("knows the database of the last USE", () => {
        assert.equal(readShorthand("use sales\ngo\nus", 15)?.database, "sales");
        assert.equal(readShorthand("us", 2)?.database, undefined);
    });
});

describe("table names", () => {
    test("match what is typed, whatever the case", () => {
        assert.deepEqual(labels("us"), ["user"]);
        assert.deepEqual(labels("OR"), ["order_line", "orders"]);
        assert.deepEqual(labels("inv"), ["[my sales].[invoice item]"]);
        assert.deepEqual(labels("dbo.or"), ["dbo.order_line", "dbo.orders"]);
        assert.deepEqual(labels("xyz"), []);
    });

    test("only related tables right after a comma, with the condition", () => {
        assert.deepEqual(
            entries("user,").map(({ label, detail }) => [label, detail]),
            [
                ["address", "u.id = a.userid"],
                ["orders", "u.id = o.created_by"],
                ["phone", "u.id = p.userid"],
                ["[my sales].[invoice item]", "u.id = ii.[user id]"],
            ],
        );
    });

    test("related tables first while typing", () => {
        const schema = database(
            [table("a", "id* int"), table("bb", "id* int"), table("bc", "id* int, x int")],
            [foreignKey("bc(x)", "a(id)")],
        );
        assert.deepEqual(labels("a,b", schema), ["bc", "bb"]);
    });

    test("nothing after an unknown table or a finished keyword", () => {
        assert.deepEqual(labels("nope,us"), []);
        const schema = database([table("goods", "id* int"), table("end_user", "id* int")]);
        assert.deepEqual(labels("go", schema), []);
        assert.deepEqual(labels("end", schema), []);
        assert.deepEqual(labels("goo", schema), ["goods"]);
    });
});

describe("queries", () => {
    test("one table", () => {
        assert.deepEqual(queries("user"), ["select *\nfrom [user] u"]);
        assert.equal(entries("user")[0]?.snippet, "select ${1:*}\nfrom [user] u$0");
    });

    test("two tables", () => {
        const [entry] = entries("user,address");
        assert.equal(entry?.text, "select *\nfrom [user] u\njoin address a on u.id = a.userid");
        assert.equal(entry?.detail, "u.id = a.userid");
        assert.equal(entry?.start, 0);
        assert.equal(entry?.filterText, "user,address");
        assert.deepEqual(queries("dbo.user, address"), [
            "select *\nfrom dbo.[user] u\njoin address a on u.id = a.userid",
        ]);
    });

    test("one entry for each way to join", () => {
        assert.deepEqual(entries("user,orders").filter(({ snippet }) => snippet).map(({ detail }) => detail), [
            "u.id = o.created_by",
            "u.id = o.updated_by",
        ]);
    });

    test("three tables, also if the one in the middle comes last", () => {
        const chain = "join orders o on u.id = o.created_by\njoin order_line ol on o.id = ol.order_id";
        assert.equal(queries("user,orders,order_line")[0], `select *\nfrom [user] u\n${chain}`);
        assert.equal(
            queries("address,phone,user")[0],
            "select *\nfrom address a\njoin [user] u on a.userid = u.id\njoin phone p on u.id = p.userid",
        );
    });

    test("a table joined with itself", () => {
        assert.equal(
            queries("employee,employee")[0],
            "select *\nfrom employee e\njoin employee e2 on e.manager_id = e2.id",
        );
    });

    test("leaves the condition to the user if there is no relation", () => {
        const [entry] = entries("address,orders");
        assert.equal(entry?.detail, "…");
        assert.equal(entry?.snippet, "select ${1:*}\nfrom address a\njoin orders o on $2$0");
    });

    test("aliases are never reserved words, and names are escaped in the snippet", () => {
        const schema = database([table("item_state", "id* int"), table("Order$Line", "id* int, item_state_id int")]);
        const [entry] = entries("item_state,Order$Line", schema);
        assert.equal(entry?.text, "select *\nfrom item_state is2\njoin Order$Line ol on is2.id = ol.item_state_id");
        assert.ok(entry?.snippet?.includes("join Order\\$Line ol on"));
    });
});

test("is fast with 5,000 tables", () => {
    const tables = Array.from({ length: 5000 }, (_, i) => table(`table_${i}`, `id* int, table_${i >> 1}_id int, note int`));
    const keys = tables.slice(1).map((_, i) => foreignKey(`table_${i + 1}(table_${(i + 1) >> 1}_id)`, `table_${(i + 1) >> 1}(id)`));
    const schema = createSchemaIndex(database(tables, keys));
    const run = (sql: string) => completeShorthand(readShorthand(sql, sql.length)!, schema, join);
    run("table_1,ta");
    for (const sql of ["ta", "table_1,", "table_1,ta", "table_1,table_2"]) {
        const start = performance.now();
        assert.ok(run(sql).length > 0);
        const elapsed = performance.now() - start;
        assert.ok(elapsed < 200, `${sql} took ${elapsed.toFixed(0)} ms`);
        if (process.env.SHOW_TIMES) {
            console.log(sql, `${elapsed.toFixed(1)} ms`);
        }
    }
});
