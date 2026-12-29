// A small T-SQL tokenizer. It accepts any text and runs in linear time.

export interface Token {
    /** "name" is a [bracketed] or "quoted" name. A symbol is always one character. */
    readonly kind: "word" | "name" | "string" | "number" | "symbol";
    readonly start: number;
    /** Exclusive. One past the end of the text for an unclosed string or name, so a cursor at the end is inside it. */
    readonly end: number;
}

export interface Scan {
    /** Tokens that start before the offset, since the last `;` or GO line. The last one may end after the offset. */
    readonly tokens: readonly Token[];
    readonly inComment: boolean;
    /** Name in the last finished USE statement, which stays in effect after `;` and GO. */
    readonly database?: string;
}

/** Tokenizes the text before `offset`. */
export function scanUntil(sql: string, offset: number): Scan {
    let tokens: Token[] = [];
    let database: string | undefined;
    let atLineStart = true;
    let pos = 0;
    while (pos < offset) {
        const code = sql.charCodeAt(pos);
        if (classOf(code) === SPACE) {
            atLineStart ||= code === NEWLINE;
            pos++;
            continue;
        }
        const comment = commentEnd(sql, pos);
        if (comment > 0) {
            if (offset < comment) {
                return { tokens, inComment: true, database };
            }
            atLineStart ||= code === DASH;
            pos = comment;
            continue;
        }
        const token = readToken(sql, pos);
        if (code === SEMICOLON || (atLineStart && isGoLine(sql, token))) {
            tokens = [];
        } else {
            // While the cursor still touches the name, it is being typed.
            if (token.end < offset && (token.kind === "word" || token.kind === "name") && isUse(sql, tokens)) {
                database = unquote(sql.slice(token.start, token.end));
            }
            tokens.push(token);
        }
        atLineStart = false;
        pos = token.end;
    }
    return { tokens, inComment: false, database };
}

/** True if the last token is the USE of a statement, and not of a hint such as `option (use hint(...))`. */
function isUse(sql: string, tokens: readonly Token[]): boolean {
    const use = tokens.at(-1);
    if (use?.kind !== "word" || use.end - use.start !== 3 || sql.slice(use.start, use.end).toLowerCase() !== "use") {
        return false;
    }
    const before = tokens.at(-2);
    return before?.kind !== "symbol" || !"(,.".includes(sql.charAt(before.start));
}

/** Reads the token at `pos`, which must not be whitespace, a comment or the end of the text. */
export function readToken(sql: string, pos: number): Token {
    const code = sql.charCodeAt(pos);
    if (code === BRACKET) {
        return { kind: "name", start: pos, end: quotedEnd(sql, pos + 1, "]") };
    }
    if (code === DOUBLE_QUOTE) {
        return { kind: "name", start: pos, end: quotedEnd(sql, pos + 1, '"') };
    }
    if (code === QUOTE) {
        return { kind: "string", start: pos, end: quotedEnd(sql, pos + 1, "'") };
    }
    if ((code === UPPER_N || code === LOWER_N) && sql.charCodeAt(pos + 1) === QUOTE) {
        return { kind: "string", start: pos, end: quotedEnd(sql, pos + 2, "'") };
    }
    if (classOf(code) !== WORD) {
        return { kind: "symbol", start: pos, end: pos + 1 };
    }
    const isNumber = isDigit(code);
    let end = pos + 1;
    while (end < sql.length && (isWordAt(sql, end) || (isNumber && sql.charCodeAt(end) === DOT))) {
        end++;
    }
    return { kind: isNumber ? "number" : "word", start: pos, end };
}

/** Position of the first token at or after `pos`, or at least the text length if there is none. */
export function skipBlank(sql: string, pos: number): number {
    while (pos < sql.length) {
        if (classOf(sql.charCodeAt(pos)) === SPACE) {
            pos++;
            continue;
        }
        const comment = commentEnd(sql, pos);
        if (comment === 0) {
            break;
        }
        pos = comment;
    }
    return pos;
}

/** True if the character at `pos` can be part of an unquoted name. */
export function isWordAt(sql: string, pos: number): boolean {
    return pos >= 0 && pos < sql.length && classOf(sql.charCodeAt(pos)) === WORD;
}

/** The name a word or a closed quoted name stands for. */
export function unquote(text: string): string {
    if (text.startsWith("[")) {
        return text.slice(1, -1).replaceAll("]]", "]");
    }
    if (text.startsWith('"')) {
        return text.slice(1, -1).replaceAll('""', '"');
    }
    return text;
}

/** End of the comment that starts at `pos`, one past the end of the text if it is unclosed, or 0 if there is none. */
function commentEnd(sql: string, pos: number): number {
    const code = sql.charCodeAt(pos);
    const next = sql.charCodeAt(pos + 1);
    if (code === DASH && next === DASH) {
        const newline = sql.indexOf("\n", pos);
        return newline < 0 ? sql.length + 1 : newline + 1;
    }
    if (code !== SLASH || next !== STAR) {
        return 0;
    }
    let depth = 1;
    let end = pos + 2;
    while (end < sql.length) {
        const first = sql.charCodeAt(end);
        if (first === STAR && sql.charCodeAt(end + 1) === SLASH) {
            end += 2;
            depth--;
            if (depth === 0) {
                return end;
            }
        } else if (first === SLASH && sql.charCodeAt(end + 1) === STAR) {
            end += 2;
            depth++;
        } else {
            end++;
        }
    }
    return sql.length + 1;
}

/** End of quoted text whose content starts at `pos`. A doubled closing character is part of the content. */
function quotedEnd(sql: string, pos: number, close: string): number {
    for (;;) {
        const end = sql.indexOf(close, pos);
        if (end < 0) {
            return sql.length + 1;
        }
        if (sql[end + 1] !== close) {
            return end + 1;
        }
        pos = end + 2;
    }
}

/** True if the token, which starts a line, is a GO with nothing after it but a count or a comment. */
function isGoLine(sql: string, token: Token): boolean {
    if (token.end - token.start !== 2 || sql.slice(token.start, token.end).toLowerCase() !== "go") {
        return false;
    }
    let pos = skipSpacesInLine(sql, token.end);
    while (isDigit(sql.charCodeAt(pos))) {
        pos++;
    }
    pos = skipSpacesInLine(sql, pos);
    return pos >= sql.length || sql.charCodeAt(pos) === NEWLINE || sql.startsWith("--", pos);
}

function skipSpacesInLine(sql: string, pos: number): number {
    while (pos < sql.length && sql.charCodeAt(pos) !== NEWLINE && classOf(sql.charCodeAt(pos)) === SPACE) {
        pos++;
    }
    return pos;
}

function isDigit(code: number): boolean {
    return code >= 48 && code <= 57;
}

const NEWLINE = 10;
const DOUBLE_QUOTE = 34;
const QUOTE = 39;
const STAR = 42;
const DASH = 45;
const DOT = 46;
const SLASH = 47;
const SEMICOLON = 59;
const UPPER_N = 78;
const BRACKET = 91;
const LOWER_N = 110;

const SPACE = 1;
const WORD = 2;
const SYMBOL = 3;

// Class of each UTF-16 code unit, filled in on first use. 0 means not known yet.
const classes = new Uint8Array(65536);

function classOf(code: number): number {
    return classes[code] || classify(code);
}

function classify(code: number): number {
    const char = String.fromCharCode(code);
    const isSurrogate = code >= 0xd800 && code <= 0xdfff;
    const result = /\s/.test(char) ? SPACE : isSurrogate || /[\p{L}\p{M}\p{N}_@#$]/u.test(char) ? WORD : SYMBOL;
    classes[code] = result;
    return result;
}
