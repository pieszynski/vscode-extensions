import * as vscode from "vscode";
import { createJoinCompletion } from "./core/joinCompletion.ts";
import type { JoinCompletion } from "./core/joinCompletion.ts";
import type { CompletionModule } from "./core/types.ts";

// Settings are read every time, so that changes apply immediately.

export function isEnabled(feature: "insert" | "join" | "shorthand"): boolean {
    const settings = vscode.workspace.getConfiguration("podpowiadasie");
    return settings.get("enabled", true) && settings.get(`${feature}.enabled`, true);
}

export function joinModule(): JoinCompletion {
    const nameMatching = vscode.workspace.getConfiguration("podpowiadasie").get("join.nameMatching", true);
    return createJoinCompletion({ nameMatching });
}

export function enabledModules(): CompletionModule[] {
    return isEnabled("join") ? [joinModule()] : [];
}

/** True if VS Code opens lists by itself while the user types SQL. */
export function automaticLists(scope: vscode.ConfigurationScope): boolean {
    const value = vscode.workspace.getConfiguration("editor", scope).get<unknown>("quickSuggestions");
    const other = typeof value === "object" && value !== null ? (value as { other?: unknown }).other : value;
    return other !== false && other !== "off" && other !== "inline";
}

/**
 * Turns the lists that open while typing in SQL files on or off, including those of other extensions. They are off
 * by default, see configurationDefaults in package.json. Returns true if they are on now, or undefined if the
 * workspace decides and nothing has changed.
 */
export async function toggleAutomaticLists(): Promise<boolean | undefined> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const scope = { ...(uri && { uri }), languageId: "sql" };
    const editor = vscode.workspace.getConfiguration("editor", scope);
    const own = editor.inspect("quickSuggestions");
    if (own?.workspaceLanguageValue !== undefined || own?.workspaceFolderLanguageValue !== undefined) {
        return undefined;
    }
    const turnOn = !automaticLists(scope);
    const set = (name: string, value: unknown) =>
        editor.update(name, turnOn ? value : undefined, vscode.ConfigurationTarget.Global, true);
    await set("quickSuggestions", { other: "on", comments: "off", strings: "off" });
    await set("suggestOnTriggerCharacters", true);
    return turnOn;
}
