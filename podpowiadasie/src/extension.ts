import * as vscode from "vscode";
import { getSqlContext } from "./core/sqlContext.ts";
import { registerInlineSuggestions } from "./inlineProvider.ts";
import { registerInsertHint } from "./insertHint.ts";
import { registerListSuggestions } from "./listProvider.ts";
import { Mssql } from "./mssql.ts";
import { canOpenDatabase, loadSchema, readSchemaFingerprint } from "./schemaLoader.ts";
import { SchemaStore } from "./schemaStore.ts";
import { toggleAutomaticLists } from "./settings.ts";
import { createStatusBar } from "./statusBar.ts";

/** Internal, so it isn't in package.json and doesn't appear in the command palette. */
const CLICK_COMMAND = "podpowiadasie.statusBarClick";

export function activate(context: vscode.ExtensionContext): void {
    const log = vscode.window.createOutputChannel("podpowiadasie", { log: true });
    const statusBar = createStatusBar(CLICK_COMMAND);
    const mssql = new Mssql(log);
    const store = new SchemaStore({
        readConnection: () => mssql.readConnection(),
        query: (connection, use) => mssql.query(connection, use),
        loadSchema,
        readFingerprint: readSchemaFingerprint,
        canOpenDatabase,
        checkInterval: () =>
            vscode.workspace.getConfiguration("podpowiadasie").get("schemaCheckInterval", 5) * 60_000,
        now: Date.now,
        onStatus(status) {
            if (status) {
                log.info(`Status: ${status}`);
            }
            statusBar.show(status, store.details);
            // Shows the command for it in the command palette.
            void vscode.commands.executeCommand("setContext", "podpowiadasie.needsAccess", status === "noAccess");
            if (status === "ready") {
                suggestions.schemaReady();
            }
        },
        log,
    });
    const suggestions = registerInlineSuggestions(store);
    const readUsedDatabase = () => {
        const editor = vscode.window.activeTextEditor;
        const file = activeSqlFile();
        if (editor && file) {
            const { document, selection } = editor;
            store.setUsedDatabase(file, getSqlContext(document.getText(), document.offsetAt(selection.active)).database);
        }
    };
    const follow = () => {
        readUsedDatabase();
        void store.follow(activeSqlFile());
    };
    let cursorTimer: NodeJS.Timeout | undefined;
    const allowAccess = async () => {
        await mssql.requestAccess();
        follow();
    };
    // Without access there is nothing to refresh, so ask for it. The user started this, so a dialog is fine.
    const refresh = () => (store.status === "noAccess" ? allowAccess() : store.refresh(activeSqlFile()));

    context.subscriptions.push(
        store,
        statusBar,
        log,
        suggestions,
        registerListSuggestions(store),
        registerInsertHint(),
        mssql.onDidChange(follow),
        // mssql is silent when the new editor has the same connection as the old one.
        vscode.window.onDidChangeActiveTextEditor(follow),
        vscode.window.onDidChangeTextEditorSelection((event) => {
            if (event.textEditor === vscode.window.activeTextEditor) {
                // Not on every key press, but also during steady typing, so that the schema is ready in time.
                cursorTimer ??= setTimeout(() => {
                    cursorTimer = undefined;
                    readUsedDatabase();
                }, 200);
            }
        }),
        new vscode.Disposable(() => clearTimeout(cursorTimer)),
        // Also happens when the language of an open file changes.
        vscode.workspace.onDidOpenTextDocument((document) => {
            if (document === vscode.window.activeTextEditor?.document) {
                follow();
            }
        }),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("podpowiadasie.enabled")) {
                follow();
            }
        }),
        vscode.commands.registerCommand("podpowiadasie.allowAccess", allowAccess),
        vscode.commands.registerCommand("podpowiadasie.refreshSchema", refresh),
        vscode.commands.registerCommand("podpowiadasie.toggleAutomaticLists", async () => {
            const on = await toggleAutomaticLists();
            void vscode.window.showInformationMessage(
                on === undefined
                    ? vscode.l10n.t(
                          "The settings of this workspace decide whether suggestion lists open in SQL files, so nothing has changed.",
                      )
                    : on
                      ? vscode.l10n.t("Suggestion lists now open while you type in SQL files.")
                      : vscode.l10n.t("Suggestion lists in SQL files no longer open while you type, except for table names."),
            );
        }),
        vscode.commands.registerCommand(CLICK_COMMAND, async () => {
            switch (store.status) {
                case "notConnected":
                    return mssql.connectEditor();
                case "noAccess":
                    return allowAccess();
                case "notSaved":
                    return explainNotSaved();
                case "ready":
                    return refresh();
                case "error":
                    return log.show(true);
                case "mssqlTooOld":
                    return offerUpdate(mssql);
            }
        }),
    );
    follow();
}

/** The active file, or undefined if it isn't SQL or suggestions are turned off. */
function activeSqlFile(): string | undefined {
    const document = vscode.window.activeTextEditor?.document;
    const enabled = vscode.workspace.getConfiguration("podpowiadasie").get("enabled", true);
    return enabled && document?.languageId === "sql" ? document.uri.toString() : undefined;
}

function explainNotSaved(): void {
    void vscode.window.showInformationMessage(
        vscode.l10n.t(
            "podpowiadasie can only use connections that are saved in the MSSQL extension. Save this connection there, then connect this file again.",
        ),
    );
}

async function offerUpdate(mssql: Mssql): Promise<void> {
    const open = vscode.l10n.t("Open MSSQL extension");
    const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t("podpowiadasie needs a newer version of the MSSQL extension. Update it, then restart VS Code."),
        open,
    );
    if (choice === open) {
        await mssql.openExtensionPage();
    }
}
