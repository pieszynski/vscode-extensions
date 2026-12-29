// Measures loading a large database. Not part of the normal test run: node test/db/measure.ts
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import { loadSchema, readSchemaFingerprint } from "../../src/schemaLoader.ts";
import type { RunQuery } from "../../src/schemaLoader.ts";
import { connect, createDatabase, createLogin, dropDatabase, dropLogin } from "./server.ts";

const TABLES = 5000;
const TABLES_PER_BATCH = 250;
const COLUMNS = 20;
const NAME = "podpowiadasie_db_large";
const PASSWORD = "Measure-Only-1";
const WORDS = ["Customer", "Invoice", "Order", "Product", "Payment", "Shipment", "Employee", "Account"];
const TYPES = ["int", "nvarchar(100)", "datetime2", "decimal(18, 2)", "bit", "varchar(30)", "bigint", "uniqueidentifier"];

const word = (i: number): string => WORDS[i % WORDS.length] ?? "";
const tableName = (i: number): string => `${word(i)}Table${i}`;

/** Each table has a foreign key to the one before it. */
function createTableSql(i: number): string {
    const columns = [`${word(i)}Id int not null constraint PK_${tableName(i)} primary key`, "ParentId int"];
    for (let k = 2; k < COLUMNS; k++) {
        columns.push(`${word(i + k)}Field${k} ${TYPES[k % TYPES.length]}`);
    }
    if (i > 0) {
        const parent = `${tableName(i - 1)}(${word(i - 1)}Id)`;
        columns.push(`constraint FK_${tableName(i)}_Parent foreign key (ParentId) references ${parent}`);
    }
    return `create table ${tableName(i)} (${columns.join(", ")});`;
}

/** Counts what mssql would send as JSON. */
function measured(run: RunQuery, totals: { rows: number; cells: number; bytes: number }): RunQuery {
    return async (sql) => {
        const rows = await run(sql);
        const cells = rows.map((row) =>
            row.map((value) => ({ displayValue: value ?? "NULL", isNull: value === null, rowId: 0 })),
        );
        totals.rows += rows.length;
        totals.cells += cells.flat().length;
        totals.bytes += Buffer.byteLength(JSON.stringify(cells));
        return rows;
    };
}

async function time(action: () => Promise<unknown>): Promise<string> {
    const times: number[] = [];
    for (let i = 0; i < 5; i++) {
        const start = performance.now();
        await action();
        times.push(Math.round(performance.now() - start));
    }
    return `${times.join(", ")} ms`;
}

async function measure(title: string, userName?: string): Promise<void> {
    const { run, close } = await connect(NAME, userName, userName && PASSWORD);
    console.log(title);
    console.log(`  fingerprint: ${await time(() => readSchemaFingerprint(run))}`);
    console.log(`  load:        ${await time(() => loadSchema(run))}`);

    const totals = { rows: 0, cells: 0, bytes: 0 };
    const schema = await loadSchema(measured(run, totals));
    console.log(`  result:      ${totals.rows} rows, ${totals.cells} cells, ${(totals.bytes / 1e6).toFixed(1)} MB as JSON`);
    console.log(`  schema:      ${schema.tables.length} tables, ${schema.foreignKeys.length} foreign keys`);
    console.log(`  index:       ${await time(async () => createSchemaIndex(schema))}`);
    await close();
}

const admin = await connect();
try {
    await createDatabase(admin, NAME);
    const session = await connect(NAME);
    for (let first = 0; first < TABLES; first += TABLES_PER_BATCH) {
        await session.run(Array.from({ length: TABLES_PER_BATCH }, (_, i) => createTableSql(first + i)).join("\n"));
    }
    await createLogin(admin, NAME, PASSWORD);
    await session.run(`create user reader for login ${NAME}; grant select on schema::dbo to reader`);
    await session.close();

    await measure("Administrator");
    await measure("User with read access only", NAME);
} finally {
    await dropDatabase(admin, NAME);
    await dropLogin(admin, NAME);
    await admin.close();
}
