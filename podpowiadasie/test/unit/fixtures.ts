import type { Column, DatabaseSchema, ForeignKey, Table } from "../../src/core/types.ts";

function splitName(name: string): { schema: string; table: string } {
    const dot = name.indexOf(".");
    return dot < 0 ? { schema: "dbo", table: name } : { schema: name.slice(0, dot), table: name.slice(dot + 1) };
}

/**
 * Example: `table("sales.invoice", "id* int, user id int")`.
 * `*` marks primary key columns, `!` after it columns that can't be written, and the last word is the type.
 */
export function table(name: string, columnList: string): Table {
    const columns: Column[] = [];
    const primaryKey: string[] = [];
    for (const item of columnList.split(",").map((text) => text.trim())) {
        const space = item.lastIndexOf(" ");
        const isGenerated = item.charAt(space - 1) === "!";
        const marked = item.slice(0, isGenerated ? space - 1 : space);
        const columnName = marked.endsWith("*") ? marked.slice(0, -1) : marked;
        columns.push({ name: columnName, type: item.slice(space + 1), ...(isGenerated ? { isGenerated } : {}) });
        if (marked !== columnName) {
            primaryKey.push(columnName);
        }
    }
    const { schema, table: tableName } = splitName(name);
    return { schema, name: tableName, columns, primaryKey };
}

/** Example: `foreignKey("shipment(order_id, line_no)", "order_line(order_id, line_no)")`. */
export function foreignKey(from: string, to: string): ForeignKey {
    const side = (text: string): ForeignKey["from"] => {
        const open = text.indexOf("(");
        const columns = text.slice(open + 1, -1).split(",").map((column) => column.trim());
        return { ...splitName(text.slice(0, open)), columns };
    };
    return { name: `FK ${from} ${to}`, from: side(from), to: side(to) };
}

export function database(tables: readonly Table[], foreignKeys: readonly ForeignKey[] = []): DatabaseSchema {
    return { defaultSchema: "dbo", tables, foreignKeys };
}

const tables = [
    table("user", "id* int, name nvarchar"),
    table("address", "id* int, userid int, street nvarchar"),
    table("phone", "id* int, userid int, number varchar"),
    table("orders", "id* int, created_by int, updated_by int"),
    table("order_line", "order_id* int, line_no* int"),
    table("shipment", "id* int, order_id int, line_no int"),
    table("employee", "id* int, manager_id int"),
    table("my sales.invoice item", "id* int, user id int"),
];

const foreignKeys = [
    foreignKey("phone(userid)", "user(id)"),
    // Deliberately not in column order, because the suggestions must be.
    foreignKey("orders(updated_by)", "user(id)"),
    foreignKey("orders(created_by)", "user(id)"),
    foreignKey("order_line(order_id)", "orders(id)"),
    foreignKey("shipment(order_id, line_no)", "order_line(order_id, line_no)"),
    foreignKey("employee(manager_id)", "employee(id)"),
    foreignKey("my sales.invoice item(user id)", "user(id)"),
];

/** Same tables and keys as test/schema.sql: `address` has no foreign key to `user`. */
export const withoutAddressKey: DatabaseSchema = database(tables, foreignKeys);

/** The same, plus a foreign key from `address.userid` to `user.id`. */
export const withAddressKey: DatabaseSchema = database(tables, [
    ...foreignKeys,
    foreignKey("address(userid)", "user(id)"),
]);
