import * as vscode from "vscode";
import { appendFileSync } from "node:fs";

// PROTOTYPE, to be replaced. Fixed candidates, to test how ghost text behaves next to mssql's
// completions, and a command that reads foreign keys through mssql's shared connections API.
const CANDIDATES = ["a.id = b.userid", "a.id = b.createdby"];
const VARIANT = process.env.PODP_VARIANT ?? "A";

interface SharedConnections {
    readonly authenticationProviderId: string;
    getActiveEditorConnectionId(token: string): Promise<string | undefined>;
    getActiveDatabase(token: string): Promise<string | undefined>;
    connect(token: string, connectionId: string, database?: string): Promise<string>;
    disconnect(token: string, uri: string): Promise<void>;
    executeSimpleQuery(token: string, uri: string, query: string): Promise<{ rowCount: number; rows: { displayValue: string }[][] }>;
}

function log(message: string): void {
    if (process.env.PODP_LOG) {
        appendFileSync(process.env.PODP_LOG, `${message}\n`);
    }
}

function candidatesAt(document: vscode.TextDocument, position: vscode.Position): vscode.InlineCompletionItem[] {
    const before = document.lineAt(position).text.slice(0, position.character);
    if (VARIANT === "C" && /\bon$/i.test(before)) {
        return CANDIDATES.map((c) => new vscode.InlineCompletionItem(` ${c}`, new vscode.Range(position, position)));
    }
    const match = /\bon\s+(.*)$/i.exec(before);
    if (!match) {
        return [];
    }
    const typed = match[1] ?? "";
    const range = new vscode.Range(position.translate(0, -typed.length), position);
    return CANDIDATES.filter((c) => c !== typed && c.toLowerCase().startsWith(typed.toLowerCase())).map(
        (c) => new vscode.InlineCompletionItem(c, range),
    );
}

async function readForeignKeys(): Promise<void> {
    try {
        const mssql = vscode.extensions.getExtension("ms-mssql.mssql");
        const api: SharedConnections = (await mssql!.activate()).getSharedConnectionsApi(1);
        const { accessToken } = await vscode.authentication.getSession(api.authenticationProviderId, [], { createIfNone: true });
        const id = await api.getActiveEditorConnectionId(accessToken);
        const database = await api.getActiveDatabase(accessToken);
        log(`connection id=${id} database=${database}`);
        const start = performance.now();
        const uri = await api.connect(accessToken, id!, database);
        const connected = performance.now();
        const result = await api.executeSimpleQuery(accessToken, uri, "select name from sys.foreign_keys order by name");
        log(`connect ${Math.round(connected - start)} ms, query ${Math.round(performance.now() - connected)} ms, rows=${result.rowCount}`);
        log(result.rows.map((r) => r[0]?.displayValue).join(", "));
        await api.disconnect(accessToken, uri);
    } catch (error) {
        log(`ERROR ${error}`);
    } finally {
        if (process.env.PODP_LOG) {
            appendFileSync(`${process.env.PODP_LOG}.done`, "");
        }
    }
}

export function activate(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand("podpowiadasie.prototype.readForeignKeys", readForeignKeys),
        vscode.languages.registerInlineCompletionItemProvider(
            { language: "sql" },
            { provideInlineCompletionItems: candidatesAt },
        ),
    );
    if (VARIANT === "D") {
        context.subscriptions.push(
            vscode.workspace.onDidChangeTextDocument(async (e) => {
                const editor = vscode.window.activeTextEditor;
                const change = e.contentChanges[0];
                if (!editor || e.document !== editor.document || !change || !/\s$/.test(change.text)) {
                    return;
                }
                const position = e.document.positionAt(change.rangeOffset + change.text.length);
                if (candidatesAt(e.document, position).length > 0) {
                    await vscode.commands.executeCommand("hideSuggestWidget");
                    await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
                }
            }),
        );
    }
}
