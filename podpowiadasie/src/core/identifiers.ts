// Reserved words from Microsoft's "Reserved Keywords (Transact-SQL)" page, checked 2026-12-29.
// Left out: LABEL, reserved only in Azure Synapse, and WITHIN GROUP, which gets brackets anyway for its space.
const RESERVED_WORDS = new Set(
    `
    add all alter and any as asc authorization backup begin between break browse bulk by cascade case check
    checkpoint close clustered coalesce collate column commit compute constraint contains containstable continue
    convert create cross current current_date current_time current_timestamp current_user cursor database dbcc
    deallocate declare default delete deny desc disk distinct distributed double drop dump else end errlvl escape
    except exec execute exists exit external fetch file fillfactor for foreign freetext freetexttable from full
    function goto grant group having holdlock identity identity_insert identitycol if in index inner insert
    intersect into is join key kill left like lineno load merge national nocheck nonclustered not null nullif of
    off offsets on open opendatasource openquery openrowset openxml option or order outer over percent pivot plan
    precision primary print proc procedure public raiserror read readtext reconfigure references replication
    restore restrict return revert revoke right rollback rowcount rowguidcol rule save schema securityaudit select
    semantickeyphrasetable semanticsimilaritydetailstable semanticsimilaritytable session_user set setuser
    shutdown some statistics system_user table tablesample textsize then to top tran transaction trigger truncate
    try_convert tsequal union unique unpivot update updatetext use user values varying view waitfor when where
    while with writetext
    `
        .trim()
        .split(/\s+/),
);

const REGULAR_IDENTIFIER = /^[\p{L}_][\p{L}\p{Nd}_@#$]*$/u;
// T-SQL doesn't allow these in regular identifiers, even when they are letters.
const SUPPLEMENTARY_CHARACTER = /[\u{10000}-\u{10FFFF}]/u;

/** True if the name needs no brackets, unless it is a reserved word. */
export function isRegularIdentifier(name: string): boolean {
    return REGULAR_IDENTIFIER.test(name) && !SUPPLEMENTARY_CHARACTER.test(name);
}

/** Puts brackets around a name only when T-SQL requires them. */
export function quoteIdentifier(name: string): string {
    return isRegularIdentifier(name) && !RESERVED_WORDS.has(name.toLowerCase()) ? name : `[${name.replaceAll("]", "]]")}]`;
}

/**
 * Keeps a table reference as the user wrote it, but adds brackets around reserved words written without them:
 * `from user join ...` needs `[user].id`, because `user.id` is not valid SQL.
 */
export function quoteReference(refText: string): string {
    const hasQuotesOrSpaces = /[[\]"\s]/.test(refText);
    return hasQuotesOrSpaces ? refText : refText.split(".").map(quoteIdentifier).join(".");
}

/** Form used to compare names: `UserId`, `user_id` and `userid` all become "userid". */
export function normalizeName(name: string): string {
    return name.toLowerCase().replaceAll("_", "");
}
