import * as vscode from "vscode";
import { getInsertColumn } from "./core/insertColumn.ts";
import type { InsertColumn } from "./core/insertColumn.ts";
import { isEnabled } from "./settings.ts";

/**
 * Shows which column the value at the cursor goes into, in an INSERT. It is a decoration and not an inline
 * suggestion, so that Tab doesn't write the name into the SQL.
 */
export function registerInsertHint(): vscode.Disposable {
    const type = vscode.window.createTextEditorDecorationType({
        rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed,
    });
    let shownIn: vscode.TextEditor | undefined;

    function update(): void {
        const editor = vscode.window.activeTextEditor;
        const column = editor && findColumn(editor);
        if (shownIn && (shownIn !== editor || column === undefined)) {
            shownIn.setDecorations(type, []);
            shownIn = undefined;
        }
        if (editor && column !== undefined) {
            const position = editor.document.positionAt(column.end);
            const after = {
                contentText: column.name,
                // The colour of ghost text has no value in high contrast themes, where VS Code draws a border around it.
                color: new vscode.ThemeColor("editorInlayHint.foreground"),
                border: "1px solid",
                borderColor: new vscode.ThemeColor("editorGhostText.border"),
                margin: column.isEmpty ? "0" : "0 0 0 1ch",
            };
            editor.setDecorations(type, [{ range: new vscode.Range(position, position), renderOptions: { after } }]);
            shownIn = editor;
        }
    }

    let timer: NodeJS.Timeout | undefined;
    /** A key press reports the new text and the new cursor one after the other. One update is enough for both. */
    function updateSoon(): void {
        timer ??= setTimeout(() => {
            timer = undefined;
            update();
        }, 10);
    }

    update();
    return vscode.Disposable.from(
        type,
        new vscode.Disposable(() => clearTimeout(timer)),
        vscode.window.onDidChangeActiveTextEditor(update),
        vscode.window.onDidChangeTextEditorSelection(updateSoon),
        // The cursor can stay where it is, e.g. when deleting the text after it.
        vscode.workspace.onDidChangeTextDocument(({ document }) => {
            if (document === vscode.window.activeTextEditor?.document) {
                updateSoon();
            }
        }),
        // Also happens when the language of an open file changes.
        vscode.workspace.onDidOpenTextDocument(updateSoon),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration("podpowiadasie")) {
                update();
            }
        }),
    );
}

function findColumn({ document, selections, selection }: vscode.TextEditor): InsertColumn | undefined {
    if (document.languageId !== "sql" || selections.length !== 1 || !selection.isEmpty || !isEnabled("insert")) {
        return undefined;
    }
    // Checked before the slower scan, because this runs whenever the cursor moves.
    const sql = document.getText();
    return /\binsert\b/i.test(sql) ? getInsertColumn(sql, document.offsetAt(selection.active)) : undefined;
}
