import { getSqlContext } from "./sqlContext.ts";
import type { CompletionModule, SchemaIndex } from "./types.ts";

/** Texts to insert at the cursor, best first. This is all the editor integration needs to call. */
export function suggest(
    sql: string,
    offset: number,
    schema: SchemaIndex,
    modules: readonly CompletionModule[],
): string[] {
    const context = getSqlContext(sql, offset);
    if (context.kind === "other" || context.followedByCondition) {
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
