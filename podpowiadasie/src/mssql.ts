import * as vscode from "vscode";
import type { RunQuery } from "./schemaLoader.ts";
import { BlockedError, errorText } from "./schemaStore.ts";
import type { Connection, ConnectionState } from "./schemaStore.ts";

// The only file that knows the API of Microsoft's mssql extension.

const EXTENSION_ID = "ms-mssql.mssql";

/** Uncommitted schema changes of other users can block our queries for as long as they stay open. */
const QUERY_TIMEOUT_MS = 60_000;

/** The members we use of `ISharedConnectionsService`, declared in vscode-mssql.d.ts. */
interface SharedConnections {
    readonly authenticationProviderId: string;
    readonly onDidChangeActiveEditorConnection: vscode.Event<void>;
    getActiveEditorConnectionId(accessToken: string): Promise<string | undefined>;
    getActiveDatabase(accessToken: string): Promise<string | undefined>;
    connect(accessToken: string, connectionId: string, database?: string): Promise<string>;
    disconnect(accessToken: string, connectionUri: string): Promise<void>;
    executeSimpleQuery(accessToken: string, connectionUri: string, query: string): Promise<QueryResult>;
}

interface QueryResult {
    readonly rows: readonly (readonly { readonly displayValue: string; readonly isNull: boolean }[])[];
}

export class Mssql {
    private readonly log: vscode.LogOutputChannel;
    /** Undefined if mssql is too old to have it. */
    private readonly api: SharedConnections | undefined;

    constructor(log: vscode.LogOutputChannel) {
        this.log = log;
        try {
            // VS Code has already activated mssql, because it is in our extensionDependencies.
            const exports = vscode.extensions.getExtension(EXTENSION_ID)?.exports;
            // Throws if mssql has the API but no longer supports version 1.
            this.api = exports?.getSharedConnectionsApi?.(1);
        } catch (error) {
            log.error(`Getting the mssql API failed: ${errorText(error)}`);
        }
    }

    /** The listener runs when the active editor's connection or database, or our access, may have changed. */
    onDidChange(listener: () => void): vscode.Disposable {
        const api = this.api;
        if (!api) {
            return vscode.Disposable.from();
        }
        return vscode.Disposable.from(
            api.onDidChangeActiveEditorConnection(listener),
            vscode.authentication.onDidChangeSessions((event) => {
                if (event.provider.id === api.authenticationProviderId) {
                    listener();
                }
            }),
        );
    }

    async readConnection(): Promise<ConnectionState> {
        const api = this.api;
        if (!api) {
            return "mssqlTooOld";
        }
        try {
            const token = await getToken(api);
            const [id, database] = await Promise.all([
                api.getActiveEditorConnectionId(token),
                api.getActiveDatabase(token),
            ]);
            if (id) {
                return { id, database };
            }
            // Both are undefined if the editor isn't connected. An unsaved connection may have no ID.
            return database === undefined ? "notConnected" : "notSaved";
        } catch (error) {
            const known = toBlockedError(error);
            if (known) {
                return known.reason;
            }
            this.log.error(`Reading the connection failed: ${errorText(error)}`);
            return "error";
        }
    }

    /** Runs queries on a separate connection, so that the user's own session isn't affected. */
    async query(connection: Connection, use: (run: RunQuery) => Promise<void>): Promise<void> {
        const api = this.api;
        if (!api) {
            throw new Error("The mssql API is missing");
        }
        try {
            const token = await getToken(api);
            const uri = await api.connect(token, connection.id, connection.database);
            try {
                await use(async (sql) => {
                    const { rows } = await withTimeout(api.executeSimpleQuery(token, uri, sql));
                    return rows.map((row) => row.map((cell) => (cell.isNull ? null : cell.displayValue)));
                });
            } finally {
                // Nobody has to wait for this. It fails if access was revoked, but then mssql has closed
                // the connection by itself.
                api.disconnect(token, uri).catch((error) => {
                    this.log.warn(`Disconnecting failed: ${errorText(error, connection)}`);
                });
            }
        } catch (error) {
            throw toBlockedError(error) ?? error;
        }
    }

    /** Shows VS Code's approval dialog, so call it only when the user asked for it. */
    async requestAccess(): Promise<void> {
        if (!this.api) {
            return;
        }
        try {
            await vscode.authentication.getSession(this.api.authenticationProviderId, [], { createIfNone: true });
        } catch (error) {
            // Also when the user says no.
            this.log.info(`No access to mssql connections: ${errorText(error)}`);
        }
    }

    /** Starts mssql's own connect command for the active editor. */
    async connectEditor(): Promise<void> {
        await vscode.commands.executeCommand("mssql.connect");
    }

    /** Opens mssql's page in the Extensions view, where the user can update it. */
    async openExtensionPage(): Promise<void> {
        await vscode.commands.executeCommand("extension.open", EXTENSION_ID);
    }
}

async function withTimeout<T>(result: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
        const message = `No answer from the database in ${QUERY_TIMEOUT_MS / 1000} seconds`;
        timer = setTimeout(() => reject(new Error(message)), QUERY_TIMEOUT_MS);
    });
    try {
        return await Promise.race([result, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

/** Tokens last an hour, so get a new one for each use. Never shows a dialog. */
async function getToken(api: SharedConnections): Promise<string> {
    const session = await vscode.authentication.getSession(api.authenticationProviderId, [], { silent: true });
    if (!session) {
        throw new BlockedError("noAccess");
    }
    return session.accessToken;
}

/** Recognises the errors that the user can fix, by the `code` mssql gives them. */
function toBlockedError(error: unknown): BlockedError | undefined {
    if (error instanceof BlockedError) {
        return error;
    }
    switch ((error as { code?: unknown } | undefined)?.code) {
        case "INVALID_ACCESS_TOKEN":
            return new BlockedError("noAccess");
        case "CONNECTION_NOT_FOUND":
            return new BlockedError("notSaved");
        default:
            return undefined;
    }
}
