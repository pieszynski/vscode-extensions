import { Connection, Request } from "tedious";
import type { RunQuery } from "../../src/schemaLoader.ts";

const host = process.env.PODPOWIADASIE_DB_HOST ?? "127.0.0.1";
const port = Number(process.env.PODPOWIADASIE_DB_PORT ?? 1433);
const adminUser = process.env.PODPOWIADASIE_DB_USER ?? "sa";
const adminPassword = process.env.PODPOWIADASIE_DB_PASSWORD ?? "Podpowiada-Test1";

/** mssql cuts off longer cells. */
const MAX_CELL_LENGTH = 65_535;

export interface Session {
    /** Same rules as in production: one batch, one result set, and every value is text or null. */
    readonly run: RunQuery;
    close(): Promise<void>;
}

export async function connect(database = "master", userName = adminUser, password = adminPassword): Promise<Session> {
    const connection = new Connection({
        server: host,
        authentication: { type: "default", options: { userName, password } },
        options: { port, database, trustServerCertificate: true, connectTimeout: 10_000, requestTimeout: 60_000 },
    });
    // Without a listener, a connection closed by dropping its database would crash the test run.
    connection.on("error", () => {});
    await new Promise<void>((resolve, reject) => {
        connection.connect((error) => (error ? reject(explain(error)) : resolve()));
    });
    return {
        run: (sql) => runBatch(connection, sql),
        close: () =>
            new Promise((resolve) => {
                connection.once("end", () => resolve());
                connection.close();
            }),
    };
}

function explain(error: Error): Error {
    if ("code" in error && error.code === "ELOGIN") {
        return error;
    }
    return new Error(
        `Can't reach SQL Server at ${host}:${port}. Start it with "docker compose up -d" in the test folder and wait ` +
            `until it accepts connections, or set PODPOWIADASIE_DB_HOST and PODPOWIADASIE_DB_PORT. Cause: ${error.message}`,
    );
}

function runBatch(connection: Connection, sql: string): Promise<(string | null)[][]> {
    return new Promise((resolve, reject) => {
        const rows: (string | null)[][] = [];
        let resultSets = 0;
        let badValue: unknown;
        const request = new Request(sql, (error) => {
            if (error) {
                // Several errors arrive as one AggregateError with an empty message.
                reject(error instanceof AggregateError ? new Error(error.errors.join("\n")) : error);
            } else if (resultSets > 1) {
                reject(new Error("mssql returns only the first result set, but the query has more."));
            } else if (badValue !== undefined) {
                reject(new Error(`Convert this value to text in the query, mssql may format it differently: ${badValue}`));
            } else {
                resolve(rows);
            }
        });
        request.on("columnMetadata", () => resultSets++);
        request.on("row", (cells: { value: unknown }[]) => {
            rows.push(
                cells.map(({ value }) => {
                    if (value === null) {
                        return null;
                    }
                    if (typeof value !== "string" && !Number.isInteger(value)) {
                        badValue = value;
                    }
                    return String(value).slice(0, MAX_CELL_LENGTH);
                }),
            );
        });
        connection.execSqlBatch(request);
    });
}

/** Runs a script with `GO` lines. */
export async function runScript(session: Session, script: string): Promise<void> {
    for (const batch of script.split(/^\s*GO\s*$/m)) {
        await session.run(batch);
    }
}

function checkName(name: string): void {
    // The server may hold other databases, so tests can only touch their own.
    if (!/^podpowiadasie_db_\w+$/.test(name)) {
        throw new Error(`Test databases and logins must start with podpowiadasie_db_: ${name}`);
    }
}

export async function dropDatabase(admin: Session, name: string): Promise<void> {
    checkName(name);
    await admin.run(`
        if db_id('${name}') is not null
        begin
            -- Dropping an offline database would leave its files on the server.
            alter database ${name} set online;
            alter database ${name} set single_user with rollback immediate;
            drop database ${name};
        end`);
}

/** Creates an empty database, replacing one left over from an interrupted run. */
export async function createDatabase(admin: Session, name: string, options = ""): Promise<void> {
    await dropDatabase(admin, name);
    await admin.run(`create database ${name} ${options}`);
}

export async function dropLogin(admin: Session, name: string): Promise<void> {
    checkName(name);
    await admin.run(`if suser_id('${name}') is not null drop login ${name}`);
}

export async function createLogin(admin: Session, name: string, password: string): Promise<void> {
    await dropLogin(admin, name);
    await admin.run(`create login ${name} with password = '${password}'`);
}
