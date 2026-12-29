import { getSqlContext } from "./sqlContext.ts";
import type { CompletionModule, SchemaIndex } from "./types.ts";

/**
 * Texts to insert at the cursor, best first. `schemaFor` gets the database of the USE statement above the cursor, if
 * there is one, and returns undefined if there is no schema for it yet.
 */
export function suggest(
    sql: string,
    offset: number,
    schemaFor: (database: string | undefined) => SchemaIndex | undefined,
    modules: readonly CompletionModule[],
): string[] {
    const context = getSqlContext(sql, offset);
    if (context.kind === "other" || context.followedByCondition) {
        return [];
    }
    const schema = schemaFor(context.database);
    if (!schema) {
        return [];
    }
    const typed = context.typed.toLowerCase();
    const prefix = context.needsSpace ? " " : "";
    const texts = modules
        .flatMap((module) => module.complete(context, schema))
        .filter((text) => text.length > typed.length && text.toLowerCase().startsWith(typed))
        .map((text) => prefix + text.slice(typed.length));
    return [...new Set(texts)];
}
