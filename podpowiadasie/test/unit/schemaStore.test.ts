import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { DatabaseSchema } from "../../src/core/types.ts";
import { BlockedError, errorText, SchemaStore } from "../../src/schemaStore.ts";
import type { Connection, ConnectionState, Status } from "../../src/schemaStore.ts";

const MINUTE = 60_000;
const A: Connection = { id: "a", database: "sales" };
const B: Connection = { id: "b", database: "sales" };

function nameOf(connection: Connection): string {
    return `${connection.id}/${connection.database}`;
}

/** A schema with one table `t`, whose only column says where the schema came from. */
function schemaNamed(name: string): DatabaseSchema {
    const table = { schema: "dbo", name: "t", columns: [{ name, type: "int" }], primaryKey: [] };
    return { defaultSchema: "dbo", tables: [table], foreignKeys: [] };
}

/** Lets everything that isn't on hold finish. */
function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

/** The store with a fake mssql, database and clock. */
class Harness {
    /** What mssql reports for the active editor. */
    connection: ConnectionState = A;
    now = 1000;
    interval = 5 * MINUTE;
    /** Current version of each database. It is the fingerprint, and part of the loaded schema. */
    readonly versions = new Map<string, number>();
    /** Every step in order, e.g. "connect a/sales". */
    readonly steps: string[] = [];
    readonly statuses: (Status | undefined)[] = [];
    readonly logged: string[] = [];
    readonly errors = new Map<string, Error>();
    /** Databases that don't exist or that the user can't open. */
    readonly closed = new Set<string>();
    private readonly holds = new Map<string, Promise<void>[]>();

    readonly store = new SchemaStore({
        readConnection: async () => {
            const connection = this.connection;
            await this.step("read");
            return connection;
        },
        query: async (connection, use) => {
            const name = nameOf(connection);
            await this.step(`connect ${name}`);
            try {
                await use(async () => [[name]]);
            } finally {
                this.steps.push(`disconnect ${name}`);
            }
        },
        readFingerprint: async (run) => {
            const name = (await run(""))[0]?.[0] ?? "";
            const version = this.version(name);
            await this.step(`check ${name}`);
            return version;
        },
        loadSchema: async (run) => {
            const name = (await run(""))[0]?.[0] ?? "";
            const version = this.version(name);
            await this.step(`load ${name}`);
            return schemaNamed(`${name} v${version}`);
        },
        canOpenDatabase: async (_run, name) => {
            await this.step(`can open ${name}`);
            return !this.closed.has(name);
        },
        checkInterval: () => this.interval,
        now: () => this.now,
        onStatus: (status) => this.statuses.push(status),
        log: { info: (text) => this.logged.push(text), error: (text) => this.logged.push(text) },
    });

    /** Makes the next run of a step wait until the returned function is called. */
    hold(step: string): () => void {
        let release = () => {};
        const promise = new Promise<void>((resolve) => {
            release = resolve;
        });
        this.holds.set(step, [...(this.holds.get(step) ?? []), promise]);
        return release;
    }

    /** How often a step ran. */
    count(step: string): number {
        return this.steps.filter((each) => each === step).length;
    }

    /** Which schema a file would get suggestions from, with the database of its USE statement if it has one. */
    schema(document: string, usedDatabase?: string): string | undefined {
        return this.store.schemaFor(document, usedDatabase)?.findTable(["t"])?.columns[0]?.name;
    }

    /** Moves the cursor to a place below a USE statement, or to one without any. */
    async moveBelowUse(document: string, database: string | undefined): Promise<void> {
        this.store.setUsedDatabase(document, database);
        await settle();
    }

    /** Switches to a file, or reports a change of its connection. */
    async follow(document: string | undefined, connection: ConnectionState = this.connection): Promise<void> {
        this.connection = connection;
        void this.store.follow(document);
        await settle();
    }

    async refresh(document: string | undefined): Promise<void> {
        void this.store.refresh(document);
        await settle();
    }

    async use(document: string): Promise<void> {
        this.store.use(document);
        await settle();
    }

    changeSchema(connection: Connection): void {
        this.versions.set(nameOf(connection), (this.versions.get(nameOf(connection)) ?? 1) + 1);
    }

    private version(name: string): string {
        return String(this.versions.get(name) ?? 1);
    }

    private async step(name: string): Promise<void> {
        this.steps.push(name);
        await this.holds.get(name)?.shift();
        const error = this.errors.get(name);
        if (error) {
            throw error;
        }
    }
}

describe("loading on connect", () => {
    test("reads the fingerprint, then the schema, on one connection", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        assert.deepEqual(h.steps, ["read", "connect a/sales", "check a/sales", "load a/sales", "disconnect a/sales"]);
        assert.deepEqual(h.statuses, ["loading", "ready"]);
        assert.equal(h.schema("1.sql"), "a/sales v1");
    });

    test("has no schema for other files", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        assert.equal(h.schema("2.sql"), undefined);
    });

    test("uses the schema in memory for another file on the same database", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.follow("2.sql");
        assert.equal(h.count("connect a/sales"), 1);
        assert.equal(h.schema("2.sql"), "a/sales v1");
        assert.equal(h.schema("1.sql"), undefined);
        assert.deepEqual(h.statuses, ["loading", "ready", undefined, "ready"]);
    });

    test("keeps databases on the same connection apart", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.follow("1.sql", { id: "a", database: "hr" });
        assert.equal(h.schema("1.sql"), "a/hr v1");
        await h.follow("1.sql", A);
        assert.equal(h.schema("1.sql"), "a/sales v1");
        assert.equal(h.count("load a/sales"), 1);
    });

    test("shares one load between files", async () => {
        const h = new Harness();
        const release = h.hold("load a/sales");
        await h.follow("1.sql");
        await h.follow("2.sql");
        await h.follow("2.sql");
        assert.equal(h.store.status, "loading");
        assert.equal(h.schema("2.sql"), undefined);
        release();
        await settle();
        assert.equal(h.store.status, "ready");
        assert.equal(h.schema("2.sql"), "a/sales v1");
        assert.equal(h.count("connect a/sales"), 1);
    });

    for (const state of ["mssqlTooOld", "noAccess", "notConnected", "notSaved", "error"] as const) {
        test(`shows "${state}" without asking the database`, async () => {
            const h = new Harness();
            await h.follow("1.sql", state);
            assert.deepEqual(h.statuses, [state]);
            assert.deepEqual(h.steps, ["read"]);
            assert.equal(h.schema("1.sql"), undefined);
        });
    }

    test("shows nothing when no SQL file is active", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.follow(undefined);
        assert.equal(h.store.status, undefined);
        assert.equal(h.schema("1.sql"), undefined);
        assert.equal(h.count("read"), 1);
    });
});

describe("switching while something is still running", () => {
    test("ignores the connection of the previous file", async () => {
        const h = new Harness();
        const releaseFirst = h.hold("read");
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        releaseFirst();
        await settle();
        assert.equal(h.schema("2.sql"), "b/sales v1");
        assert.equal(h.schema("1.sql"), undefined);
        assert.equal(h.count("connect a/sales"), 0);
    });

    test("ignores the previous connection of the same file, even if it is reported last", async () => {
        const h = new Harness();
        const releaseFirst = h.hold("read");
        const releaseSecond = h.hold("read");
        await h.follow("1.sql", "notConnected");
        await h.follow("1.sql", B);
        releaseSecond();
        await settle();
        releaseFirst();
        await settle();
        assert.equal(h.store.status, "ready");
        assert.equal(h.schema("1.sql"), "b/sales v1");
    });

    test("ignores an answer that arrives after the last SQL file was closed", async () => {
        const h = new Harness();
        const release = h.hold("read");
        await h.follow("1.sql");
        await h.follow(undefined);
        release();
        await settle();
        assert.deepEqual(h.statuses, []);
        assert.equal(h.count("connect a/sales"), 0);
    });

    test("suggests nothing until the new connection of the file is known", async () => {
        const h = new Harness();
        await h.follow("1.sql", A);
        const release = h.hold("read");
        await h.follow("1.sql", B);
        assert.equal(h.schema("1.sql"), undefined);
        release();
        await settle();
        assert.equal(h.schema("1.sql"), "b/sales v1");
    });

    test("never shows the state of the previous file for the new one", async () => {
        const h = new Harness();
        await h.follow("1.sql", A);
        const release = h.hold("read");
        await h.follow("2.sql", "notConnected");
        assert.equal(h.store.status, undefined);
        release();
        await settle();
        assert.deepEqual(h.statuses, ["loading", "ready", undefined, "notConnected"]);
    });

    test("a load that ends after a switch is kept, but not shown for the new database", async () => {
        const h = new Harness();
        const releaseA = h.hold("load a/sales");
        const releaseB = h.hold("load b/sales");
        await h.follow("1.sql", A);
        await h.follow("1.sql", B);
        releaseA();
        await settle();
        assert.equal(h.store.status, "loading");
        assert.equal(h.schema("1.sql"), undefined);
        releaseB();
        await settle();
        assert.equal(h.schema("1.sql"), "b/sales v1");
        await h.follow("1.sql", A);
        assert.equal(h.schema("1.sql"), "a/sales v1");
        assert.equal(h.count("load a/sales"), 1);
    });

    test("a load that fails after a switch doesn't show an error for the new database", async () => {
        const h = new Harness();
        const release = h.hold("load a/sales");
        h.errors.set("load a/sales", new Error("timeout"));
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        release();
        await settle();
        assert.equal(h.store.status, "ready");
        assert.ok(!h.statuses.includes("error"));
    });

    test("switching back and forth quickly ends with the right schema", async () => {
        const h = new Harness();
        const releases = [h.hold("read"), h.hold("read"), h.hold("read"), h.hold("read")];
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        for (const release of releases.reverse()) {
            release();
            await settle();
        }
        assert.equal(h.schema("2.sql"), "b/sales v1");
        assert.equal(h.count("connect a/sales"), 0);
        assert.equal(h.count("connect b/sales"), 1);
    });
});

describe("light checks", () => {
    test("run at most once per interval, and load only after a change", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 5 * MINUTE - 1;
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 1);

        h.now += 1;
        await h.use("1.sql");
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 2);
        assert.equal(h.count("load a/sales"), 1);

        h.changeSchema(A);
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("load a/sales"), 2);
        assert.equal(h.schema("1.sql"), "a/sales v2");
        assert.equal(h.count("disconnect a/sales"), 3);
    });

    test("never run by themselves", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 60 * MINUTE;
        await settle();
        assert.equal(h.count("check a/sales"), 1);
    });

    test("also run when switching to a file", async () => {
        const h = new Harness();
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        h.now += 5 * MINUTE;
        await h.follow("1.sql", A);
        assert.equal(h.count("check a/sales"), 2);
        assert.equal(h.count("check b/sales"), 1);
    });

    test("are off with interval 0, and follow a changed interval immediately", async () => {
        const h = new Harness();
        h.interval = 0;
        await h.follow("1.sql");
        h.now += 1000 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 1);
        h.interval = MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 2);
    });

    test("ignore use of a file that isn't active", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 5 * MINUTE;
        await h.use("2.sql");
        assert.equal(h.count("check a/sales"), 1);
    });

    test("keep the old schema in use, without showing that anything is happening", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.changeSchema(A);
        h.now += 5 * MINUTE;
        const release = h.hold("load a/sales");
        await h.use("1.sql");
        assert.equal(h.store.status, "ready");
        assert.equal(h.schema("1.sql"), "a/sales v1");
        await h.use("1.sql");
        release();
        await settle();
        assert.equal(h.schema("1.sql"), "a/sales v2");
        assert.equal(h.count("check a/sales"), 2);
        assert.deepEqual(h.statuses, ["loading", "ready"]);
    });

    test("notice a change that was made during the load", async () => {
        const h = new Harness();
        const release = h.hold("check a/sales");
        await h.follow("1.sql");
        h.changeSchema(A);
        release();
        await settle();
        assert.equal(h.schema("1.sql"), "a/sales v2");
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("load a/sales"), 2);
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("load a/sales"), 2);
    });
});

describe("failures", () => {
    test("a failed first load is shown, and tried again only after the interval", async () => {
        const h = new Harness();
        h.errors.set("connect a/sales", new Error("offline"));
        await h.follow("1.sql");
        assert.deepEqual(h.statuses, ["loading", "error"]);
        assert.equal(h.schema("1.sql"), undefined);

        await h.use("1.sql");
        await h.use("1.sql");
        await h.follow("2.sql");
        assert.equal(h.store.status, "error");
        assert.equal(h.count("connect a/sales"), 1);

        h.errors.clear();
        h.now += 5 * MINUTE;
        await h.use("2.sql");
        assert.deepEqual(h.statuses, ["loading", "error", undefined, "error", "loading", "ready"]);
        assert.equal(h.schema("2.sql"), "a/sales v1");
    });

    test("a failed first load isn't tried again by itself when checks are off", async () => {
        const h = new Harness();
        h.interval = 0;
        h.errors.set("load a/sales", new Error("offline"));
        await h.follow("1.sql");
        h.now += 1000 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("load a/sales"), 1);
        assert.equal(h.count("disconnect a/sales"), 1);
    });

    test("connecting the file again retries a failed load", async () => {
        const h = new Harness();
        h.errors.set("connect a/sales", new Error("offline"));
        await h.follow("1.sql");
        h.errors.clear();
        await h.follow("1.sql", "notConnected");
        await h.follow("1.sql", A);
        assert.equal(h.store.status, "ready");
    });

    test("a failed check keeps the old schema and waits for the next interval", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.changeSchema(A);
        h.errors.set("check a/sales", new Error("offline"));
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.store.status, "error");
        assert.equal(h.schema("1.sql"), "a/sales v1");

        h.errors.clear();
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 2);
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.store.status, "ready");
        assert.equal(h.schema("1.sql"), "a/sales v2");
    });

    test("a failed reload after a change is tried again by the next check", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.changeSchema(A);
        h.errors.set("load a/sales", new Error("offline"));
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.schema("1.sql"), "a/sales v1");
        h.errors.clear();
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.schema("1.sql"), "a/sales v2");
    });

    test("a connection that isn't saved has its own status, and works after saving and connecting", async () => {
        const h = new Harness();
        h.errors.set("connect a/sales", new BlockedError("notSaved"));
        await h.follow("1.sql");
        assert.deepEqual(h.statuses, ["loading", "notSaved"]);
        h.errors.clear();
        await h.follow("1.sql", "notConnected");
        await h.follow("1.sql", A);
        assert.equal(h.store.status, "ready");
    });

    test("an error thrown before the first await is handled too", async () => {
        let now = 0;
        let queries = 0;
        const store = new SchemaStore({
            readConnection: async () => A,
            query: () => {
                queries++;
                throw new Error("offline");
            },
            loadSchema: async () => schemaNamed("x"),
            readFingerprint: async () => "",
            canOpenDatabase: async () => true,
            checkInterval: () => MINUTE,
            now: () => now,
            onStatus: () => {},
            log: { info: () => {}, error: () => {} },
        });
        await store.follow("1.sql");
        await settle();
        assert.equal(store.status, "error");
        now += MINUTE;
        store.use("1.sql");
        await settle();
        assert.equal(store.status, "error");
        assert.equal(queries, 2);
    });
});

describe("manual refresh", () => {
    test("loads even if the fingerprint is unchanged, and keeps the old schema meanwhile", async () => {
        const h = new Harness();
        h.interval = 0;
        await h.follow("1.sql");
        const release = h.hold("load a/sales");
        await h.refresh("1.sql");
        assert.equal(h.store.status, "loading");
        assert.equal(h.schema("1.sql"), "a/sales v1");
        release();
        await settle();
        assert.equal(h.store.status, "ready");
        assert.equal(h.count("load a/sales"), 2);
    });

    test("shares a load that is already running", async () => {
        const h = new Harness();
        const release = h.hold("load a/sales");
        await h.follow("1.sql");
        await h.refresh("1.sql");
        await h.refresh("1.sql");
        release();
        await settle();
        assert.equal(h.count("load a/sales"), 1);
        assert.equal(h.store.status, "ready");
    });

    test("turns a running check into a load", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 5 * MINUTE;
        const release = h.hold("check a/sales");
        await h.use("1.sql");
        assert.equal(h.store.status, "ready");
        await h.refresh("1.sql");
        assert.equal(h.store.status, "loading");
        release();
        await settle();
        assert.equal(h.count("connect a/sales"), 2);
        assert.equal(h.count("load a/sales"), 2);
        assert.equal(h.store.status, "ready");
    });

    test("isn't turned into a check by use of the file", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 5 * MINUTE;
        const release = h.hold("check a/sales");
        await h.refresh("1.sql");
        await h.use("1.sql");
        assert.equal(h.store.status, "loading");
        release();
        await settle();
        assert.equal(h.count("load a/sales"), 2);
    });

    test("postpones the next check", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.now += 4 * MINUTE;
        await h.refresh("1.sql");
        h.now += 4 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.count("check a/sales"), 2);
    });

    test("retries after a failure", async () => {
        const h = new Harness();
        h.errors.set("load a/sales", new Error("offline"));
        await h.follow("1.sql");
        h.errors.clear();
        await h.refresh("1.sql");
        assert.deepEqual(h.statuses, ["loading", "error", "loading", "ready"]);
    });

    test("keeps the old schema if it fails", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.errors.set("load a/sales", new Error("offline"));
        await h.refresh("1.sql");
        assert.equal(h.store.status, "error");
        assert.equal(h.schema("1.sql"), "a/sales v1");
    });

    test("doesn't load the database of a file the user switched to meanwhile", async () => {
        const h = new Harness();
        await h.follow("2.sql", B);
        await h.follow("1.sql", A);
        const release = h.hold("read");
        await h.refresh("1.sql");
        await h.follow("2.sql", B);
        release();
        await settle();
        assert.equal(h.count("load a/sales"), 1);
        assert.equal(h.count("load b/sales"), 1);
    });

    test("only reads the connection again if there is no usable one", async () => {
        const h = new Harness();
        await h.follow("1.sql", "notConnected");
        await h.refresh("1.sql");
        await h.refresh(undefined);
        assert.deepEqual(h.steps, ["read", "read"]);
    });
});

describe("revoked access", () => {
    test("drops the schemas of all databases", async () => {
        const h = new Harness();
        await h.follow("1.sql", A);
        await h.follow("2.sql", B);
        await h.follow("2.sql", "noAccess");
        assert.equal(h.store.status, "noAccess");
        assert.equal(h.schema("2.sql"), undefined);

        await h.follow("2.sql", B);
        await h.follow("1.sql", A);
        assert.equal(h.count("load a/sales"), 2);
        assert.equal(h.count("load b/sales"), 2);
    });

    test("a running load can't bring the schema back", async () => {
        const h = new Harness();
        const release = h.hold("load a/sales");
        await h.follow("1.sql", A);
        await h.follow("1.sql", "noAccess");
        release();
        await settle();
        assert.equal(h.store.status, "noAccess");
        assert.equal(h.schema("1.sql"), undefined);
        await h.follow("1.sql", A);
        assert.equal(h.count("load a/sales"), 2);
    });

    test("is noticed by a check", async () => {
        const h = new Harness();
        await h.follow("1.sql", A);
        h.errors.set("connect a/sales", new BlockedError("noAccess"));
        h.now += 5 * MINUTE;
        await h.use("1.sql");
        assert.equal(h.store.status, "noAccess");
        assert.equal(h.schema("1.sql"), undefined);
        assert.deepEqual(h.logged.filter((text) => text.includes("failed")), []);
    });

    test("an old load that fails doesn't affect access that was approved again", async () => {
        const h = new Harness();
        const release = h.hold("load a/sales");
        await h.follow("1.sql", A);
        await h.follow("1.sql", "noAccess");
        await h.follow("1.sql", A);
        assert.equal(h.store.status, "ready");
        h.errors.set("load a/sales", new BlockedError("noAccess"));
        release();
        await settle();
        assert.equal(h.store.status, "ready");
        assert.equal(h.schema("1.sql"), "a/sales v1");
    });
});

describe("USE above the cursor", () => {
    const loadHr = ["connect a/sales", "can open hr", "disconnect a/sales", "connect a/hr", "check a/hr", "load a/hr", "disconnect a/hr"];

    test("loads the named database, even if the USE hasn't run", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        assert.deepEqual(h.store.details, { database: "sales", tables: 1 });
        h.steps.length = 0;
        await h.moveBelowUse("1.sql", "hr");
        assert.deepEqual(h.steps, loadHr);
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
        assert.deepEqual(h.store.details, { database: "hr", tables: 1 });
        assert.deepEqual(h.statuses, ["loading", "ready", "loading", "ready"]);
    });

    test("asking for a suggestion is enough to load it", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        assert.equal(h.schema("1.sql", "hr"), undefined);
        await settle();
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
    });

    test("works if the USE was read before the connection", async () => {
        const h = new Harness();
        await h.moveBelowUse("1.sql", "hr");
        assert.deepEqual(h.steps, []);
        await h.follow("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
    });

    test("goes back to the file's own database above the USE, without loading again", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        h.steps.length = 0;
        await h.moveBelowUse("1.sql", undefined);
        assert.equal(h.store.details?.database, "sales");
        assert.equal(h.schema("1.sql"), "a/sales v1");
        await h.moveBelowUse("1.sql", "hr");
        assert.equal(h.store.details?.database, "hr");
        assert.deepEqual(h.steps, []);
    });

    test("loads nothing for the file's own database, whatever the case", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.steps.length = 0;
        await h.moveBelowUse("1.sql", "SALES");
        assert.deepEqual(h.steps, []);
        assert.equal(h.schema("1.sql", "SALES"), "a/sales v1");
    });

    test("loads nothing more when the user runs the USE", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "HR");
        h.steps.length = 0;
        await h.follow("1.sql", { id: "a", database: "hr" });
        assert.deepEqual(h.steps, ["read"]);
        assert.equal(h.schema("1.sql", "HR"), "a/HR v1");
    });

    test("doesn't affect other files", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        await h.follow("2.sql");
        assert.equal(h.store.details?.database, "sales");
        assert.equal(h.schema("2.sql"), "a/sales v1");
    });

    test("shows nothing from the wrong database while loading", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        const release = h.hold("load a/hr");
        await h.moveBelowUse("1.sql", "hr");
        assert.equal(h.store.status, "loading");
        assert.equal(h.store.details, undefined);
        assert.equal(h.schema("1.sql", "hr"), undefined);
        release();
        await settle();
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
    });

    test("keeps the file's own database if the named one can't be opened", async () => {
        const h = new Harness();
        h.closed.add("typo");
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "typo");
        assert.equal(h.store.status, "ready");
        assert.deepEqual(h.store.details, { database: "sales", tables: 1 });
        assert.equal(h.schema("1.sql", "typo"), "a/sales v1");
        // Connecting would show an error popup.
        assert.equal(h.count("connect a/typo"), 0);
        await h.use("1.sql");
        assert.equal(h.count("can open typo"), 1);
    });

    test("tries again later if the named one couldn't be opened", async () => {
        const h = new Harness();
        h.closed.add("hr");
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        h.closed.clear();
        h.now += h.interval;
        await h.use("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
    });

    test("notices that the named database is gone", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        h.closed.add("hr");
        h.now += h.interval;
        await h.use("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/sales v1");
        assert.equal(h.count("connect a/hr"), 1);
    });

    test("refresh reloads the named database only", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        h.changeSchema({ id: "a", database: "hr" });
        await h.refresh("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/hr v2");
        assert.equal(h.count("load a/sales"), 1);
    });

    test("refresh reloads what is shown and retries a database that couldn't be opened", async () => {
        const h = new Harness();
        h.closed.add("hr");
        await h.follow("1.sql");
        await h.moveBelowUse("1.sql", "hr");
        h.changeSchema(A);
        await h.refresh("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/sales v2");
        assert.equal(h.count("can open hr"), 2);
        h.closed.clear();
        await h.refresh("1.sql");
        assert.equal(h.schema("1.sql", "hr"), "a/hr v1");
    });

    test("an error is shown, and the log has no names", async () => {
        const h = new Harness();
        h.errors.set("load 1234-abcd/hr", new Error("Invalid object name 'dbo.secret'."));
        await h.follow("1.sql", { id: "1234-abcd", database: "sales" });
        await h.moveBelowUse("1.sql", "hr");
        assert.equal(h.store.status, "error");
        assert.equal(h.logged.at(-1), "Reading the schema failed: Invalid object name ….");
        await h.moveBelowUse("1.sql", undefined);
        assert.equal(h.store.status, "ready");
    });

    test("asks for access again if it was revoked", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        h.errors.set("connect a/sales", new BlockedError("noAccess"));
        await h.moveBelowUse("1.sql", "hr");
        assert.equal(h.store.status, "noAccess");
        assert.equal(h.schema("1.sql", "hr"), undefined);
    });
});

test("does nothing after it is disposed", async () => {
    const h = new Harness();
    const release = h.hold("load a/sales");
    await h.follow("1.sql");
    h.store.dispose();
    release();
    await settle();
    assert.deepEqual(h.statuses, ["loading"]);
    assert.equal(h.schema("1.sql"), undefined);
});

describe("log", () => {
    test("has counts and durations, but no names", async () => {
        const h = new Harness();
        await h.follow("1.sql");
        assert.deepEqual(h.logged, ["Schema loaded in 0 ms: 1 tables, 0 foreign keys"]);
    });

    test("has the error message without names", async () => {
        const h = new Harness();
        h.errors.set("load 1234-abcd/sales", new Error("Invalid object name 'dbo.secret'."));
        await h.follow("1.sql", { id: "1234-abcd", database: "sales" });
        assert.deepEqual(h.logged, ["Reading the schema failed: Invalid object name …."]);
    });

    test("error messages lose quoted names and the connection ID", () => {
        const connection = { id: "1234-abcd", database: "sales" };
        assert.equal(errorText(new Error("No connection 1234-abcd"), connection), "No connection …");
        assert.equal(errorText(new Error(`Can't open "sales" for 'sa'.`), connection), "Can't open … for ….");
        assert.equal(errorText(new Error(`Table 'my "odd" name' is gone`)), "Table … is gone");
        assert.equal(errorText(new Error("Syntax error near 'secret\nname")), "Syntax error near …");
        assert.equal(errorText("plain text"), "plain text");
    });
});
