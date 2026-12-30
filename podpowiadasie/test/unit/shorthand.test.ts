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
        for (const before of ["", "use x\ngo\n", "select 1;\n", "-- note\n", "select 1 from a\n\n", "select 1\r\n\r\n", "go\n  ", "select 1 from a\n\n-- note\n"]) {
            assert.ok(applies(`${before}us`), JSON.stringify(before));
            assert.ok(applies(`${before}dbo.user, address`), JSON.stringify(before));
        }
        assert.ok(applies("us\nselect 1", 2));
    });

    test("not inside other SQL", () => {
        for (const sql of [
            "", " ", "select us", "select id,\nus", "select *\nfrom user\nus", "select\n\n    id, us", "user ", "user u",
            "user,,", ",us", "user.", "a.b.c", "-- us", "/* us", "'us", "user;us er", "exec us", "user = 1", "us(", "[us",
            "with a as (select 1 x),\n\nus", "select id,\n\nus", "select 1 from a\n-- note\nus",
        ]) {
            assert.equal(applies(sql), sql === "user.", JSON.stringify(sql));
        }
        assert.ok(!applies("user from x", 4));
        assert.ok(!applies("user", 2));
    });

    test("with an operation after a single colon", () => {
        const operation = (sql: string) => readShorthand(sql, sql.length)?.operation;
        assert.equal(operation("user"), undefined);
        assert.equal(operation("user:"), "");
        assert.equal(operation("select 1\ngo\ndbo.[user], address:S58"), "S58");
        for (const sql of [
            "user::", "geography::Point", ":r", ":setvar", "user,:", "user.:", "user:s c", "user:58s", "user:s:", "user :s",
            "[us:", "-- user:s", "/* user:s", "'user:s", "select 1\nuser:s",
        ]) {
            assert.ok(!applies(sql), JSON.stringify(sql));
        }
        assert.ok(!applies("user:s from x", 6));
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
        const schema = database([table("beginners", "id* int"), table("end_user", "id* int")]);
        assert.deepEqual(labels("begin", schema), []);
        assert.deepEqual(labels("end", schema), []);
        assert.deepEqual(labels("beginn", schema), ["beginners"]);
    });
});

test("no table names for a finished keyword", () => {
    const schema = database(["assets", "Exceptions", "grant"].map((name) => table(name, "id* int")));
    for (const word of ["as", "AS", "except", "grant"]) {
        assert.deepEqual(labels(`create procedure dbo.x\n\n${word}`, schema), [], word);
    }
    assert.deepEqual(labels("create procedure dbo.x\n\nass", schema), ["assets"]);
    assert.deepEqual(labels("gra", schema), ["[grant]"]);
    assert.deepEqual(queries("[grant]", schema), ["select *\nfrom [grant] g"]);
});

test("the list keeps all tables in our order", () => {
    for (const sql of ["[dbo].us", "[my sales].", "user,[my sales].inv", "user,OR"]) {
        const found = entries(sql).filter(({ snippet }) => !snippet);
        assert.ok(found.length > 0, sql);
        assert.ok(found.every(({ start, filterText }) => filterText === sql.slice(start)), sql);
    }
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

test("names with any character in brackets", () => {
    const schema = database([table("order-lines", "id* int"), table("a:b", "id* int")]);
    assert.deepEqual(queries("[order-lines]", schema), ["select *\nfrom [order-lines] ol"]);
    assert.deepEqual(labels("[a:b]:s5", schema), ["select top 5"]);
    assert.equal(readShorthand(`print "${'a""'.repeat(40)}b`, 128), undefined);
});

test("aliases of names with unusual letters", () => {
    const schema = database([table("Satış_İade", "id* int"), table("İl", "id* int"), table("𠮷野", "id* int")]);
    assert.deepEqual(queries("Satış_İade", schema), ["select *\nfrom Satış_İade si"]);
    assert.deepEqual(queries("[𠮷野]", schema), ["select *\nfrom [𠮷野] t"]);
    assert.deepEqual(labels("i", schema), ["İl"]);
});

describe("operations after a colon", () => {
    const kinds = (sql: string, schema = withoutAddressKey) =>
        entries(sql, schema).map(({ label, detail }) => `${label} | ${detail}`);

    test("letters filter the list", () => {
        const [all, top, count] = [["select *", "select top 30", "select count(*)"], ["select top 30"], ["select count(*)"]];
        for (const [operation, expected] of [
            ["", [...all, "insert", "update", "delete", "merge"]], ["s", all], ["S", all], ["sel", all], ["select", all],
            ["st", top], ["selectt", top], ["sc", count], ["SC", count], ["selectcount", count],
            ["i", ["insert"]], ["u", ["update"]], ["DEL", ["delete"]], ["i5", []], ["du", []],
            ["s58", ["select top 58"]], ["st58", ["select top 58"]], ["s007", ["select top 7"]], ["s0", ["select top 0"]],
            ["sc5", []], ["58", []], ["x", []], ["m", ["merge"]], ["mx", []], ["sx", []],
        ] as const) {
            assert.deepEqual(labels(`user,address:${operation}`), expected, operation);
        }
    });

    test("writes the query", () => {
        const joined = "\nfrom [user] u\njoin address a on u.id = a.userid";
        assert.deepEqual(queries("user,address:s"), [
            `select *${joined}`, `select top 30 *${joined}`, `select count(*)${joined}`,
        ]);
        assert.deepEqual(queries("user:s58"), ["select top 58 *\nfrom [user] u"]);
        assert.equal(entries("user:s58")[0]?.snippet, "select top 58 ${1:*}\nfrom [user] u$0");
        assert.equal(entries("user:sc")[0]?.snippet, "select count(*)\nfrom [user] u$0");
        assert.equal(entries("address,orders:sc")[0]?.snippet, "select count(*)\nfrom address a\njoin orders o on $1$0");
    });

    test("every kind for the best join, then for the others", () => {
        assert.deepEqual(kinds("user,orders:s"), [
            "select * | u.id = o.created_by",
            "select top 30 | u.id = o.created_by",
            "select count(*) | u.id = o.created_by",
            "select * | u.id = o.updated_by",
            "select top 30 | u.id = o.updated_by",
            "select count(*) | u.id = o.updated_by",
        ]);
    });

    test("replaces everything that was written", () => {
        for (const sql of ["user,address:sc", "[user], address:sc", "[user], address"]) {
            const [entry] = entries(`select 1;\n${sql}`);
            assert.equal(entry?.start, 10);
            assert.equal(entry?.filterText, sql);
        }
    });

    test("nothing if a name isn't a table, as in a GOTO label", () => {
        for (const sql of ["retry:", "nope,user:s", "user,nope:s", "us:s"]) {
            assert.deepEqual(entries(sql), [], sql);
        }
    });
});

describe("statements that change the first table", () => {
    const first = (sql: string, schema = withoutAddressKey) => queries(sql, schema)[0];

    test("update", () => {
        assert.equal(first("user:u"), "update [user]\nset …\nwhere …");
        assert.equal(entries("user:u")[0]?.snippet, "update [user]\nset $1\nwhere $2$0");
        assert.equal(
            first("address,user:u"),
            "update a\nset …\nfrom address a\njoin [user] u on a.userid = u.id\nwhere …",
        );
        // The missing condition comes before WHERE.
        assert.equal(
            entries("address,orders:u")[0]?.snippet,
            "update a\nset $1\nfrom address a\njoin orders o on $2\nwhere $3$0",
        );
    });

    test("delete", () => {
        assert.equal(first("dbo.address:d"), "delete from dbo.address\nwhere …");
        assert.equal(first("address,user:d"), "delete a\nfrom address a\njoin [user] u on a.userid = u.id\nwhere …");
    });

    test("the first table stays first when the others are reordered", () => {
        const text = first("address,orders,user:d");
        assert.ok(text?.startsWith("delete a\nfrom address a\njoin [user] u on"), text);
    });

    test("insert into one table", () => {
        assert.equal(first("address:i"), "insert into address (id, userid, street)\nvalues (…)");
        assert.equal(entries("address:i")[0]?.snippet, "insert into address (id, userid, street)\nvalues ($1)$0");
        assert.equal(first("invoice item:i"), undefined);
        assert.equal(first("[my sales].[invoice item]:i"), "insert into [my sales].[invoice item] (id, [user id])\nvalues (…)");
    });

    test("insert from a related table fills in the join and equal specific names", () => {
        assert.equal(first("address,user:i"), "insert into address (id, userid, street)\nselect …, u.id, …\nfrom [user] u");
        assert.equal(
            entries("address,user:i")[0]?.snippet,
            "insert into address (id, userid, street)\nselect $1, u.id, $2\nfrom [user] u$0",
        );
        assert.equal(
            first("shipment,order_line:i"),
            "insert into shipment (id, order_id, line_no)\nselect …, ol.order_id, ol.line_no\nfrom order_line ol",
        );
        const schema = database(
            [table("invoice", "id* int, order_id int, CustomerNo int, name varchar"), table("order", "id* int, customer_no int, name varchar")],
            [foreignKey("invoice(order_id)", "order(id)")],
        );
        assert.equal(
            first("invoice,order:i", schema),
            "insert into invoice (id, order_id, CustomerNo, name)\nselect …, o.id, o.customer_no, …\nfrom [order] o",
        );
    });

    test("insert from an unrelated table fills in all equal names", () => {
        const schema = database([table("user", "id* int, name nvarchar, note int"), table("user_import", "id int, Name nvarchar")]);
        const [entry] = entries("user,user_import:i", schema);
        assert.equal(entry?.text, "insert into [user] (id, name, note)\nselect ui.id, ui.Name, …\nfrom user_import ui");
        assert.equal(entry?.detail, "from user_import");
    });

    test("one insert for each way to join, but none twice", () => {
        assert.deepEqual(queries("orders,user:i"), [
            "insert into orders (id, created_by, updated_by)\nselect …, u.id, …\nfrom [user] u",
            "insert into orders (id, created_by, updated_by)\nselect …, …, u.id\nfrom [user] u",
        ]);
        const schema = database(
            [table("user", "id*! int, name nvarchar"), table("orders", "id*! int, created_by int, updated_by int")],
            [foreignKey("orders(created_by)", "user(id)"), foreignKey("orders(updated_by)", "user(id)")],
        );
        assert.deepEqual(queries("user,orders:i", schema), ["insert into [user] (name)\nselect …\nfrom orders o"]);
    });

    test("insert leaves out columns that can't be written", () => {
        const schema = database([table("log", "id*! int, text nvarchar, version! timestamp"), table("ticket", "id*! int")]);
        assert.equal(first("log:i", schema), "insert into log (text)\nvalues (…)");
        assert.equal(first("ticket:i", schema), "insert into ticket default values");
        assert.equal(first("ticket,log:i", schema), undefined);
    });

    test("insert takes one or two tables", () => {
        assert.deepEqual(labels("user,address,phone:i"), []);
        assert.deepEqual([...new Set(labels("user,address,phone:"))], [
            "select *", "select top 30", "select count(*)", "update", "delete",
        ]);
    });
});

describe("merge", () => {
    const importInto = (userColumns: string, importColumns: string, uniqueKeys: string[][] = []) => {
        const found = entries(
            "user,user_import:m",
            database([{ ...table("user", userColumns), uniqueKeys }, table("user_import", importColumns)]),
        );
        return found.map(({ text }) => text);
    };

    test("matches the primary key, then leaves the condition to the user", () => {
        const start = "merge into [user] as u\nusing user_import as ui on ";
        const rest =
            "\nwhen matched then\n    update set name = ui.name" +
            "\nwhen not matched then\n    insert (id, name) values (ui.id, ui.name);";
        assert.deepEqual(importInto("id* int, name nvarchar", "id int, name nvarchar"), [
            `${start}u.id = ui.id${rest}`,
            `${start}…${rest}`,
        ]);
        // A key that the second table doesn't have.
        assert.equal(importInto("id* int, name nvarchar", "name nvarchar")[0]?.split("\n")[1], "using user_import as ui on …");
    });

    test("one entry for each unique key that the second table has", () => {
        const texts = importInto(
            "id*! int, email nvarchar, tenant int, code int, name nvarchar",
            "id int, Email nvarchar, tenant int, name nvarchar",
            [["email"], ["code"], ["tenant", "name"]],
        );
        assert.deepEqual(texts.map((text) => text.split(" on ")[1]?.split("\n")[0]), [
            "u.id = ui.id", "u.email = ui.Email", "u.tenant = ui.tenant and u.name = ui.name", "…",
        ]);
        // An identity key is compared but not written, and the columns of the key aren't updated.
        assert.ok(texts[1]?.includes("update set tenant = ui.tenant, name = ui.name\n"), texts[1]);
        assert.ok(texts[1]?.endsWith("insert (email, tenant, name) values (ui.Email, ui.tenant, ui.name);"), texts[1]);
    });

    test("never updates the primary key", () => {
        const texts = importInto("id* int, email nvarchar, name nvarchar", "id int, email nvarchar, name nvarchar", [["email"]]);
        assert.ok(texts[1]?.includes("update set name = ui.name\n"), texts[1]);
        assert.ok(texts[2]?.includes("update set email = ui.email, name = ui.name\n"), texts[2]);
    });

    test("no update if there are only key columns", () => {
        assert.equal(
            importInto("id* int, note int", "id int")[0],
            "merge into [user] as u\nusing user_import as ui on u.id = ui.id" +
                "\nwhen not matched then\n    insert (id) values (ui.id);",
        );
    });

    test("doesn't match generic names of related tables", () => {
        assert.deepEqual(queries("user,phone:m"), [
            "merge into [user] as u\nusing phone as p on …\nwhen matched then\n    update set …" +
                "\nwhen not matched then\n    insert (…) values (…);",
        ]);
        assert.deepEqual(entries("order_line,shipment:m").map(({ detail }) => detail), [
            "ol.order_id = s.order_id and ol.line_no = s.line_no",
            "on …",
        ]);
    });

    test("needs exactly two tables, and isn't repeated for each join", () => {
        assert.deepEqual(labels("user:m"), []);
        assert.deepEqual(labels("user,address,phone:m"), []);
        assert.deepEqual(labels("user,orders:m"), ["merge"]);
    });
});

test("general names count if the second table holds the same rows", () => {
    const columns = "product_id* int, name nvarchar, status int, price int";
    for (const importColumns of [columns, columns.replace("*", "")]) {
        const schema = database([table("product", columns), table("product_import", importColumns)]);
        assert.equal(
            queries("product,product_import:m", schema)[0],
            "merge into product as p\nusing product_import as pi on p.product_id = pi.product_id" +
                "\nwhen matched then\n    update set name = pi.name, status = pi.status, price = pi.price" +
                "\nwhen not matched then\n    insert (product_id, name, status, price)" +
                " values (pi.product_id, pi.name, pi.status, pi.price);",
        );
    }
    // The status of an order isn't the status of the customer.
    const related = database([
        table("customer", "customer_id* int, status int"),
        table("orders", "order_id* int, customer_id int, status int"),
    ]);
    assert.ok(queries("customer,orders:m", related)[0]?.includes("on c.customer_id = o.customer_id"));
    assert.ok(!queries("customer,orders:m", related)[0]?.includes("status"));
});

test("general names of related tables don't count with name matching off either", () => {
    const off = createJoinCompletion({ nameMatching: false });
    const texts = (sql: string): string[] =>
        completeShorthand(readShorthand(sql, sql.length)!, createSchemaIndex(withoutAddressKey), off).map(({ text }) => text);
    assert.equal(texts("address,user:i")[0], "insert into address (id, userid, street)\nselect …, …, …\nfrom [user] u");
    // Only the entry where the user writes the condition.
    assert.equal(texts("user,address:m").length, 1);
});

test("finds foreign keys of any table in a huge database", () => {
    const tables = Array.from({ length: 3000 }, (_, i) => table(`t${i}`, "id* int, x int"));
    const schema = database(tables, [foreignKey("t10(x)", "t0(id)"), foreignKey("t2999(x)", "t0(id)")]);
    assert.deepEqual(labels("t0,", schema), ["t10", "t2999"]);
});

test("is fast with 5,000 tables", () => {
    const tables = Array.from({ length: 5000 }, (_, i) => table(`table_${i}`, `id* int, table_${i >> 1}_id int, note int`));
    const keys = tables.slice(1).map((_, i) => foreignKey(`table_${i + 1}(table_${(i + 1) >> 1}_id)`, `table_${(i + 1) >> 1}(id)`));
    const schema = createSchemaIndex(database(tables, keys));
    const run = (sql: string) => completeShorthand(readShorthand(sql, sql.length)!, schema, join);
    run("table_1,ta");
    for (const sql of ["ta", "table_1,", "table_1,ta", "table_1,table_2", "table_1,table_2:s"]) {
        // The fastest of a few runs, because other tests run at the same time.
        const times = Array.from({ length: 5 }, () => {
            const start = performance.now();
            assert.ok(run(sql).length > 0);
            return performance.now() - start;
        });
        const elapsed = Math.min(...times);
        assert.ok(elapsed < 50, `${sql} took ${elapsed.toFixed(0)} ms`);
        if (process.env.SHOW_TIMES) {
            console.log(sql, `${elapsed.toFixed(1)} ms`);
        }
    }
});
