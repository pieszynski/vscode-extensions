import * as vscode from "vscode";
import { createJoinCompletion } from "./core/joinCompletion.ts";
import { suggest } from "./core/suggest.ts";
import type { CompletionModule } from "./core/types.ts";
import type { SchemaStore } from "./schemaStore.ts";

interface DocumentVersion {
    readonly document: vscode.TextDocument;
    readonly version: number;
}

export interface InlineSuggestions extends vscode.Disposable {
    /** Call when a schema is ready, to show a suggestion to a user who is already waiting for it. */
    schemaReady(): void;
}

/** Shows the suggestions of all completion modules as ghost text in SQL files. */
export function registerInlineSuggestions(store: SchemaStore): InlineSuggestions {
    /** The document version right after typing `on ` or `on b.`, until the dropdown has been closed for it once. */
    let justTyped: DocumentVersion | undefined;
    /** Where the user typed ON or clicked when there was nothing to show, maybe because the schema wasn't ready. */
    let waiting: DocumentVersion | undefined;

    /** Uses only the schema in memory, so typing never waits for the database. */
    function suggestAt(document: vscode.TextDocument, position: vscode.Position): string[] {
        const modules = enabledModules();
        if (modules.length === 0) {
            return [];
        }
        const schemaFor = (database: string | undefined) => store.schemaFor(document.uri.toString(), database);
        return suggest(document.getText(), document.offsetAt(position), schemaFor, modules);
    }

    const registrations = vscode.Disposable.from(
        vscode.languages.registerInlineCompletionItemProvider(
            { language: "sql" },
            {
                provideInlineCompletionItems(document, position, context) {
                    store.use(document.uri.toString());
                    const texts = suggestAt(document, position);
                    // The dropdown can also open after the typing. VS Code then hides ghost text that doesn't
                    // continue the selected entry. Close it only once, so that Ctrl+Space can open it again.
                    const selected = context.selectedCompletionInfo;
                    if (
                        selected &&
                        texts[0] !== undefined &&
                        justTyped?.document === document &&
                        justTyped.version === document.version &&
                        !continuesEntry(document, position, texts[0], selected)
                    ) {
                        justTyped = undefined;
                        void showInsteadOfDropdown(document);
                    }
                    const range = new vscode.Range(position, position);
                    return texts.map((text) => new vscode.InlineCompletionItem(text, range));
                },
            },
        ),
        vscode.workspace.onDidChangeTextDocument((event) => {
            const position = positionAfterOn(event);
            if (position) {
                justTyped = { document: event.document, version: event.document.version };
                if (suggestAt(event.document, position).length > 0) {
                    void showInsteadOfDropdown(event.document);
                } else {
                    waiting = justTyped;
                }
            }
        }),
        // VS Code asks for ghost text only when the user types, so a click after ON needs help.
        vscode.window.onDidChangeTextEditorSelection(({ kind, selections, textEditor: { document } }) => {
            const [selection] = selections;
            if (
                kind !== vscode.TextEditorSelectionChangeKind.Mouse ||
                document.languageId !== "sql" ||
                selections.length !== 1 ||
                !selection?.isEmpty
            ) {
                return;
            }
            if (suggestAt(document, selection.active).length > 0) {
                void showGhostText(document);
            } else {
                waiting = { document, version: document.version };
            }
        }),
    );
    return {
        schemaReady() {
            const editor = vscode.window.activeTextEditor;
            if (
                editor &&
                waiting?.document === editor.document &&
                waiting.version === editor.document.version &&
                suggestAt(editor.document, editor.selection.active).length > 0
            ) {
                const typed = waiting === justTyped;
                waiting = undefined;
                void (typed ? showInsteadOfDropdown(editor.document) : showGhostText(editor.document));
            }
        },
        dispose: () => registrations.dispose(),
    };
}

/** Reads the settings every time, so that changes apply immediately. */
function enabledModules(): CompletionModule[] {
    const settings = vscode.workspace.getConfiguration("podpowiadasie");
    if (!settings.get("enabled", true)) {
        return [];
    }
    const modules: CompletionModule[] = [];
    if (settings.get("join.enabled", true)) {
        modules.push(createJoinCompletion({ nameMatching: settings.get("join.nameMatching", true) }));
    }
    return modules;
}

/** The cursor position, if the user has just typed whitespace after ON, or the dot of `on b.`, in the active editor. */
function positionAfterOn(event: vscode.TextDocumentChangeEvent): vscode.Position | undefined {
    const { document, contentChanges, reason } = event;
    const editor = vscode.window.activeTextEditor;
    const [change] = contentChanges;
    if (
        document.languageId !== "sql" ||
        document !== editor?.document ||
        editor.selections.length !== 1 ||
        !change ||
        contentChanges.length !== 1 ||
        change.rangeLength > 0 ||
        // Undefined for typing, set for undo and redo.
        reason !== undefined ||
        // A dot, spaces, a tab, or a new line with its indentation.
        !/^(\.|(\r?\n)?[ \t]*)$/.test(change.text)
    ) {
        return undefined;
    }
    const offset = change.rangeOffset + change.text.length;
    const position = document.positionAt(offset);
    // VS Code reports the new cursor position after the change, so accept the old one too. Anywhere else, the
    // change came from a formatter or another extension.
    const cursor = editor.selection.active;
    if (!cursor.isEqual(change.range.start) && !cursor.isEqual(position)) {
        return undefined;
    }
    const before = document.getText(new vscode.Range(document.positionAt(Math.max(0, offset - 200)), position));
    return /\bon\s+([^\s.]+\.)?$/i.test(before) ? position : undefined;
}

/** True if accepting the selected dropdown entry would write the start of our text. */
function continuesEntry(
    document: vscode.TextDocument,
    position: vscode.Position,
    text: string,
    selected: vscode.SelectedCompletionInfo,
): boolean {
    const typed = document.getText(new vscode.Range(selected.range.start, position));
    return (typed + text).toLowerCase().startsWith(selected.text.toLowerCase());
}

/** Closes the IntelliSense dropdown, which sometimes stays open after ON and hides the ghost text. */
async function showInsteadOfDropdown(document: vscode.TextDocument): Promise<void> {
    // Without ghost text, the dropdown is all the user has.
    if (ghostTextEnabled(document)) {
        await vscode.commands.executeCommand("hideSuggestWidget");
        await showGhostText(document);
    }
}

/** Shows it in the active editor without waiting for the user to type. */
async function showGhostText(document: vscode.TextDocument): Promise<void> {
    if (ghostTextEnabled(document)) {
        await vscode.commands.executeCommand("editor.action.inlineSuggest.trigger");
    }
}

function ghostTextEnabled(document: vscode.TextDocument): boolean {
    return vscode.workspace.getConfiguration("editor", document).get("inlineSuggest.enabled", true);
}
