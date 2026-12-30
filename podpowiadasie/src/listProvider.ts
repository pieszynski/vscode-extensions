import * as vscode from "vscode";
import { completeShorthand, readShorthand } from "./core/shorthand.ts";
import type { ListEntry, Shorthand } from "./core/shorthand.ts";
import { suggest } from "./core/suggest.ts";
import type { SchemaStore } from "./schemaStore.ts";
import { automaticLists, enabledModules, isEnabled, joinModule } from "./settings.ts";
import { readTyped } from "./typing.ts";

/** Fewer letters match too many tables, and are more likely the start of a keyword. */
const MIN_LETTERS = 2;

/** Puts our suggestions at the top of the suggestion list, and opens the list while the user types a shorthand. */
export function registerListSuggestions(store: SchemaStore): vscode.Disposable {
    /** Where the name or operation starts that the list was opened for. Only once, so that Escape keeps it closed. */
    let opened: { readonly document: vscode.TextDocument; readonly start: vscode.Position } | undefined;

    function shorthandAt(
        document: vscode.TextDocument,
        position: vscode.Position,
    ): { shorthand: Shorthand; entries: ListEntry[] } | undefined {
        store.use(document.uri.toString());
        const shorthand = isEnabled("shorthand")
            ? readShorthand(document.getText(), document.offsetAt(position))
            : undefined;
        const schema = shorthand && store.schemaFor(document.uri.toString(), shorthand.database);
        return schema && { shorthand, entries: completeShorthand(shorthand, schema, joinModule()) };
    }

    function onCharacter(document: vscode.TextDocument, position: vscode.Position): void {
        const found = shorthandAt(document, position);
        if (!found || found.entries.length === 0) {
            // On another line, it is a list that the user has opened.
            if (opened?.document === document && opened.start.line === position.line) {
                void vscode.commands.executeCommand("hideSuggestWidget");
            }
            opened = undefined;
            return;
        }
        const { tables, typed, operation } = found.shorthand;
        // Each comma, dot and colon starts a new part, which gets a list of its own.
        const part = operation ?? typed.at(-1) ?? "";
        const start = position.translate(0, -part.length);
        const isNew = opened?.document !== document || !opened.start.isEqual(start);
        if (isNew && (tables.length > 0 || operation !== undefined || part.length >= MIN_LETTERS)) {
            opened = { document, start };
            void openList();
        }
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
        vscode.workspace.onDidChangeTextDocument((event) => {
            const { document, contentChanges } = event;
            const typed = readTyped(event);
            if (typed?.text.length === 1 && typed.text !== "\n") {
                // With automatic lists on, VS Code opens and closes the list by itself.
                if (!automaticLists(document)) {
                    onCharacter(document, typed.position);
                }
                return;
            }
            // Once the name is deleted, replaced or taken from the list, the next one gets a list again.
            const start = opened?.document === document ? opened.start : undefined;
            if (start && contentChanges.some(({ range }) => range.start.isBeforeOrEqual(start))) {
                opened = undefined;
            }
        }),
    );
}

/** Closes the open list first, for example one from before the first letter, because the second command needs that. */
async function openList(): Promise<void> {
    await vscode.commands.executeCommand("hideSuggestWidget");
    // With "auto", VS Code closes the list when nothing matches, instead of showing the last entries or a message.
    await vscode.commands.executeCommand("editor.action.triggerSuggest", { auto: true });
}

function shorthandItem(
    entry: ListEntry,
    index: number,
    document: vscode.TextDocument,
    position: vscode.Position,
): vscode.CompletionItem {
    // Not the kind Snippet, because users can hide those or move them to the end.
    const kind = entry.snippet ? vscode.CompletionItemKind.Function : vscode.CompletionItemKind.Struct;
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
        const item = createItem((typed + text).trim(), vscode.CompletionItemKind.Function, i);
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
