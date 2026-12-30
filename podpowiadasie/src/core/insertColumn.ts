import { readToken, scanUntil, skipBlank, unquote } from "./tokenizer.ts";
import type { Token } from "./tokenizer.ts";

export interface InsertColumn {
    readonly name: string;
    /** Where the value ends, or its part on the line of the cursor. The cursor itself if there is no value yet. */
    readonly end: number;
    readonly isEmpty: boolean;
}

const SET_OPERATORS = new Set(["union", "all", "except", "intersect"]);
/** Words that end a select list. */
const AFTER_SELECT = new Set(["from", "into", "where", "group", "having", "order", "option", ...SET_OPERATORS]);

/**
 * The column that the value at the cursor goes into, e.g. "name" in `insert into t (id, name) values (5, |)`. Works
 * for VALUES and SELECT, and needs a column list in the SQL.
 */
export function getInsertColumn(sql: string, offset: number): InsertColumn | undefined {
    const { tokens, inComment } = scanUntil(sql, offset);
    const last = tokens.at(-1);
    if (inComment || !last) {
        return undefined;
    }
    const textAt = (i: number): string => {
        const token = tokens[i];
        return token ? sql.slice(token.start, token.end).toLowerCase() : "";
    };
    const isWord = (i: number, word: string): boolean => tokens[i]?.kind === "word" && textAt(i) === word;

    const insert = tokens.findLastIndex((_, i) => isWord(i, "insert"));
    const list = insert < 0 ? undefined : readColumns(sql, tokens, insert + 1);
    if (!list) {
        return undefined;
    }
    // There may be an OUTPUT clause in between.
    let start = list.end;
    for (let depth = 0; start < tokens.length; start++) {
        depth += depthChange(textAt(start));
        if (depth === 0 && (isWord(start, "values") || isWord(start, "select"))) {
            break;
        }
    }
    if (start >= tokens.length) {
        return undefined;
    }
    // Values are inside the parentheses of their row, selected columns are outside of any.
    const isSelect = isWord(start, "select");
    const valueDepth = isSelect ? 0 : 1;
    let depth = 0;
    let index = 0;
    /** The token before the value. */
    let before = start;
    // False after the select list, and after the last row.
    let inValues = true;
    for (let i = start + 1; i < tokens.length; i++) {
        const text = textAt(i);
        depth += depthChange(text);
        if (!isSelect) {
            if (depth === 1 && text === "(") {
                index = 0;
                before = i;
            }
            // A word between the rows starts another statement.
            inValues &&= depth > 0 || text === ")" || text === ",";
        } else if (depth === 0 && isWord(i, "select")) {
            index = 0;
            before = i;
            inValues = SET_OPERATORS.has(textAt(i - 1));
        } else if (depth === 0 && AFTER_SELECT.has(text)) {
            inValues = false;
        }
        if (depth === valueDepth && text === ",") {
            index++;
            before = i;
        }
    }
    const name = list.columns[index];
    const isLast = before === tokens.length - 1;
    // `select|` isn't finished yet.
    if (!inValues || depth < valueDepth || name === undefined || (isLast && isSelect && last.end === offset && last.kind === "word")) {
        return undefined;
    }

    const newline = sql.indexOf("\n", offset);
    const lineEnd = newline < 0 ? sql.length : newline;
    // The rest of the line decides, because the lines below may belong to another statement.
    const end = findValueEnd(sql, isLast ? undefined : last.end, Math.max(offset, last.end), lineEnd, depth - valueDepth, isSelect);
    if (end === undefined) {
        return { name, end: offset, isEmpty: true };
    }
    // The value is on other lines only.
    return end > sql.lastIndexOf("\n", offset - 1) ? { name, end, isEmpty: false } : undefined;
}

/** Reads on from `pos` to the end of the value or of the line. `end` is what is known so far. */
function findValueEnd(
    sql: string,
    end: number | undefined,
    pos: number,
    lineEnd: number,
    depth: number,
    isSelect: boolean,
): number | undefined {
    for (pos = skipBlank(sql, pos); pos < lineEnd; pos = skipBlank(sql, pos)) {
        const token = readToken(sql, pos);
        const text = sql.slice(token.start, token.end).toLowerCase();
        if (depth === 0 && (text === "," || text === ")" || text === ";" || (isSelect && AFTER_SELECT.has(text)))) {
            break;
        }
        depth += depthChange(text);
        pos = end = token.end;
    }
    return end === undefined ? undefined : Math.min(end, lineEnd);
}

/** Reads `into dbo.t (id, name)`, or only the list, as in MERGE. `end` is the index of the token after it. */
function readColumns(
    sql: string,
    tokens: readonly Token[],
    from: number,
): { readonly columns: readonly string[]; readonly end: number } | undefined {
    const text = (i: number): string => {
        const token = tokens[i];
        return token ? sql.slice(token.start, token.end) : "";
    };
    let i = from;
    if (text(i).toLowerCase() === "top") {
        i = skipParentheses(text, i + 1, tokens.length);
    }
    if (text(i).toLowerCase() === "into") {
        i++;
    }
    while (isName(tokens[i]) || text(i) === ".") {
        // `insert into t values (`, without a column list.
        if (/^(values|select|default|exec|execute|output)$/i.test(text(i))) {
            return undefined;
        }
        if (/^with$/i.test(text(i))) {
            i = skipParentheses(text, i + 1, tokens.length);
            break;
        }
        i++;
    }
    if (text(i) !== "(") {
        return undefined;
    }
    const columns: string[] = [];
    for (i++; isName(tokens[i]); i += 2) {
        columns.push(unquote(text(i)));
        if (text(i + 1) === ")") {
            return { columns, end: i + 2 };
        }
        if (text(i + 1) !== ",") {
            return undefined;
        }
    }
    return undefined;
}

function isName(token: Token | undefined): boolean {
    return token?.kind === "word" || token?.kind === "name";
}

/** Index after the closing one that belongs to the opening one at `i`. */
function skipParentheses(text: (i: number) => string, i: number, end: number): number {
    let depth = 0;
    do {
        depth += depthChange(text(i));
        i++;
    } while (depth > 0 && i < end);
    return i;
}

function depthChange(text: string): number {
    return text === "(" ? 1 : text === ")" ? -1 : 0;
}
