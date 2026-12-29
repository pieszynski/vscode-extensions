import assert from "node:assert/strict";
import { test } from "node:test";
import { createJoinCompletion } from "../../src/core/joinCompletion.ts";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import type { Column, DatabaseSchema, ForeignKey, OnClause, Table, TableRef } from "../../src/core/types.ts";

// ---- Helpers ----

/** A table from text such as `table("dbo.user", "id*, name nvarchar")`. `*` marks the primary key, int is the default. */
function table(fullName: string, columnList: string): Table {
    const [schema = "", name = ""] = fullName.split(".");
    const primaryKey: string[] = [];
    const columns = columnList.split(",").map((text): Column => {
        const [, column = "", star, type = "int"] = /^\s*(\[.+\]|[^\s*]+)(\*?)\s*(\w+)?\s*$/.exec(text) ?? [];
        const columnName = column.replace(/^\[(.+)\]$/, "$1");
        if (star) {
            primaryKey.push(columnName);
        }
        return { name: columnName, type };
    });
    return { schema, name, columns, primaryKey };
}

/** A foreign key from text such as `foreignKey("dbo.orders(created_by) -> dbo.user(id)")`. */
function foreignKey(text: string): ForeignKey {
    const [from, to] = text.split(" -> ").map((end) => {
        const [, schema = "", tableName = "", columns = ""] = /^(.+?)\.(.+)\((.+)\)$/.exec(end) ?? [];
        return { schema, table: tableName, columns: columns.split(", ") };
    });
    return { name: text, from: from!, to: to! };
}

/** Table references from text such as `refs("user a, dbo.orders o, address")`. */
function refs(text: string): TableRef[] {
    return text.split(", ").map((source) => {
        const [name = "", alias] = source.split(" ");
        return { nameParts: name.split("."), refText: alias ?? name, supported: true };
    });
}

function on(left: string | TableRef[], right: string | TableRef[], keyword = "on"): OnClause {
    return {
        kind: "on",
        left: typeof left === "string" ? refs(left) : left,
        right: typeof right === "string" ? refs(right) : right,
        keyword,
        typed: "",
        needsSpace: false,
        followedByCondition: false,
    };
}

function complete(context: OnClause, tables: Table[], keys: string[] = [], nameMatching = true): readonly string[] {
    const schema: DatabaseSchema = { defaultSchema: "dbo", tables, foreignKeys: keys.map(foreignKey) };
    return createJoinCompletion({ nameMatching }).complete(context, createSchemaIndex(schema));
}

/** Results of joining `a` to `b` by names only. */
function byName(a: Table, b: Table): readonly string[] {
    return complete(on(`${a.schema}.${a.name} a`, `${b.schema}.${b.name} b`), [a, b]);
}

// The same tables as test/schema.sql.
const tables = [
    table("dbo.user", "id*, name nvarchar"),
    table("dbo.address", "id*, userid, street nvarchar"),
    table("dbo.phone", "id*, userid, number varchar"),
    table("dbo.orders", "id*, created_by, updated_by"),
    table("dbo.order_line", "order_id*, line_no*"),
    table("dbo.shipment", "id*, order_id, line_no"),
    table("dbo.employee", "id*, manager_id"),
    table("my sales.invoice item", "id*, [user id]"),
];
const keys = [
    "dbo.phone(userid) -> dbo.user(id)",
    "dbo.orders(created_by) -> dbo.user(id)",
    "dbo.orders(updated_by) -> dbo.user(id)",
    "dbo.order_line(order_id) -> dbo.orders(id)",
    "dbo.shipment(order_id, line_no) -> dbo.order_line(order_id, line_no)",
    "dbo.employee(manager_id) -> dbo.employee(id)",
    "my sales.invoice item(user id) -> dbo.user(id)",
];

// ---- Foreign keys ----

test("suggests a foreign key held by the right or the left table, left table first", () => {
    assert.deepEqual(complete(on("user a", "phone b"), tables, keys), ["a.id = b.userid"]);
    assert.deepEqual(complete(on("phone b", "user a"), tables, keys), ["b.userid = a.id"]);
});

test("suggests every key between two tables in column order, whatever order they were loaded in", () => {
    const expected = ["u.id = o.created_by", "u.id = o.updated_by"];
    assert.deepEqual(complete(on("user u", "orders o"), tables, keys), expected);
    assert.deepEqual(complete(on("user u", "orders o"), tables, keys.toReversed()), expected);
});

test("suggests a key with several columns as one condition in key order", () => {
    assert.deepEqual(complete(on("order_line l", "shipment s"), tables, keys), [
        "l.order_id = s.order_id and l.line_no = s.line_no",
    ]);
    assert.deepEqual(
        complete(on("shipment s", "order_line l"), tables, ["dbo.shipment(line_no, order_id) -> dbo.order_line(line_no, order_id)"]),
        ["s.line_no = l.line_no and s.order_id = l.order_id"],
    );
});

test("writes AND in upper case only when the keyword is all upper case", () => {
    const joiner = (keyword: string) =>
        / (and) /i.exec(complete(on("order_line l", "shipment s", keyword), tables, keys)[0] ?? "")?.[1];
    assert.equal(joiner("ON"), "AND");
    assert.equal(joiner("on"), "and");
    assert.equal(joiner("On"), "and");
});

test("ranks keys that share their first column by the next one", () => {
    const parent = table("dbo.parent", "tenant*, id*");
    const child = table("dbo.child", "tenant, first_id, second_id");
    const childKeys = [
        "dbo.child(tenant, second_id) -> dbo.parent(tenant, id)",
        "dbo.child(tenant, first_id) -> dbo.parent(tenant, id)",
    ];
    assert.deepEqual(complete(on("parent p", "child c"), [parent, child], childKeys), [
        "p.tenant = c.tenant and p.id = c.first_id",
        "p.tenant = c.tenant and p.id = c.second_id",
    ]);
});

test("ranks keys in opposite directions by column position, then left table first", () => {
    const a = table("dbo.a", "id*, x, b_id");
    const b = table("dbo.b", "id*, a_id, y_id");
    const ab = "dbo.a(b_id) -> dbo.b(id)";
    assert.deepEqual(complete(on("a", "b"), [a, b], [ab, "dbo.b(a_id) -> dbo.a(id)"]), ["a.id = b.a_id", "a.b_id = b.id"]);
    assert.deepEqual(complete(on("a", "b"), [a, b], ["dbo.b(y_id) -> dbo.a(id)", ab]), ["a.b_id = b.id", "a.id = b.y_id"]);
});

test("removes duplicates", () => {
    const key = "dbo.phone(userid) -> dbo.user(id)";
    assert.deepEqual(complete(on("user a", "phone b"), tables, [key, key]), ["a.id = b.userid"]);
});

test("keeps a key whose column is missing from the table, but ranks it last", () => {
    const orderKeys = ["dbo.orders(hidden) -> dbo.user(id)", "dbo.orders(updated_by) -> dbo.user(id)"];
    assert.deepEqual(complete(on("user u", "orders o"), tables, orderKeys), ["u.id = o.updated_by", "u.id = o.hidden"]);
});

// ---- Several tables ----

test("puts the most recently joined left table first", () => {
    assert.deepEqual(complete(on("user u, employee e, orders o", "phone p, order_line l"), tables, keys), [
        "o.id = l.order_id",
        "u.id = p.userid",
    ]);
    assert.deepEqual(complete(on("user u1, user u2", "phone p"), tables, keys), [
        "u2.id = p.userid",
        "u1.id = p.userid",
    ]);
});

test("puts the last right table first for the same left table", () => {
    assert.deepEqual(complete(on("user u", "phone p, orders o"), tables, keys), [
        "u.id = o.created_by",
        "u.id = o.updated_by",
        "u.id = p.userid",
    ]);
});

test("puts all foreign keys before all name matches", () => {
    // The name match belongs to the most recent table, but still comes last.
    assert.deepEqual(complete(on("phone p, address a", "user u"), tables, keys), ["p.userid = u.id", "a.userid = u.id"]);
});

test("skips unsupported and unknown tables but keeps the others", () => {
    const left: TableRef[] = [
        ...refs("user u, missing m"),
        { nameParts: ["user"], refText: "cte", supported: false },
        { nameParts: [], refText: "", supported: false },
        { nameParts: ["db", "dbo", "user"], refText: "x", supported: false },
    ];
    assert.deepEqual(complete(on(left, "phone p"), tables, keys), ["u.id = p.userid"]);
    assert.deepEqual(complete(on("user u", "missing m"), tables, keys), []);
    assert.deepEqual(complete(on([], []), tables, keys), []);
});

test("suggests nothing outside of ON", () => {
    const schema = createSchemaIndex({ defaultSchema: "dbo", tables, foreignKeys: [] });
    assert.deepEqual(createJoinCompletion({ nameMatching: true }).complete({ kind: "other" }, schema), []);
});

// ---- Name matching ----

test("matches the table name plus the key name, in either direction", () => {
    assert.deepEqual(complete(on("user a", "address b"), tables, keys), ["a.id = b.userid"]);
    assert.deepEqual(complete(on("address b", "user a"), tables, keys), ["b.userid = a.id"]);
});

test("does not match names when it is turned off, or when the pair has a foreign key", () => {
    assert.deepEqual(complete(on("user a", "address b"), tables, keys, false), []);
    const child = table("dbo.child", "id*, user_id, owner");
    assert.deepEqual(complete(on("user u", "child c"), [tables[0]!, child], ["dbo.child(owner) -> dbo.user(id)"]), [
        "u.id = c.owner",
    ]);
});

test("ignores case and underscores in names", () => {
    for (const column of ["userid", "user_id", "UserId", "USER_ID", "_User_Id"]) {
        assert.deepEqual(byName(table("dbo.User", "Id*"), table("dbo.x", `id*, ${column}`)), [`a.Id = b.${column}`]);
    }
    assert.deepEqual(byName(table("dbo.Order_Lines", "ID*"), table("dbo.x", "OrderLineId")), ["a.ID = b.OrderLineId"]);
});

test("allows singular and plural table names", () => {
    const pairs = [
        ["users", "user"], ["addresses", "address"], ["categories", "category"], ["boxes", "box"],
        ["branches", "branch"], ["keys", "key"], ["statuses", "status"], ["databases", "database"], ["address", "address"],
    ];
    for (const [tableName, prefix] of pairs) {
        assert.deepEqual(byName(table(`dbo.${tableName}`, "id*"), table("dbo.x", `${prefix}_id`)), [`a.id = b.${prefix}_id`]);
    }
    assert.deepEqual(byName(table("dbo.user", "id*"), table("dbo.x", "users_id")), ["a.id = b.users_id"]);
});

test("does not match names that are only similar", () => {
    const columns = ["user", "id_user", "userids", "superuser_id", "user_name_id", "use_id", "useres_id", "uid"];
    for (const column of columns) {
        assert.deepEqual(byName(table("dbo.users", "id*"), table("dbo.x", column)), [], column);
    }
    assert.deepEqual(byName(table("dbo.address", "id*"), table("dbo.x", "addres_id")), []);
    assert.deepEqual(byName(table("dbo.key", "id*"), table("dbo.x", "kies_id")), []);
});

test("matches equal names only when the primary key has a specific name", () => {
    assert.deepEqual(byName(table("dbo.user", "user_id*"), table("dbo.address", "id*, UserId")), ["a.user_id = b.UserId"]);
    assert.deepEqual(byName(table("dbo.user", "user_id*"), table("dbo.profile", "user_id*")), ["a.user_id = b.user_id"]);
    const generic = ["id", "ID", "code", "key", "name", "guid", "uid", "no", "nr", "number", "type", "value", "status", "date"];
    for (const name of generic) {
        assert.deepEqual(byName(table("dbo.user", `${name}*`), table("dbo.address", `${name}*`)), [], name);
        assert.deepEqual(byName(table("dbo.user", `${name}*`), table("dbo.address", `x*, ${name}`)), [], name);
    }
});

test("allows a generic key name after the table name", () => {
    assert.deepEqual(byName(table("dbo.country", "code* char"), table("dbo.x", "code char, country_code varchar")), [
        "a.code = b.country_code",
    ]);
});

test("needs a primary key with one column on one side", () => {
    assert.deepEqual(byName(table("dbo.user", "id"), table("dbo.x", "user_id")), [], "no primary key");
    assert.deepEqual(byName(table("dbo.user", "id*, tenant*"), table("dbo.x", "user_id")), [], "two columns");
    assert.deepEqual(byName(table("dbo.user", "user_id"), table("dbo.x", "user_id")), [], "same name, no key");
    const broken: Table = { ...table("dbo.user", "name"), primaryKey: ["id"] };
    assert.deepEqual(byName(broken, table("dbo.x", "user_id")), [], "key column missing");
});

test("matches only compatible types", () => {
    const match = (a: string, b: string) => byName(table("dbo.user", `id* ${a}`), table("dbo.x", `user_id ${b}`)).length;
    const compatible = [
        ["int", "int"], ["int", "bigint"], ["tinyint", "smallint"], ["int", "decimal"], ["numeric", "bigint"],
        ["char", "nvarchar"], ["varchar", "nchar"], ["uniqueidentifier", "uniqueidentifier"],
        ["date", "datetime2"], ["time", "time"], ["datetime", "smalldatetime"], ["binary", "varbinary"], ["hierarchyid", "hierarchyid"],
    ];
    const incompatible = [
        ["int", "varchar"], ["int", "uniqueidentifier"], ["uniqueidentifier", "nvarchar"], ["int", "datetime"],
        ["varbinary", "int"], ["time", "date"], ["time", "datetime"], ["hierarchyid", "varbinary"], ["constructor", "__proto__"],
    ];
    for (const [a = "", b = ""] of compatible) {
        assert.equal(match(a, b), 1, `${a} and ${b}`);
        assert.equal(match(b, a), 1, `${b} and ${a}`);
    }
    for (const [a = "", b = ""] of incompatible) {
        assert.equal(match(a, b), 0, `${a} and ${b}`);
        assert.equal(match(b, a), 0, `${b} and ${a}`);
    }
});

test("ranks several name matches in column order", () => {
    assert.deepEqual(byName(table("dbo.user", "id*"), table("dbo.x", "users_id, userid, user_id")), [
        "a.id = b.users_id",
        "a.id = b.userid",
        "a.id = b.user_id",
    ]);
    // The matched columns are in different tables here: b.a_id is second, a.b_id is third.
    assert.deepEqual(byName(table("dbo.a", "id*, x, b_id"), table("dbo.b", "id*, a_id")), ["a.id = b.a_id", "a.b_id = b.id"]);
});

// ---- Self-joins ----

test("offers both directions of a self-join, foreign key on the left first", () => {
    assert.deepEqual(complete(on("employee e", "employee m"), tables, keys), ["e.manager_id = m.id", "e.id = m.manager_id"]);
});

test("ranks several self-referencing keys by column, then direction", () => {
    const employee = table("dbo.employee", "id*, manager_id, mentor_id");
    const selfKeys = ["dbo.employee(mentor_id) -> dbo.employee(id)", "dbo.employee(manager_id) -> dbo.employee(id)"];
    assert.deepEqual(complete(on("employee e", "employee m"), [employee], selfKeys), [
        "e.manager_id = m.id",
        "e.id = m.manager_id",
        "e.mentor_id = m.id",
        "e.id = m.mentor_id",
    ]);
});

test("applies name matching to self-joins without a foreign key", () => {
    assert.deepEqual(complete(on("node a", "node b"), [table("dbo.node", "id*, node_id")]), [
        "a.node_id = b.id",
        "a.id = b.node_id",
    ]);
    assert.deepEqual(complete(on("node a", "node b"), [table("dbo.node", "id*, parent")]), []);
    // The key must not match itself, which would only join each row with itself.
    assert.deepEqual(complete(on("node a", "node b"), [table("dbo.node", "node_id*")]), []);
});

test("suggests nothing for a pair with the same reference", () => {
    assert.deepEqual(complete(on("employee", "employee"), tables, keys), []);
    assert.deepEqual(complete(on("employee", "Employee"), tables, keys), []);
    assert.deepEqual(complete(on("employee", "[employee]"), tables, keys), []);
    assert.deepEqual(complete(on("user x", "phone X"), tables, keys), []);
    assert.deepEqual(complete(on("employee x, employee e", "employee X"), tables, keys).length, 2, "other pairs still work");
});

// ---- Text ----

test("uses the reference as written and brackets only where needed", () => {
    const left: TableRef[] = [{ nameParts: ["dbo", "user"], refText: "dbo.[user]", supported: true }];
    const right: TableRef[] = [
        { nameParts: ["my sales", "invoice item"], refText: "[my sales].[invoice item]", supported: true },
    ];
    assert.deepEqual(complete(on(left, right), tables, keys), ["dbo.[user].id = [my sales].[invoice item].[user id]"]);
    // `user.id` is not valid SQL, so a reserved word gets brackets even if the user left them out.
    assert.deepEqual(complete(on("user", "address"), tables, keys), ["[user].id = address.userid"]);
});

test("puts brackets around reserved words and escapes closing brackets", () => {
    const parent = table("dbo.parent", "key*");
    const child = table("dbo.child", "order, [a]b]");
    assert.deepEqual(
        complete(on("parent p", "child c"), [parent, child], [
            "dbo.child(a]b) -> dbo.parent(key)",
            "dbo.child(order) -> dbo.parent(key)",
        ]),
        ["p.[key] = c.[order]", "p.[key] = c.[a]]b]"],
    );
});

// ---- Speed ----

test("is fast with 5,000 tables and 10,000 foreign keys", (t) => {
    const count = 5000;
    const bigTables = Array.from({ length: count }, (_, i) =>
        table(`dbo.table${i}`, `id*, ${Array.from({ length: 19 }, (_, c) => `column${c}`).join(", ")}`),
    );
    const bigKeys = Array.from({ length: count * 2 }, (_, i) =>
        foreignKey(`dbo.table${i % count}(column${i < count ? 0 : 1}) -> dbo.table${(i * 7 + 1) % count}(id)`),
    );

    const buildStart = performance.now();
    const schema = createSchemaIndex({ defaultSchema: "dbo", tables: bigTables, foreignKeys: bigKeys });
    const buildTime = performance.now() - buildStart;

    const module = createJoinCompletion({ nameMatching: true });
    const completeStart = performance.now();
    const texts = module.complete(on("table3 x, table1 a", "table8 b"), schema);
    const completeTime = performance.now() - completeStart;

    assert.deepEqual(texts, ["a.column0 = b.id", "a.column1 = b.id"]);
    t.diagnostic(`index build ${buildTime.toFixed(1)} ms, one complete() call ${completeTime.toFixed(2)} ms`);
    // Far above the usual times, to catch only a real slowdown.
    assert.ok(buildTime < 1000, `index build took ${buildTime} ms`);
    assert.ok(completeTime < 50, `complete() took ${completeTime} ms`);
});
