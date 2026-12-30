import * as vscode from "vscode";
import { completeShorthand, readShorthand } from "./core/shorthand.ts";
import type { ListEntry, Shorthand } from "./core/shorthand.ts";
import { suggest } from "./core/suggest.ts";
import type { SchemaStore } from "./schemaStore.ts";
import { enabledModules, isEnabled, joinModule } from "./settings.ts";

/** Fewer letters match too many tables, and are more likely the start of a keyword. */
const MIN_LETTERS = 2;

/** Puts our suggestions at the top of the suggestion list, and opens the list while the user types a shorthand. */
export function registerListSuggestions(store: SchemaStore): vscode.Disposable {
    /** The name or operation we have opened the list for. It is opened once, so that Escape keeps it closed. */
    let opened: { readonly document: vscode.TextDocument; readonly start: number } | undefined;

    function shorthandAt(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): { shorthand: Shorthand; entries: ListEntry[] } | undefined {
        const shorthand = isEnabled("shorthand")
            ? readShorthand(document.getText(), document.offsetAt(position))
            : undefined;
        const schema = shorthand && store.schemaFor(document.uri.toString(), shorthand.database);
        return schema && { shorthand, entries: completeShorthand(shorthand, schema, joinModule()) };
    }

    return vscode.Disposable.from(
        vscode.languages.registerCompletionItemProvider(
            { language: "sql" },
            {
                provideCompletionItems(document, position) {
                    const found = shorthandAt(document, position);
                    if (found) {
                        const items = found.entries.map((entry, i) => shorthandItem(entry, i, document, position));
                        // Ask again after each letter, because a finished name adds the whole query.
                        return new vscode.CompletionList(items, true);
                    }
                    return joinItems(store, document, position);
                },
            },
            ".",
            ",",
            ":",
        ),
        vscode.workspace.onDidChangeTextDocument(({ document, contentChanges, reason }) => {
            const editor = vscode.window.activeTextEditor;
            const [change] = contentChanges;
            if (
                document.languageId !== "sql" ||
                document !== editor?.document ||
                editor.selections.length !== 1 ||
                !change ||
                contentChanges.length !== 1 ||
                reason !== undefined ||
                // One typed letter or comma, not a paste or an accepted suggestion.
                change.rangeLength > 0 ||
                change.text.length !== 1
            ) {
                return;
            }
            const found = shorthandAt(document, document.positionAt(change.rangeOffset + 1));
            if (!found || found.entries.length === 0) {
                if (opened?.document === document) {
                    opened = undefined;
                    void vscode.commands.executeCommand("hideSuggestWidget");
                }
                return;
            }
            const { tables, typed, typedStart, operation } = found.shorthand;
            const start = operation === undefined ? typedStart : change.rangeOffset + 1 - operation.length;
            const isNew = opened?.document !== document || opened.start !== start;
            const isLongEnough = operation !== undefined || (typed.at(-1) ?? "").length >= MIN_LETTERS;
            if (isNew && (tables.length > 0 || isLongEnough)) {
                opened = { document, start };
                void vscode.commands.executeCommand("editor.action.triggerSuggest");
            }
        }),
    );
}

function shorthandItem(
    entry: ListEntry,
    index: number,
    document: vscode.TextDocument,
    position: vscode.Position,
): vscode.CompletionItem {
    const kind = entry.snippet ? vscode.CompletionItemKind.Snippet : vscode.CompletionItemKind.Struct;
    const item = createItem(entry.label, kind, index);
    item.label = { label: entry.label, detail: entry.detail && `  ${entry.detail}`, description: "podpowiadasie" };
    item.range = new vscode.Range(document.positionAt(entry.start), position);
    item.filterText = entry.filterText;
    item.insertText = entry.snippet ? new vscode.SnippetString(entry.snippet) : entry.text;
    if (entry.snippet) {
        item.documentation = new vscode.MarkdownString().appendCodeblock(entry.text, "sql");
    } else {
        // The next step is the whole query, so keep the list open.
        item.command = { command: "editor.action.triggerSuggest", title: "" };
    }
    return item;
}

/** The same texts as the ghost text, so that both say the same. */
function joinItems(
    store: SchemaStore,
    document: vscode.TextDocument,
    position: vscode.Position,
): vscode.CompletionItem[] {
    const schemaFor = (database: string | undefined) => store.schemaFor(document.uri.toString(), database);
    const texts = suggest(document.getText(), document.offsetAt(position), schemaFor, enabledModules());
    const wordStart = document.getWordRangeAtPosition(position)?.start ?? position;
    const range = new vscode.Range(wordStart, position);
    const typed = document.getText(range);
    return texts.map((text, i) => {
        const item = createItem((typed + text).trim(), vscode.CompletionItemKind.Snippet, i);
        item.label = { label: (typed + text).trim(), description: "podpowiadasie" };
        item.range = range;
        item.filterText = typed + text;
        item.insertText = typed + text;
        return item;
    });
}

function createItem(label: string, kind: vscode.CompletionItemKind, index: number): vscode.CompletionItem {
    const item = new vscode.CompletionItem(label, kind);
    // Sorts before the entries of other extensions.
    item.sortText = `\u0000${String(index).padStart(3, "0")}`;
    item.preselect = index === 0;
    return item;
}
