import { createSchemaIndex } from "./core/schemaIndex.ts";
import type { DatabaseSchema, SchemaIndex } from "./core/types.ts";
import type { RunQuery } from "./schemaLoader.ts";

// Decides which schema belongs to the active file and when to load it. Must not import vscode, so
// that the unit tests can run it with fakes.

export interface Connection {
    readonly id: string;
    readonly database: string | undefined;
}

/** Why the active file has no usable connection. */
export type NoConnection = "mssqlTooOld" | "noAccess" | "notConnected" | "notSaved" | "error";

export type ConnectionState = Connection | NoConnection;

export type Status = NoConnection | "loading" | "ready";

/** What the suggestions are based on, for the status bar. */
export interface SchemaDetails {
    readonly database: string | undefined;
    readonly tables: number;
}

/** Thrown by a query that can't run until the user does something about it. */
export class BlockedError extends Error {
    readonly reason: "noAccess" | "notSaved";

    constructor(reason: "noAccess" | "notSaved") {
        super(reason);
        this.reason = reason;
    }
}

export interface StoreDependencies {
    /** The connection of the active editor. Must not throw. */
    readConnection(): Promise<ConnectionState>;
    /** Opens a separate connection, passes it to `use`, and closes it whatever happens. */
    query(connection: Connection, use: (run: RunQuery) => Promise<void>): Promise<void>;
    loadSchema(run: RunQuery): Promise<DatabaseSchema>;
    readFingerprint(run: RunQuery): Promise<string>;
    canOpenDatabase(run: RunQuery, name: string): Promise<boolean>;
    /** Milliseconds between light checks, 0 for none. */
    checkInterval(): number;
    /** Current time in milliseconds. */
    now(): number;
    /** Called when the status or details of the active file change. Undefined means there is nothing to show. */
    onStatus(status: Status | undefined): void;
    readonly log: { info(message: string): void; error(message: string): void };
}

/** One database, and what we know about its schema. */
interface Entry {
    readonly connection: Connection;
    /** The connection of the file whose USE statement named this database, if that is why we have it. */
    readonly usedFrom?: Connection;
    index?: SchemaIndex;
    tables: number;
    fingerprint?: string;
    /** Set while a load or a light check runs, so there is never more than one. */
    running: boolean;
    /** Load even if the fingerprint is unchanged: the first time, or because the user asked. */
    mustLoad: boolean;
    /** Why the last attempt failed. The index, if any, is still the older schema. */
    failure?: "notSaved" | "error" | "cannotOpen";
    /** When the last attempt ended, whether it worked or not. */
    checkedAt: number;
}

/** The active file, with either its database or the reason it has none. */
type Current =
    | { readonly document: string; readonly entry: Entry }
    | { readonly document: string; readonly entry?: undefined; readonly status: NoConnection };

export class SchemaStore {
    private readonly deps: StoreDependencies;
    private readonly entries = new Map<string, Entry>();
    private current: Current | undefined;
    /** Goes up with every change, so that an answer to an older question can be recognised. */
    private turn = 0;
    /** True while we don't know the connection of the active file. */
    private pending = false;
    /** Database of the USE statement above the cursor, and the file it is in. */
    private used: { readonly document: string; readonly database: string } | undefined;
    private lastStatus: Status | undefined;
    private lastDetails: SchemaDetails | undefined;

    constructor(deps: StoreDependencies) {
        this.deps = deps;
    }

    get status(): Status | undefined {
        const current = this.current;
        if (!current) {
            return undefined;
        }
        if (!current.entry) {
            return current.status;
        }
        const entry = this.shownEntry(current.document, current.entry);
        if (entry.running && entry.mustLoad) {
            return "loading";
        }
        return entry.failure === undefined || entry.failure === "cannotOpen" ? "ready" : entry.failure;
    }

    /** Undefined unless the status is "ready". */
    get details(): SchemaDetails | undefined {
        const current = this.current;
        if (!current?.entry || this.status !== "ready") {
            return undefined;
        }
        const entry = this.shownEntry(current.document, current.entry);
        return { database: entry.connection.database, tables: entry.tables };
    }

    /** The schema for a file, or undefined if there is none yet or it isn't the active file. */
    schemaFor(document: string, usedDatabase?: string): SchemaIndex | undefined {
        this.setUsedDatabase(document, usedDatabase);
        const entry = this.entryFor(document);
        return entry && this.shownEntry(document, entry).index;
    }

    /**
     * Call when the cursor moves, with the database of the USE statement above it. The script will run in that
     * database, even if the user hasn't run the USE yet. Starts loading its schema if we don't have it.
     */
    setUsedDatabase(document: string, database: string | undefined): void {
        if (this.used?.document === document && this.used.database === database) {
            return;
        }
        this.used = database === undefined ? undefined : { document, database };
        this.loadUsedDatabase();
        this.reportStatus();
    }

    /**
     * Call when the active file, its connection or our access may have changed. Pass undefined if no SQL
     * file is active. Resolves to false if something changed again before the answer arrived.
     */
    async follow(document: string | undefined): Promise<boolean> {
        const turn = ++this.turn;
        this.pending = document !== undefined;
        if (this.current?.document !== document) {
            this.current = undefined;
            this.reportStatus();
        }
        if (document === undefined) {
            return true;
        }
        const state = await this.deps.readConnection();
        if (turn !== this.turn) {
            return false;
        }
        this.pending = false;
        this.accept(document, state);
        return true;
    }

    /** Call when a file is in use. Starts a light check if it is time for one, and never waits for it. */
    use(document: string): void {
        const entry = this.entryFor(document);
        const interval = this.deps.checkInterval();
        if (!entry || interval <= 0) {
            return;
        }
        for (const each of this.entriesInUse(document, entry)) {
            if (this.deps.now() - each.checkedAt >= interval) {
                this.start(each, !each.index);
            }
        }
    }

    /** Reloads the schema of the active file, because the user asked for it. */
    async refresh(document: string | undefined): Promise<void> {
        if ((await this.follow(document)) && this.current?.entry) {
            const { document: active, entry } = this.current;
            for (const each of this.entriesInUse(active, entry)) {
                this.start(each, true);
            }
        }
    }

    /** Forgets everything. Loads that are still running end without any effect. */
    dispose(): void {
        this.turn++;
        this.entries.clear();
        this.current = undefined;
        this.used = undefined;
        this.lastStatus = undefined;
        this.lastDetails = undefined;
    }

    /** What we know about the database named by USE, unless that is the file's own database. */
    private usedEntry(document: string, own: Entry): Entry | undefined {
        const database = this.used?.document === document ? this.used.database : undefined;
        if (database === undefined || database.toLowerCase() === own.connection.database?.toLowerCase()) {
            return undefined;
        }
        return this.entries.get(keyOf({ id: own.connection.id, database }));
    }

    /** The database named by USE, or the file's own if there is none or it can't be opened. */
    private shownEntry(document: string, own: Entry): Entry {
        const used = this.usedEntry(document, own);
        return used && used.failure !== "cannotOpen" ? used : own;
    }

    /** The shown database, and the one named by USE if it couldn't be opened, because that may have changed. */
    private entriesInUse(document: string, own: Entry): Entry[] {
        const shown = this.shownEntry(document, own);
        const used = this.usedEntry(document, own);
        return used && used !== shown ? [shown, used] : [shown];
    }

    private loadUsedDatabase(): void {
        const current = this.current;
        const database = this.used?.database;
        if (this.pending || !current?.entry || database === undefined || this.used?.document !== current.document) {
            return;
        }
        const own = current.entry.connection;
        const connection = { id: own.id, database };
        if (database.toLowerCase() === own.database?.toLowerCase() || this.entries.has(keyOf(connection))) {
            return;
        }
        const entry: Entry = { connection, usedFrom: own, tables: 0, running: false, mustLoad: false, checkedAt: 0 };
        this.entries.set(keyOf(connection), entry);
        this.start(entry, true);
    }

    private entryFor(document: string): Entry | undefined {
        return !this.pending && this.current?.document === document ? this.current.entry : undefined;
    }

    private accept(document: string, state: ConnectionState): void {
        if (typeof state === "string") {
            if (state === "noAccess") {
                this.entries.clear();
            }
            this.current = { document, status: state };
            this.reportStatus();
            return;
        }
        const key = keyOf(state);
        let entry = this.entries.get(key);
        // After a failure, connecting the file again is a reason to retry. Coming back to it is not.
        const justConnected = this.current !== undefined && !this.current.entry;
        const mustLoad = !entry || (entry.failure !== undefined && justConnected);
        if (!entry) {
            entry = { connection: state, tables: 0, running: false, mustLoad: false, checkedAt: 0 };
            this.entries.set(key, entry);
        }
        this.current = { document, entry };
        if (mustLoad) {
            this.start(entry, true);
        } else {
            this.reportStatus();
            this.use(document);
        }
        this.loadUsedDatabase();
    }

    private start(entry: Entry, mustLoad: boolean): void {
        // A check that is already running turns into a load.
        entry.mustLoad ||= mustLoad;
        if (!entry.running) {
            entry.running = true;
            void this.run(entry);
        }
        this.reportStatus();
    }

    private async run(entry: Entry): Promise<void> {
        try {
            if (await this.canOpen(entry)) {
                await this.deps.query(entry.connection, (run) => this.update(entry, run));
                entry.failure = undefined;
            } else {
                entry.failure = "cannotOpen";
            }
        } catch (error) {
            this.fail(entry, error);
        }
        entry.running = false;
        entry.mustLoad = false;
        entry.checkedAt = this.deps.now();
        this.reportStatus();
    }

    /** Asks the file's own connection first, because mssql shows an error popup if connecting fails. */
    private async canOpen({ connection, usedFrom }: Entry): Promise<boolean> {
        const database = connection.database;
        if (!usedFrom || database === undefined) {
            return true;
        }
        let result = false;
        await this.deps.query(usedFrom, async (run) => {
            result = await this.deps.canOpenDatabase(run, database);
        });
        return result;
    }

    private async update(entry: Entry, run: RunQuery): Promise<void> {
        const startedAt = this.deps.now();
        // Read first, so that a change made during the load is noticed by the next check.
        const fingerprint = await this.deps.readFingerprint(run);
        if (!entry.mustLoad && fingerprint === entry.fingerprint) {
            return;
        }
        const schema = await this.deps.loadSchema(run);
        entry.index = createSchemaIndex(schema);
        entry.tables = schema.tables.length;
        entry.fingerprint = fingerprint;
        entry.mustLoad = false;
        const ms = Math.round(this.deps.now() - startedAt);
        this.deps.log.info(
            `Schema loaded in ${ms} ms: ${schema.tables.length} tables, ${schema.foreignKeys.length} foreign keys`,
        );
    }

    private fail(entry: Entry, error: unknown): void {
        if (!this.isKnown(entry)) {
            return;
        }
        const reason = error instanceof BlockedError ? error.reason : "error";
        if (reason !== "noAccess") {
            entry.failure = reason;
            this.deps.log.error(`Reading the schema failed: ${errorText(error, entry.connection)}`);
            return;
        }
        this.entries.clear();
        if (this.current?.entry) {
            this.current = { document: this.current.document, status: "noAccess" };
        }
    }

    /** False once access was revoked, even if the same database has a new entry by now. */
    private isKnown(entry: Entry): boolean {
        return [...this.entries.values()].includes(entry);
    }

    private reportStatus(): void {
        const { status, details, lastDetails } = this;
        const sameDetails = details?.database === lastDetails?.database && details?.tables === lastDetails?.tables;
        if (status !== this.lastStatus || !sameDetails) {
            this.lastStatus = status;
            this.lastDetails = details;
            this.deps.onStatus(status);
        }
    }
}

/** Ignores case, because the name in a USE statement is often written differently. */
function keyOf({ id, database }: Connection): string {
    return JSON.stringify([id, database?.toLowerCase()]);
}

/**
 * An error message for the log, which VS Code writes to disk. SQL Server puts the names of objects,
 * databases and users in quotes, and mssql adds the connection ID, so both are removed.
 */
export function errorText(error: unknown, connection?: Connection): string {
    const message = error instanceof Error ? error.message : String(error);
    const withoutId = connection ? message.replaceAll(connection.id, "…") : message;
    // An apostrophe inside a word, as in "can't", doesn't start a name.
    return withoutId.replace(/(?<![\p{L}\p{N}])(["']).*?(?:\1|$)/gsu, "…");
}
