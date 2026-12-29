import * as vscode from "vscode";
import type { SchemaDetails, Status } from "./schemaStore.ts";

export interface StatusBar extends vscode.Disposable {
    /** Shows the status, or hides the item if there is none. */
    show(status: Status | undefined, details: SchemaDetails | undefined): void;
}

export function createStatusBar(clickCommand: string): StatusBar {
    const item = vscode.window.createStatusBarItem("podpowiadasie.status", vscode.StatusBarAlignment.Right, 100);
    item.name = "podpowiadasie";
    return {
        show(status, details) {
            if (!status) {
                item.hide();
                return;
            }
            const { icon, text, tooltip } = describe(status, details);
            item.text = text ? `$(${icon}) podpowiadasie: ${text}` : `$(${icon}) podpowiadasie`;
            item.tooltip = tooltip;
            item.command = status === "loading" ? undefined : clickCommand;
            // Nothing works until the user acts on these, so make them hard to miss.
            const needsAction = status === "noAccess" || status === "notSaved" || status === "mssqlTooOld";
            item.backgroundColor = needsAction ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
            item.show();
        },
        dispose: () => item.dispose(),
    };
}

function describe(status: Status, details: SchemaDetails | undefined): {
    icon: string;
    /** Keep it short. Longer explanations go into the tooltip. */
    text?: string;
    tooltip: string;
} {
    switch (status) {
        case "notConnected":
            return {
                icon: "debug-disconnect",
                text: vscode.l10n.t("not connected"),
                tooltip: vscode.l10n.t("This file isn't connected to a database. Click to connect."),
            };
        case "noAccess":
            return {
                icon: "lock",
                text: vscode.l10n.t("allow access"),
                tooltip: vscode.l10n.t("Suggestions need access to your MSSQL connections. Click to allow it."),
            };
        case "notSaved":
            return {
                icon: "save",
                text: vscode.l10n.t("save connection"),
                tooltip: vscode.l10n.t("Save this connection to get suggestions. Click to see why."),
            };
        case "loading":
            return {
                icon: "loading~spin",
                text: vscode.l10n.t("loading"),
                tooltip: vscode.l10n.t("Reading tables and keys from the database."),
            };
        case "ready":
            return {
                icon: "check",
                tooltip: describeSource(details),
            };
        case "error":
            return {
                icon: "error",
                text: vscode.l10n.t("error"),
                tooltip: vscode.l10n.t(
                    "Couldn't read the database schema, so suggestions may be missing or out of date. Click to show the details.",
                ),
            };
        case "mssqlTooOld":
            return {
                icon: "warning",
                text: vscode.l10n.t("update MSSQL"),
                tooltip: vscode.l10n.t("The installed MSSQL extension is too old. Click to see what to do."),
            };
    }
}

/** Names the database, so that the user can find out why suggestions are missing. */
function describeSource(details: SchemaDetails | undefined): string {
    if (!details?.database) {
        return vscode.l10n.t("Suggestions are ready. Click to refresh the database schema.");
    }
    const { database, tables } = details;
    const count = tables === 1 ? vscode.l10n.t("1 table") : vscode.l10n.t("{0} tables", tables);
    return vscode.l10n.t("Suggestions come from {0} ({1}). Click to refresh the database schema.", database, count);
}
