import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, test } from "node:test";
import { createJoinCompletion } from "../../src/core/joinCompletion.ts";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import { suggest } from "../../src/core/suggest.ts";
import type { DatabaseSchema, ForeignKey, Table } from "../../src/core/types.ts";
import { canOpenDatabase, loadSchema, readSchemaFingerprint } from "../../src/schemaLoader.ts";
import { withoutAddressKey } from "../unit/fixtures.ts";
import { connect, createDatabase, createLogin, dropDatabase, dropLogin, runScript } from "./server.ts";
import type { Session } from "./server.ts";

const EXAMPLES = "podpowiadasie_db_examples";
const DETAILS = "podpowiadasie_db_details";
const BINARY = "podpowiadasie_db_binary";
const CHANGES = "podpowiadasie_db_changes";
const OFFLINE = "podpowiadasie_db_offline";
const LIMITED_LOGIN = "podpowiadasie_db_limited";
const SALES_LOGIN = "podpowiadasie_db_sales";
const LOST_LOGIN = "podpowiadasie_db_lost";
const OUTSIDER_LOGIN = "podpowiadasie_db_outsider";
const LOGIN_PASSWORD = `Aa1-${randomUUID()}`;

let admin: Session;

before(async () => {
    admin = await connect();
});

after(async () => {
    // Nothing to clean up if the server couldn't be reached.
    if (!admin) {
        return;
    }
    for (const database of [EXAMPLES, DETAILS, BINARY, CHANGES, OFFLINE]) {
        await dropDatabase(admin, database);
    }
    for (const login of [LIMITED_LOGIN, SALES_LOGIN, LOST_LOGIN, OUTSIDER_LOGIN]) {
        await dropLogin(admin, login);
    }
    await admin.close();
});

async function load(database: string, login?: string): Promise<DatabaseSchema> {
    const session = await connect(database, login, login && LOGIN_PASSWORD);
    try {
        return await loadSchema(session.run);
    } finally {
        await session.close();
    }
}

function findTable(schema: DatabaseSchema, name: string, schemaName = "dbo"): Table {
    const table = schema.tables.find((item) => item.name === name && item.schema === schemaName);
    assert.ok(table, `${schemaName}.${name} not loaded`);
    return table;
}

/** Example: `child(a, b) -> dbo.parent(a, b)`. */
function describeKey({ from, to }: ForeignKey): string {
    return `${from.schema}.${from.table}(${from.columns.join(", ")}) -> ${to.schema}.${to.table}(${to.columns.join(", ")})`;
}

function tableNames(schema: DatabaseSchema): string[] {
    return schema.tables.map((table) => `${table.schema}.${table.name}`).sort();
}

describe("tables of test/schema.sql", () => {
    let schema: DatabaseSchema;

    before(async () => {
        // Its own copy, because other tests use the database named in the script.
        const script = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");
        const session = await connect();
        await dropDatabase(session, EXAMPLES);
        await runScript(session, script.replaceAll("podpowiadasie_test", EXAMPLES));
        await session.close();
        schema = await load(EXAMPLES);
    });

    test("loads the same schema as the unit test fixtures", () => {
        const byName = (a: Table, b: Table): number => (`${a.schema}.${a.name}` < `${b.schema}.${b.name}` ? -1 : 1);
        assert.equal(schema.defaultSchema, "dbo");
        assert.deepEqual([...schema.tables].sort(byName), [...withoutAddressKey.tables].sort(byName));
        assert.deepEqual(
            schema.foreignKeys.map(describeKey).sort(),
            withoutAddressKey.foreignKeys.map(describeKey).sort(),
        );
    });

    test("gives join suggestions", () => {
        const index = createSchemaIndex(schema);
        const modules = [createJoinCompletion({ nameMatching: true })];
        const complete = (sql: string): string[] => suggest(sql, sql.length, () => index, modules);

        assert.deepEqual(complete("select * from [user] u join orders o on "), ["u.id = o.created_by", "u.id = o.updated_by"]);
        assert.deepEqual(complete("select * from [user] a join address b on "), ["a.id = b.userid"]);
        assert.deepEqual(complete("select * from order_line l join shipment s on "), [
            "l.order_id = s.order_id and l.line_no = s.line_no",
        ]);
        assert.deepEqual(complete("select * from [user] join [my sales].[invoice item] i on "), ["[user].id = i.[user id]"]);
    });
});

describe("columns, keys and names", () => {
    const longName = "]".repeat(128);
    const strangeNames = ["a.b", "it's", '"quoted"', "[x]", "a,b;c|d\te", "a/b\\c", "Zażółć gęślą", "名前", "👩‍💻🎉", "<&>", " x"];
    const quote = (name: string): string => `[${name.replaceAll("]", "]]")}]`;
    let schema: DatabaseSchema;

    before(async () => {
        await createDatabase(admin, DETAILS);
        const session = await connect(DETAILS);
        const strangeColumns = strangeNames.map((name) => `${quote(name)} int not null unique`).join(", ");
        const strangeTables = strangeNames.map(
            (name, i) => `create table ${quote(name)} (${quote(name)} int constraint ${quote(`fk ${name}`)}
                references [odd ' schema].[all.names](${quote(strangeNames[i] ?? "")}));`,
        );
        const wideColumn = (i: number): string => quote(`${i}`.padEnd(128, '"'));
        const wideColumns = Array.from({ length: 1024 }, (_, i) => `${wideColumn(i)} int not null`);
        await runScript(
            session,
            `
            create type dbo.Amount from decimal(10, 2);
            GO
            create schema hidden;
            GO
            create schema sales;
            GO
            create schema [odd ' schema];
            GO
            create type hidden.Code from nvarchar(20);
            GO
            create table types (c1 int, c2 dbo.Amount, c3 hidden.Code, c4 sysname, c5 nvarchar(max), c6 varchar(10),
                c7 hierarchyid, c8 geography, c9 geometry, c10 rowversion, c11 xml, c12 numeric(5), c13 datetime2,
                c14 uniqueidentifier, c15 sql_variant, c16 as c1 + 1, c17 float, c18 real);
            -- Key order differs from column order, and column ids have a gap.
            create table parent (x int, dropped int, b int not null, c int, a int not null, constraint pk_parent primary key (a, b));
            alter table parent drop column dropped;
            alter table parent add last int;
            create table child (id int primary key, pb int, pa int, off_id int, untrusted_id int,
                constraint fk_order foreign key (pa, pb) references parent(a, b));
            create table no_key (id int not null unique);
            create table heap_key (id int not null primary key nonclustered);
            -- Its first 40 column ids are gone.
            create table shrunk (${Array.from({ length: 45 }, (_, i) => `c${i + 1} int`).join(", ")});
            alter table shrunk drop column ${Array.from({ length: 40 }, (_, i) => `c${i + 1}`).join(", ")};
            create table included (id int not null, y int, constraint pk_included primary key (id));
            create index ix_included on included(y) include (id);
            alter table child with nocheck add constraint fk_untrusted foreign key (untrusted_id) references no_key(id);
            alter table child add constraint fk_off foreign key (off_id) references heap_key(id);
            alter table child nocheck constraint fk_off;
            create table hidden.secret (id int primary key);
            create table sales.item (id int primary key, secret_id int references hidden.secret(id),
                child_id int references dbo.child(id), code hidden.Code);
            create table sales.child (id int primary key);
            create table [${longName.replaceAll("]", "]]")}] (id int);
            create table [odd ' schema].[all.names] (${strangeColumns});
            ${strangeTables.join("\n")}
            create table wide (${wideColumns.join(", ")}, primary key (${wideColumn(1000)}, ${wideColumn(3)}));
            GO
            create view dbo.a_view as select id from no_key;
            `,
        );
        await session.close();
        schema = await load(DETAILS);
    });

    test("uses base types", () => {
        const types = findTable(schema, "types").columns.map((column) => `${column.name} ${column.type}`);
        assert.deepEqual(types, [
            "c1 int", "c2 decimal", "c3 nvarchar", "c4 nvarchar", "c5 nvarchar", "c6 varchar", "c7 hierarchyid",
            "c8 geography", "c9 geometry", "c10 timestamp", "c11 xml", "c12 numeric", "c13 datetime2",
            "c14 uniqueidentifier", "c15 sql_variant", "c16 int", "c17 float", "c18 real",
        ]);
    });

    test("keeps table order for columns and key order for primary keys", () => {
        const parent = findTable(schema, "parent");
        assert.deepEqual(parent.columns.map((column) => column.name), ["x", "b", "c", "a", "last"]);
        assert.deepEqual(parent.primaryKey, ["a", "b"]);
        assert.deepEqual(findTable(schema, "shrunk").columns.map((column) => column.name), ["c41", "c42", "c43", "c44", "c45"]);
        assert.deepEqual(findTable(schema, "no_key").primaryKey, []);
        assert.deepEqual(findTable(schema, "heap_key").primaryKey, ["id"]);
        assert.deepEqual(findTable(schema, "included").primaryKey, ["id"]);
    });

    test("loads foreign keys in key order, also disabled and untrusted ones", () => {
        const keys = schema.foreignKeys.filter((key) => key.from.table === "child" && key.from.schema === "dbo");
        assert.deepEqual(keys.map((key) => `${key.name}: ${describeKey(key)}`).sort(), [
            "fk_off: dbo.child(off_id) -> dbo.heap_key(id)",
            "fk_order: dbo.child(pa, pb) -> dbo.parent(a, b)",
            "fk_untrusted: dbo.child(untrusted_id) -> dbo.no_key(id)",
        ]);
    });

    test("leaves out views and system tables", async () => {
        assert.ok(!tableNames(schema).includes("dbo.a_view"));
        // master has system-shipped tables such as spt_monitor.
        const master = await loadSchema(admin.run);
        assert.ok(!tableNames(master).some((name) => name.startsWith("dbo.spt_")));
    });

    test("keeps strange names intact", () => {
        findTable(schema, longName);
        const all = findTable(schema, "all.names", "odd ' schema");
        assert.deepEqual(all.columns.map((column) => column.name), strangeNames);
        for (const name of strangeNames) {
            const key = schema.foreignKeys.find((item) => item.name === `fk ${name}`);
            assert.deepEqual(key, {
                name: `fk ${name}`,
                from: { schema: "dbo", table: name, columns: [name] },
                to: { schema: "odd ' schema", table: "all.names", columns: [name] },
            });
        }
    });

    test("loads the widest table whole", () => {
        const wide = findTable(schema, "wide");
        assert.deepEqual(wide.columns.map((column) => parseInt(column.name)), Array.from({ length: 1024 }, (_, i) => i));
        assert.ok(wide.columns.every((column) => column.name.length === 128));
        assert.deepEqual(wide.primaryKey.map((name) => parseInt(name)), [1000, 3]);
    });

    test("loads what a user with few permissions can see", async () => {
        await createLogin(admin, LIMITED_LOGIN, LOGIN_PASSWORD);
        const session = await connect(DETAILS);
        await session.run(`create user limited for login ${LIMITED_LOGIN};
            grant select on sales.item to limited; grant select on dbo.child(id) to limited`);
        const fingerprint = async (): Promise<string> => {
            const limited = await connect(DETAILS, LIMITED_LOGIN, LOGIN_PASSWORD);
            const text = await readSchemaFingerprint(limited.run);
            await limited.close();
            return text;
        };

        const limitedSchema = await load(DETAILS, LIMITED_LOGIN);
        assert.equal(limitedSchema.defaultSchema, "dbo");
        assert.deepEqual(tableNames(limitedSchema), ["dbo.child", "sales.item"]);
        // The alias type of `code` is invisible, its base type isn't.
        assert.deepEqual(findTable(limitedSchema, "item", "sales"), {
            schema: "sales",
            name: "item",
            columns: [
                { name: "id", type: "int" },
                { name: "secret_id", type: "int" },
                { name: "child_id", type: "int" },
                { name: "code", type: "nvarchar" },
            ],
            primaryKey: ["id"],
        });
        // The keys to hidden.secret, parent, no_key and heap_key are gone.
        assert.deepEqual(limitedSchema.foreignKeys.map(describeKey), ["sales.item(child_id) -> dbo.child(id)"]);

        // Swapping one old table for a similar one keeps the count and the latest date.
        await session.run("grant select on dbo.heap_key to limited");
        const old = await fingerprint();
        await session.run("revoke select on dbo.heap_key from limited; grant select on dbo.included to limited");
        const swapped = await fingerprint();
        assert.deepEqual(swapped.split("|").slice(0, 2), old.split("|").slice(0, 2));
        assert.notEqual(swapped, old);
        await session.close();
    });

    test("reads the user's default schema", async () => {
        await createLogin(admin, SALES_LOGIN, LOGIN_PASSWORD);
        await createLogin(admin, LOST_LOGIN, LOGIN_PASSWORD);
        const session = await connect(DETAILS);
        await session.run(`
            create user sales_user for login ${SALES_LOGIN} with default_schema = sales;
            create user lost_user for login ${LOST_LOGIN} with default_schema = no_such_schema;
            alter role db_datareader add member sales_user;
            alter role db_datareader add member lost_user`);
        await session.close();

        const salesSchema = await load(DETAILS, SALES_LOGIN);
        assert.equal(salesSchema.defaultSchema, "sales");
        // Both dbo.child and sales.child exist.
        assert.equal(createSchemaIndex(salesSchema).findTable(["child"])?.schema, "sales");
        // schema_name() is null here.
        assert.equal((await load(DETAILS, LOST_LOGIN)).defaultSchema, "dbo");
    });

    test("doesn't depend on compatibility level or collation", async () => {
        await admin.run(`alter database ${DETAILS} set compatibility_level = 100`);
        assert.deepEqual(await load(DETAILS), schema);

        await createDatabase(admin, BINARY, "collate Latin1_General_100_BIN2");
        const session = await connect(BINARY);
        await session.run(`create table Item (Id int primary key, id sysname);
            create table item (Id int references Item(Id))`);
        const binary = await loadSchema(session.run);
        assert.notEqual(await readSchemaFingerprint(session.run), "");
        await session.close();
        assert.deepEqual(tableNames(binary), ["dbo.Item", "dbo.item"]);
        assert.deepEqual(findTable(binary, "Item").columns, [{ name: "Id", type: "int" }, { name: "id", type: "nvarchar" }]);
        assert.deepEqual(binary.foreignKeys.map(describeKey), ["dbo.item(Id) -> dbo.Item(Id)"]);
    });
});

test("knows which databases the user can open", async () => {
    await createDatabase(admin, OFFLINE);
    assert.equal(await canOpenDatabase(admin.run, OFFLINE), true);
    assert.equal(await canOpenDatabase(admin.run, OFFLINE.toUpperCase()), true);
    assert.equal(await canOpenDatabase(admin.run, "it's missing"), false);

    await createLogin(admin, OUTSIDER_LOGIN, LOGIN_PASSWORD);
    const outsider = await connect("master", OUTSIDER_LOGIN, LOGIN_PASSWORD);
    assert.equal(await canOpenDatabase(outsider.run, "master"), true);
    assert.equal(await canOpenDatabase(outsider.run, OFFLINE), false);
    await outsider.close();

    await admin.run(`alter database ${OFFLINE} set offline with rollback immediate`);
    assert.equal(await canOpenDatabase(admin.run, OFFLINE), false);
});

describe("fingerprint", () => {
    // Run in this order on the same database, each must change the fingerprint.
    const changes: [name: string, sql: string][] = [
        ["add a table", "create table extra (id int not null, code int not null)"],
        ["rename a table", "exec sp_rename 'extra', 'extra2'"],
        ["move a table to another schema", "alter schema other transfer dbo.extra2"],
        ["add a column", "alter table a add note int"],
        ["rename a column", "exec sp_rename 'a.note', 'remark', 'COLUMN'"],
        ["change only the case of a column name", "exec sp_rename 'a.remark', 'Remark', 'COLUMN'"],
        ["rename the same column in two tables", "exec sp_rename 'a.x', 'y', 'COLUMN'; exec sp_rename 'b.x', 'y', 'COLUMN'"],
        ["change a column type", "alter table a alter column Remark bigint"],
        ["change only the length of a column", "alter table a alter column txt varchar(20)"],
        ["drop a column", "alter table a drop column Remark"],
        ["add a primary key", "alter table other.extra2 add constraint pk_extra primary key (id)"],
        ["rename a primary key", "exec sp_rename 'other.pk_extra', 'pk_extra2', 'OBJECT'"],
        [
            "replace a primary key",
            "alter table other.extra2 drop constraint pk_extra2; alter table other.extra2 add constraint pk_extra2 primary key (code)",
        ],
        ["drop a primary key", "alter table other.extra2 drop constraint pk_extra2"],
        ["add a foreign key", "alter table other.extra2 add constraint fk_extra foreign key (id) references a(id)"],
        ["rename a foreign key", "exec sp_rename 'other.fk_extra', 'fk_extra2', 'OBJECT'"],
        [
            "replace a foreign key",
            "alter table other.extra2 drop constraint fk_extra2; alter table other.extra2 add constraint fk_extra2 foreign key (code) references a(id)",
        ],
        ["drop a foreign key", "alter table other.extra2 drop constraint fk_extra2"],
        ["drop a table", "drop table other.extra2"],
        ["replace a table", "drop table b; create table b (id int primary key, x int)"],
    ];
    let session: Session;

    before(async () => {
        await createDatabase(admin, CHANGES);
        session = await connect(CHANGES);
        await session.run("create schema other");
        await session.run(`create table a (id int not null primary key, x int, txt varchar(10));
            create table b (id int not null primary key, x int)`);
    });

    after(() => session?.close());

    test("stays the same when nothing or only data changes", async () => {
        const old = await readSchemaFingerprint(session.run);
        assert.match(old, /^4\|/);
        assert.equal(await readSchemaFingerprint(session.run), old);
        await session.run("insert into a (id) values (1); update statistics a");
        assert.equal(await readSchemaFingerprint(session.run), old);
    });

    for (const [name, sql] of changes) {
        test(`changes on: ${name}`, async () => {
            const old = await readSchemaFingerprint(session.run);
            await session.run(sql);
            assert.notEqual(await readSchemaFingerprint(session.run), old);
        });
    }
});
