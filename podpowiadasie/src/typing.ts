import * as vscode from "vscode";

export interface Typed {
    readonly text: string;
    /** Right after the text. */
    readonly position: vscode.Position;
}

/**
 * What the user has just typed into the active SQL file. Undefined for deletions, undo, accepted suggestions, and
 * changes made by a formatter or another extension.
 */
export function readTyped({ document, contentChanges, reason }: vscode.TextDocumentChangeEvent): Typed | undefined {
    const editor = vscode.window.activeTextEditor;
    const [change] = contentChanges;
    if (
        document.languageId !== "sql" ||
        document !== editor?.document ||
        editor.selections.length !== 1 ||
        !change ||
        contentChanges.length !== 1 ||
        // Undefined for typing, set for undo and redo.
        reason !== undefined ||
        // VS Code adds a closing bracket or quote by itself, and replaces it when the user types it.
        change.rangeLength > (/^[\]"]$/.test(change.text) ? 1 : 0)
    ) {
        return undefined;
    }
    const position = document.positionAt(change.rangeOffset + change.text.length);
    // VS Code reports the new cursor position after the change, so accept the old one too.
    const cursor = editor.selection.active;
    return cursor.isEqual(change.range.start) || cursor.isEqual(position) ? { text: change.text, position } : undefined;
}
