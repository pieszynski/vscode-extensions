import assert from "node:assert/strict";
import { test } from "node:test";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import type { ForeignKey, Table } from "../../src/core/types.ts";

function table(schema: string, name: string): Table {
    return { schema, name, columns: [{ name: "id", type: "int" }], primaryKey: ["id"] };
}

function foreignKey(from: Table, to: Table, fromColumns = ["x"], toColumns = ["id"]): ForeignKey {
    return {
        name: `FK_${from.name}_${to.name}`,
        from: { schema: from.schema, table: from.name, columns: fromColumns },
        to: { schema: to.schema, table: to.name, columns: toColumns },
    };
}

function index(tables: Table[], foreignKeys: ForeignKey[] = [], defaultSchema = "dbo") {
    return createSchemaIndex({ defaultSchema, tables, foreignKeys });
}

test("finds a table with and without its schema", () => {
    const user = table("dbo", "user");
    const item = table("my sales", "invoice item");
    const schema = index([user, item]);
    assert.equal(schema.findTable(["user"]), user);
    assert.equal(schema.findTable(["dbo", "user"]), user);
    assert.equal(schema.findTable(["my sales", "invoice item"]), item);
});

test("looks in the default schema and then in dbo when there is no schema name", () => {
    const dboUser = table("dbo", "user");
    const salesUser = table("sales", "user");
    const dboOnly = table("dbo", "address");
    const otherOnly = table("hr", "employee");
    const schema = index([dboUser, salesUser, dboOnly, otherOnly], [], "sales");
    assert.equal(schema.findTable(["user"]), salesUser);
    assert.equal(schema.findTable(["address"]), dboOnly);
    assert.equal(schema.findTable(["employee"]), undefined);
    assert.equal(schema.findTable(["sales", "address"]), undefined, "an explicit schema has no fallback");
});

test("ignores case, but prefers an exact match", () => {
    const upper = table("dbo", "USER");
    const lower = table("dbo", "user");
    const schema = index([upper, lower]);
    assert.equal(schema.findTable(["user"]), lower);
    assert.equal(schema.findTable(["USER"]), upper);
    assert.equal(schema.findTable(["DBO", "User"]), upper, "the first table wins if none is exact");
    assert.equal(index([lower], [], "DBO").findTable(["User"]), lower);
});

test("finds nothing for unknown names or any other number of parts", () => {
    const schema = index([table("dbo", "user")]);
    assert.equal(schema.findTable(["address"]), undefined);
    assert.equal(schema.findTable(["sales", "user"]), undefined);
    assert.equal(schema.findTable([]), undefined);
    assert.equal(schema.findTable([""]), undefined);
    assert.equal(schema.findTable(["db", "dbo", "user"]), undefined);
    assert.equal(schema.findTable(["server", "db", "dbo", "user"]), undefined);
});

test("finds foreign keys in either direction", () => {
    const user = table("dbo", "user");
    const orders = table("dbo", "orders");
    const address = table("dbo", "address");
    const createdBy = foreignKey(orders, user, ["created_by"]);
    const updatedBy = foreignKey(orders, user, ["updated_by"]);
    const lastOrder = foreignKey(user, orders, ["last_order_id"]);
    const schema = index([user, orders, address], [createdBy, updatedBy, lastOrder]);
    assert.deepEqual(schema.foreignKeysBetween(user, orders), [createdBy, updatedBy, lastOrder]);
    assert.deepEqual(schema.foreignKeysBetween(orders, user), [createdBy, updatedBy, lastOrder]);
    assert.deepEqual(schema.foreignKeysBetween(user, address), []);
    assert.deepEqual(schema.foreignKeysBetween(user, user), []);
});

test("finds a self-referencing key once", () => {
    const employee = table("dbo", "employee");
    const manager = foreignKey(employee, employee, ["manager_id"]);
    assert.deepEqual(index([employee], [manager]).foreignKeysBetween(employee, employee), [manager]);
});

test("does not mix up tables with the same name in different schemas", () => {
    const user = table("dbo", "user");
    const orders = table("dbo", "orders");
    const salesOrders = table("sales", "orders");
    const schema = index([user, orders, salesOrders], [foreignKey(orders, user)]);
    assert.equal(schema.foreignKeysBetween(user, orders).length, 1);
    assert.deepEqual(schema.foreignKeysBetween(user, salesOrders), []);
});

test("does not mix up names that contain separators", () => {
    for (const separator of [".", ":", "|", " ", "\0", "\n", "]", ","]) {
        const first = table(`a${separator}b`, "c");
        const second = table("a", `b${separator}c`);
        const user = table("dbo", "user");
        const schema = index([first, second, user], [foreignKey(first, user)]);
        assert.equal(schema.findTable([`a${separator}b`, "c"]), first);
        assert.equal(schema.findTable(["a", `b${separator}c`]), second);
        assert.equal(schema.foreignKeysBetween(first, user).length, 1);
        assert.deepEqual(schema.foreignKeysBetween(second, user), []);
    }
});

test("handles names that are special in JavaScript", () => {
    const names = ["constructor", "__proto__", "toString", "hasOwnProperty"];
    const empty = index([]);
    for (const name of names) {
        assert.equal(empty.findTable([name]), undefined);
        assert.equal(empty.findTable([name, name]), undefined);
    }
    const tables = names.map((name) => table(name, name));
    const schema = index(tables, tables.map((from) => foreignKey(from, tables[0]!)));
    for (const [i, name] of names.entries()) {
        assert.equal(schema.findTable([name, name]), tables[i]);
        assert.equal(schema.foreignKeysBetween(tables[0]!, tables[i]!).length, 1);
    }
});

test("skips foreign keys it can't use", () => {
    const user = table("dbo", "user");
    const orders = table("dbo", "orders");
    const hidden = table("dbo", "hidden");
    const schema = index(
        [user, orders],
        [
            foreignKey(orders, hidden),
            foreignKey(hidden, orders),
            foreignKey(orders, user, [], []),
            foreignKey(orders, user, ["a", "b"], ["id"]),
        ],
    );
    assert.deepEqual(schema.foreignKeysBetween(orders, user), []);
    assert.deepEqual(schema.foreignKeysBetween(orders, hidden), []);
});

test("keeps the first of two tables with the same name", () => {
    const first = table("dbo", "user");
    assert.equal(index([first, table("dbo", "user")]).findTable(["user"]), first);
});
