import { isWordAt, readToken, scanUntil, skipBlank, unquote } from "./tokenizer.ts";
import type { Scan, Token } from "./tokenizer.ts";
import type { SqlContext, TableRef } from "./types.ts";

/** Describes the SQL around the cursor. `offset` is a UTF-16 index into `sql`. Never throws, whatever the input. */
export function getSqlContext(sql: string, offset: number): SqlContext {
    offset = Math.max(0, Math.min(offset, sql.length));
    const scan = scanUntil(sql, offset);
    const clause = readClause(sql, scan, offset);
    return scan.database === undefined ? clause : { ...clause, database: scan.database };
}

function readClause(sql: string, { tokens, inComment }: Scan, offset: number): SqlContext {
    const last = tokens.at(-1);
    if (inComment || last === undefined || isInsideQuotes(sql, last, offset)) {
        return { kind: "other" };
    }
    const parser = new Parser(sql, tokens, offset);
    parser.run();
    return parser.result();
}

/** True if the cursor is inside a string or a finished quoted name. A name still being typed doesn't count. */
function isInsideQuotes(sql: string, token: Token, offset: number): boolean {
    if (token.end <= offset) {
        return false;
    }
    if (token.kind === "name") {
        // Names don't span lines in practice. If the closing quote is on a later line, it belongs to another name.
        const newline = sql.indexOf("\n", offset);
        return token.end <= sql.length && (newline < 0 || newline >= token.end);
    }
    return token.kind === "string";
}

type State =
    /** Nothing we care about, e.g. a select list, WHERE or another statement. */
    | "none"
    /** After WITH, or after a comma between CTEs. */
    | "cteName"
    | "cteBody"
    /** A table source must come next. */
    | "source"
    /** After a table source: alias, hints, JOIN, ON or a comma. */
    | "afterSource"
    /** In a join condition. */
    | "on"
    /** In parentheses inside a join condition. */
    | "condition";

/** A table source, as token indexes. Turned into a TableRef only if it ends up in the result. */
interface Source {
    /** First and last token of the name, or -1 if it has none. */
    readonly first: number;
    readonly last: number;
    /** False for subqueries, function calls and PIVOT results. */
    readonly isTable: boolean;
    /** Token of the alias, or -1. */
    alias: number;
}

/** One level of parentheses. The first frame is the text outside all of them. */
interface Frame {
    /** "join" is a parenthesised join in a FROM clause, "paren" is anything else that isn't a query. */
    kind: "query" | "join" | "paren";
    state: State;
    /** True if the parentheses are where a table source was expected. */
    readonly isSource: boolean;
    /** Sizes of `tables` and `operands` when the frame was opened. */
    readonly firstTable: number;
    readonly firstOperand: number;
    /** The source that an alias would belong to. */
    source: Source | undefined;
    /** Token index of the current ON, and where its left and right tables start in `tables`. */
    on: number;
    left: number;
    right: number;
    /** Number of open CASE expressions in the condition. */
    caseDepth: number;
}

/**
 * Reads tokens up to the cursor and tracks only what join conditions need.
 *
 * `tables` holds the sources of the current FROM clause of every open frame, and `operands` holds the positions in
 * `tables` where each join operand starts. JOIN opens an operand, and ON merges the last two. So the right side of an
 * ON is always the last operand and the left side is the one before it, however the joins are nested.
 */
class Parser {
    private readonly sql: string;
    private readonly tokens: readonly Token[];
    private readonly offset: number;

    private readonly tables: Source[] = [];
    private readonly operands: number[] = [];
    private readonly frames: Frame[] = [];
    private frame: Frame;

    /** CTE names of the current statement in lower case. */
    private readonly ctes = new Set<string>();
    /** SELECT, INSERT etc. of the current statement, or empty before it. */
    private verb = "";

    constructor(sql: string, tokens: readonly Token[], offset: number) {
        this.sql = sql;
        this.tokens = tokens;
        this.offset = offset;
        this.frame = this.openFrame("query", "none", false);
    }

    run(): void {
        // Each step returns the last token it used.
        for (let i = 0; i < this.tokens.length; i++) {
            i = this.step(i);
        }
    }

    result(): SqlContext {
        const { sql, offset } = this;
        let depth = this.frames.length - 1;
        while (this.frames[depth]?.state === "condition") {
            depth--;
        }
        const frame = this.frames[depth];
        const on = this.tokens[frame?.on ?? -1];
        if (frame?.state !== "on" || on === undefined || on.end > offset) {
            return { kind: "other" };
        }
        const left = this.tables.slice(frame.left, frame.right).map((source) => this.toTableRef(source));
        const right = this.tables.slice(frame.right).map((source) => this.toTableRef(source));
        if (left.length === 0 || right.length === 0) {
            // A table is still missing, as in `from a join on `.
            return { kind: "other" };
        }
        const first = this.tokens[frame.on + 1];
        return {
            kind: "on",
            left,
            right,
            keyword: sql.slice(on.start, on.end),
            typed: first ? sql.slice(first.start, offset) : "",
            needsSpace: on.end === offset,
            followedByCondition: isFollowedByCondition(sql, offset, this.frame.caseDepth > 0),
        };
    }

    private step(i: number): number {
        const { frame } = this;
        switch (this.symbol(i)) {
            case "":
                break;
            case "(":
                this.openParen(i);
                return i;
            case ")":
                this.closeParen();
                return i;
            case ",":
                this.comma();
                return i;
            default:
                return i;
        }
        if (this.isName(i)) {
            if (frame.state === "source" && (this.symbol(i + 1) === "." || !this.continuesSyntax(i))) {
                return this.readSource(i);
            }
            if (frame.state === "cteName" && !this.continuesSyntax(i)) {
                this.ctes.add(unquote(this.text(i)).toLowerCase());
                frame.state = "cteBody";
                return i;
            }
        }
        if (frame.state === "afterSource" && this.tokens[i]?.kind === "name") {
            this.setAlias(i);
            return i;
        }
        const word = this.word(i);
        const isInFrom = frame.state === "afterSource" || frame.state === "on" || frame.state === "condition";
        if (word === "" || (!isInFrom && !CONDITION_ENDS.has(word)) || this.isPartOfName(i)) {
            return i;
        }
        if (frame.state === "afterSource") {
            return this.wordAfterSource(i, word);
        }
        if (frame.state === "on" || frame.state === "condition") {
            return this.wordInCondition(i, word);
        }
        return this.keyword(i, word);
    }

    private wordAfterSource(i: number, word: string): number {
        switch (word) {
            case "as":
                if (this.isName(i + 1) && !this.continuesSyntax(i + 1)) {
                    this.setAlias(i + 1);
                    return i + 1;
                }
                return i;
            case "with":
                // Table hints, or the columns of OPENJSON.
                return this.symbol(i + 1) === "(" ? i : this.keyword(i, word);
            case "for":
                return this.word(i + 1) === "system_time" ? this.skipSystemTime(i + 1) : this.keyword(i, word);
            case "tablesample":
                return this.word(i + 1) === "system" ? i + 1 : i;
            case "repeatable":
                if (this.symbol(i + 1) === "(") {
                    return i;
                }
                break;
        }
        if (CONDITION_ENDS.has(word)) {
            return this.keyword(i, word);
        }
        this.setAlias(i);
        return i;
    }

    private wordInCondition(i: number, word: string): number {
        const { frame } = this;
        if (word === "case") {
            frame.caseDepth++;
            return i;
        }
        if (frame.caseDepth > 0 && (word === "end" || word === "else")) {
            frame.caseDepth -= word === "end" ? 1 : 0;
            return i;
        }
        if ((word === "left" || word === "right") && this.symbol(i + 1) === "(") {
            // The string functions, not a join.
            return i;
        }
        // `on order` may be the start of `on orders.id`, so it isn't a keyword until the cursor has moved on.
        const isBeingTyped = this.tokens[i]?.end === this.offset && this.expectsOperand(i);
        return isBeingTyped ? i : this.keyword(i, word);
    }

    private keyword(i: number, word: string): number {
        if (!CONDITION_ENDS.has(word)) {
            return i;
        }
        switch (word) {
            case "select":
            case "insert":
            case "update":
            case "delete":
            case "merge":
                this.startVerb(i, word);
                return i;
            case "from":
                this.startFrom(i);
                return i;
            case "with":
                this.startWith(i);
                return i;
            case "on":
                this.startOn(i);
                return i;
            case "pivot":
            case "unpivot":
                this.startPivot();
                return i;
        }
        return JOIN_STARTS.has(word) ? this.startJoin(i) : (this.endClause(), i);
    }

    private startVerb(i: number, word: string): void {
        this.endClause();
        this.frame.kind = "query";
        if (this.frames.length > 1) {
            return;
        }
        // CTEs belong to one statement. Drop them unless this word continues it.
        const before = this.word(i - 1);
        const continues =
            this.verb === "" ||
            before === "then" ||
            (word === "select" && (this.verb === "insert" || SET_OPERATORS.has(before) || before === "all"));
        if (!continues) {
            this.ctes.clear();
        }
        if (before !== "then") {
            this.verb = word;
        }
    }

    private startFrom(i: number): void {
        const { frame } = this;
        const before = this.word(i - 2);
        if (this.word(i - 1) === "distinct" && (before === "is" || before === "not")) {
            // The operator IS [NOT] DISTINCT FROM.
            return;
        }
        if (frame.kind !== "query") {
            if (this.symbol(i - 1) !== "(") {
                // For example trim('x' from name).
                return;
            }
            // A subquery whose SELECT isn't written yet.
            frame.kind = "query";
        }
        this.startGroup();
    }

    private startWith(i: number): void {
        const isCte =
            this.isName(i + 1) &&
            (this.symbol(i + 2) === "(" || (this.word(i + 2) === "as" && this.symbol(i + 3) === "("));
        this.endClause();
        if (isCte) {
            this.ctes.clear();
            this.verb = "";
            this.frame.state = "cteName";
        }
    }

    private startJoin(i: number): number {
        const join = this.matchJoin(i);
        if (join === undefined) {
            // An unfinished join such as `left `. Ends a condition, but JOIN may still follow.
            if (this.frame.state === "on") {
                this.frame.state = "afterSource";
                this.frame.source = undefined;
            } else if (this.frame.state === "condition") {
                this.frame.state = "none";
            }
            return i;
        }
        // A join can't be directly inside an expression, so a closing parenthesis is missing.
        while (this.frame.state === "condition") {
            this.closeParen();
        }
        const { frame } = this;
        if (frame.state === "source" || frame.state === "afterSource" || frame.state === "on") {
            if (join.takesOn) {
                this.operands.push(this.tables.length);
            }
            frame.state = "source";
        }
        return join.last;
    }

    private startOn(i: number): void {
        const { frame } = this;
        const inFrom = frame.state === "source" || frame.state === "afterSource" || frame.state === "on";
        if (!inFrom || this.operands.length - frame.firstOperand < 2) {
            this.endClause();
            return;
        }
        frame.right = this.operands.pop() ?? 0;
        frame.left = this.operands.at(-1) ?? 0;
        frame.on = i;
        frame.caseDepth = 0;
        frame.state = "on";
    }

    /** PIVOT replaces everything on its left, up to the last open JOIN, with one new source. */
    private startPivot(): void {
        const { frame } = this;
        if (frame.state !== "afterSource" && frame.state !== "on") {
            this.endClause();
            return;
        }
        this.tables.length = this.operands.at(-1) ?? 0;
        this.addSource({ first: -1, last: -1, isTable: false, alias: -1 });
    }

    /** Starts a FROM clause, or the part of one after a comma. */
    private startGroup(): void {
        const { frame } = this;
        this.tables.length = frame.firstTable;
        this.operands.length = frame.firstOperand;
        this.operands.push(frame.firstTable);
        frame.state = "source";
    }

    private endClause(): void {
        this.frame.state = "none";
        if (this.frame.kind === "join") {
            // Not a parenthesised join after all, e.g. `((select 1) union (select 2))`.
            this.frame.kind = "query";
        }
    }

    private comma(): void {
        const { frame } = this;
        if (frame.state === "cteBody") {
            frame.state = "cteName";
        } else if (frame.state === "source" || frame.state === "afterSource" || frame.state === "on") {
            this.startGroup();
        }
    }

    private openParen(i: number): void {
        const { frame } = this;
        if (frame.state === "source") {
            frame.state = "afterSource";
            frame.source = undefined;
            if (QUERY_STARTS.has(this.word(i + 1))) {
                this.openFrame("query", "none", true);
            } else {
                this.openFrame("join", "source", true);
                this.operands.push(this.tables.length);
            }
        } else {
            const isCondition = frame.state === "on" || frame.state === "condition";
            this.openFrame("paren", isCondition ? "condition" : "none", false);
        }
    }

    private openFrame(kind: Frame["kind"], state: State, isSource: boolean): Frame {
        this.frame = {
            kind,
            state,
            isSource,
            firstTable: this.tables.length,
            firstOperand: this.operands.length,
            source: undefined,
            on: -1,
            left: 0,
            right: 0,
            caseDepth: 0,
        };
        this.frames.push(this.frame);
        return this.frame;
    }

    private closeParen(): void {
        const closed = this.frame;
        const parent = this.frames.at(-2);
        if (parent === undefined) {
            // A stray parenthesis ends whatever was open.
            closed.state = "none";
            return;
        }
        this.frames.pop();
        this.frame = parent;
        if (closed.kind === "paren") {
            return;
        }
        this.operands.length = closed.firstOperand;
        if (closed.kind === "join" && this.tables.length > closed.firstTable) {
            // The tables of a parenthesised join stay, as part of the parent's current operand.
            return;
        }
        this.tables.length = closed.firstTable;
        if (closed.isSource) {
            this.addSource({ first: -1, last: -1, isTable: false, alias: -1 });
        }
    }

    private addSource(source: Source): void {
        this.tables.push(source);
        this.frame.source = source;
        this.frame.state = "afterSource";
    }

    /** Reads a table or function name and returns its last token. */
    private readSource(first: number): number {
        let last = first;
        while (this.symbol(last + 1) === ".") {
            last++;
            if (this.isName(last + 1) && this.isPartOfName(last + 1)) {
                last++;
            }
        }
        const isCall = this.symbol(last + 1) === "(" && !this.isHint(last + 2);
        this.addSource({ first, last, isTable: !isCall, alias: -1 });
        return last;
    }

    private setAlias(i: number): void {
        const { source } = this.frame;
        if (source !== undefined && source.alias < 0) {
            source.alias = i;
        }
    }

    /** Skips the rest of FOR SYSTEM_TIME, given the position of SYSTEM_TIME, and returns the last token of it. */
    private skipSystemTime(i: number): number {
        const length = SYSTEM_TIME_LENGTHS.get(this.word(i + 1)) ?? 0;
        let last = i + Math.min(length, 1);
        while (last < i + length && !this.continuesSyntax(last + 1)) {
            last++;
        }
        return last;
    }

    private toTableRef(source: Source): TableRef {
        const nameParts: string[] = [];
        if (source.first >= 0) {
            let afterDot = true;
            for (let i = source.first; i <= source.last; i++) {
                const isDot = this.symbol(i) === ".";
                if (!isDot) {
                    nameParts.push(unquote(this.text(i)));
                } else if (afterDot) {
                    nameParts.push("");
                }
                afterDot = isDot;
            }
            if (afterDot) {
                nameParts.push("");
            }
        }
        const nameStart = this.tokens[source.first]?.start ?? 0;
        const nameEnd = this.tokens[source.last]?.end ?? 0;
        return {
            nameParts,
            refText: source.alias >= 0 ? this.text(source.alias) : this.sql.slice(nameStart, nameEnd),
            supported: source.isTable && this.isPlainName(source, nameParts),
        };
    }

    /** False for CTEs, temp tables, table variables, other databases and incomplete names. */
    private isPlainName(source: Source, nameParts: readonly string[]): boolean {
        return (
            nameParts.length <= 2 &&
            !nameParts.includes("") &&
            !nameParts.at(-1)?.startsWith("#") &&
            !this.text(source.first).startsWith("@") &&
            !(nameParts.length === 1 && this.ctes.has((nameParts[0] ?? "").toLowerCase()))
        );
    }

    /** Matches a whole join operator such as `left outer hash join` or `cross apply`. */
    private matchJoin(i: number): { last: number; takesOn: boolean } | undefined {
        const first = this.word(i);
        if (first === "join") {
            return { last: i, takesOn: true };
        }
        if (!JOIN_STARTS.has(first)) {
            return undefined;
        }
        let last = i + 1;
        if ((first === "cross" || first === "outer") && this.word(last) === "apply") {
            return { last, takesOn: false };
        }
        if (this.word(last) === "outer") {
            last++;
        }
        if (JOIN_HINTS.has(this.word(last))) {
            last++;
        }
        return this.word(last) === "join" ? { last, takesOn: first !== "cross" } : undefined;
    }

    /**
     * Where a name is expected, tells whether the word is part of the syntax instead. Users often write reserved
     * words as names without brackets, so this is true only when it is clear.
     */
    private continuesSyntax(i: number): boolean {
        const word = this.word(i);
        if (NEVER_NAMES.has(word)) {
            return true;
        }
        const next = this.word(i + 1);
        if (word === "order" || word === "group") {
            return next === "by";
        }
        if (SET_OPERATORS.has(word)) {
            return next === "all" || next === "select" || this.symbol(i + 1) === "(";
        }
        if (word === "set") {
            return next.startsWith("@") || SET_OPTION.test(next);
        }
        return this.matchJoin(i) !== undefined;
    }

    /** True for a word next to a dot, such as `order` in `a.order` or `order.id`. */
    private isPartOfName(i: number): boolean {
        if (this.symbol(i + 1) === ".") {
            return true;
        }
        if (this.symbol(i - 1) !== ".") {
            return false;
        }
        // In `on a. where` the column is missing.
        return this.tokens[i - 1]?.end === this.tokens[i]?.start || !this.continuesSyntax(i);
    }

    /** True if a value should come at this position in a condition. */
    private expectsOperand(i: number): boolean {
        const symbol = this.symbol(i - 1);
        return symbol === "" ? OPERAND_FOLLOWS.has(this.word(i - 1)) : symbol !== ")";
    }

    /** Old style hints without WITH, as in `t (nolock)`. Takes the position after the parenthesis. */
    private isHint(i: number): boolean {
        return TABLE_HINTS.has(this.word(i)) && this.symbol(i + 1) !== ".";
    }

    private isName(i: number): boolean {
        const kind = this.tokens[i]?.kind;
        return kind === "word" || kind === "name";
    }

    private text(i: number): string {
        const token = this.tokens[i];
        return token ? this.sql.slice(token.start, token.end) : "";
    }

    /** The word in lower case, or empty if the token isn't an unquoted word. */
    private word(i: number): string {
        const token = this.tokens[i];
        return token?.kind === "word" ? this.sql.slice(token.start, token.end).toLowerCase() : "";
    }

    /** The symbol, or empty if the token isn't one. */
    private symbol(i: number): string {
        const token = this.tokens[i];
        return token?.kind === "symbol" ? this.sql.charAt(token.start) : "";
    }
}

function isFollowedByCondition(sql: string, offset: number, inCase: boolean): boolean {
    if (isWordAt(sql, offset) && (isWordAt(sql, offset - 1) || sql[offset - 1] === ".")) {
        return true;
    }
    const start = skipBlank(sql, offset);
    if (start >= sql.length) {
        return false;
    }
    const token = readToken(sql, start);
    if (token.kind === "symbol") {
        return !";),".includes(sql.charAt(start));
    }
    if (token.kind !== "word") {
        return true;
    }
    const word = sql.slice(token.start, token.end).toLowerCase();
    const after = sql[skipBlank(sql, token.end)];
    const isOperand = after === "." || (after === "(" && (word === "left" || word === "right"));
    const isInCase = inCase && (word === "end" || word === "else");
    return isOperand || isInCase || !(word === "go" || CONDITION_ENDS.has(word));
}

const JOIN_STARTS = new Set(["join", "inner", "left", "right", "full", "cross", "outer"]);
const JOIN_HINTS = new Set(["loop", "hash", "merge", "remote"]);
const SET_OPERATORS = new Set(["union", "except", "intersect"]);
const QUERY_STARTS = new Set(["select", "values", "with", "insert", "update", "delete", "merge"]);

/** Words that start a statement, or a part of one such as ELSE. */
export const STATEMENT_STARTS = [
    ...["select", "insert", "update", "delete", "merge", "with", "truncate", "bulk"],
    ...["declare", "set", "if", "else", "while", "begin", "end", "break", "continue", "return", "goto", "waitfor"],
    ...["exec", "execute", "print", "raiserror", "create", "alter", "drop", "use", "grant", "deny", "revoke"],
    ...["open", "fetch", "close", "deallocate", "commit", "rollback", "save", "backup", "restore", "dbcc", "kill"],
];

/** Words that can't be part of a condition. They can't be an alias without brackets either. */
const CONDITION_ENDS = new Set([
    ...JOIN_STARTS,
    ...SET_OPERATORS,
    ...["on", "from", "where", "group", "order", "having", "option", "for", "into", "pivot", "unpivot"],
    ...STATEMENT_STARTS,
]);

/** Words that are syntax even where a table name is expected. */
const NEVER_NAMES = new Set([
    ...["select", "from", "where", "join", "on", "as", "with", "having"],
    ...["create", "alter", "drop", "declare", "insert", "truncate", "exec", "execute"],
]);

/** Options of the SET statement that end in ON or OFF. */
const SET_OPTION =
    /^(ansi_|arith|concat_null|cursor_close|fmtonly|forceplan|identity_insert|implicit_|no(count|exec)|numeric_round|parseonly|quoted_|remote_proc|showplan_|statistics|xact_abort)/;

const OPERAND_FOLLOWS = new Set(["on", "and", "or", "not", "like", "between", "case", "when", "then", "else"]);

const TABLE_HINTS = new Set([
    ...["nolock", "readuncommitted", "readcommitted", "readcommittedlock", "repeatableread", "serializable"],
    ...["holdlock", "updlock", "xlock", "rowlock", "paglock", "tablock", "tablockx", "readpast", "nowait", "snapshot"],
    ...["index", "forceseek", "forcescan", "noexpand", "fastfirstrow", "keepidentity", "keepdefaults"],
]);

/** Number of tokens after SYSTEM_TIME, by the first of them. CONTAINED IN is followed by parentheses. */
const SYSTEM_TIME_LENGTHS = new Map([
    ["all", 1],
    ["contained", 2],
    ["as", 3],
    ["from", 4],
    ["between", 4],
]);
