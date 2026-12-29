import assert from "node:assert/strict";
import { test } from "node:test";
import { getSqlContext } from "../../src/core/sqlContext.ts";
import type { OnClause, SqlContext, TableRef } from "../../src/core/types.ts";

/** Runs on SQL where `|` marks the cursor. */
function at(marked: string): SqlContext {
    const offset = marked.indexOf("|");
    assert.ok(offset >= 0 && marked.indexOf("|", offset + 1) < 0, `needs one cursor: ${marked}`);
    return getSqlContext(marked.slice(0, offset) + marked.slice(offset + 1), offset);
}

function on(marked: string): OnClause {
    const context = at(marked);
    assert.equal(context.kind, "on", marked);
    return context as OnClause;
}

/** Shows a table as its refText, with `!` in front if it is unsupported. */
function show(tables: readonly TableRef[]): string {
    return tables.map((table) => (table.supported ? "" : "!") + table.refText).join(", ");
}

/** Checks the tables on both sides, written as "left / right". */
function assertTables(marked: string, expected: string): void {
    const { left, right } = on(marked);
    assert.equal(`${show(left)} / ${show(right)}`, expected, marked);
}

function assertOther(...examples: string[]): void {
    for (const marked of examples) {
        assert.deepEqual(at(marked), { kind: "other" }, marked);
    }
}

test("describes a simple join", () => {
    assert.deepEqual(at("select a.name from [user] as a join address b on |"), {
        kind: "on",
        left: [{ nameParts: ["user"], refText: "a", supported: true }],
        right: [{ nameParts: ["address"], refText: "b", supported: true }],
        keyword: "on",
        typed: "",
        needsSpace: false,
        followedByCondition: false,
    });
});

test("keeps names as written and unquotes the parts", () => {
    const { left, right } = on('from dbo.[odd ]] name] join "my ""schema""".[Order] on |');
    assert.deepEqual(left, [{ nameParts: ["dbo", "odd ] name"], refText: "dbo.[odd ]] name]", supported: true }]);
    assert.deepEqual(right, [
        { nameParts: ['my "schema"', "Order"], refText: '"my ""schema""".[Order]', supported: true },
    ]);
    assertTables('from t as [my a] join t "b ""x" on |', '[my a] / "b ""x"');
    assertTables("from zażółć ż join #x$@_1 on |", "ż / !#x$@_1");
    assertTables("from dbo . a join\n b\n on |", "dbo . a / b");
});

test("finds ON for every join type and hint", () => {
    const joins = [
        "join",
        "inner join",
        "LEFT JOIN",
        "left outer join",
        "right join",
        "Right Outer Join",
        "full join",
        "full outer join",
        "inner hash join",
        "left loop join",
        "left outer merge join",
        "inner remote join",
        "left\n  outer -- comment\n  /* another */ join",
    ];
    for (const join of joins) {
        assertTables(`select *\nfrom a\n${join} b\n    on |`, "a / b");
        assertTables(`select * from a x ${join} b y on x.i = y.i ${join} c on |`, "x, y / c");
    }
});

test("finds FROM in every kind of statement", () => {
    assertTables("update a set x = 1, y = 2 from t a join b on |", "a / b");
    assertTables("delete from a from t a join b on |", "a / b");
    assertTables("delete a from t a join b on |", "a / b");
    assertTables("insert into x (i, j) select * from a join b on |", "a / b");
    assertTables("create view v as select * from a join b on |", "a / b");
    assertTables("if exists (select 1 from a join b on |", "a / b");
    assertTables("select (select max(x) from (select 1 x from a join b on |", "a / b");
    assertTables("select * from o where o.id in (select id from a join b on |) and x = 1", "a / b");
    assertTables("select * from (select * from a join b on |) x", "a / b");
    assertTables("where exists (from a join b on |", "a / b");
});

test("handles subqueries inside an ON condition", () => {
    assertTables("from a join b on a.x in (select x from c join d on |", "c / d");
    assertTables("from a join b on a.x in (select x from c join d on c.i = d.i) and |", "a / b");
    assertTables("from a join b on a.x in (select x from c join d on c.i = d.i) join e on |", "a, b / e");
    assertTables("from a join b on exists (select 1 from c, d where 1 = 1) and |", "a / b");
    assertOther("from a join b on a.x in (select |", "from a join b on a.x in (select x from c where |");
});

test("CROSS JOIN and APPLY add a table but take no ON", () => {
    assertTables("from a cross join b join c on |", "a, b / c");
    assertTables("from a cross apply dbo.fn(a.x, (1)) f join c on |", "a, !f / c");
    assertTables("from a outer apply (select top 1 * from z) as f left join c on |", "a, !f / c");
    assertTables("from a join b on a.x = b.x cross apply f(1) join c on |", "a, b, !f / c");
    assertTables("from a join b cross join c on |", "a / b, c");
    assertOther("from a cross join b on |", "from a cross apply b on |", "from a outer apply b on |");
});

test("pairs ON with the most recent JOIN without one", () => {
    assertTables("from a join b on a.i = b.i join c on |", "a, b / c");
    assertTables("from a join b join c on |", "b / c");
    assertTables("from a join b join c on b.i = c.i on |", "a / b, c");
    assertTables("from a join b join c join d on c.i = d.i on b.i = c.i on |", "a / b, c, d");
    assertTables("from a join b join c on b.i = c.i on a.i = b.i join d on |", "a, b, c / d");
    assertOther("from a on |", "from a join b on a.i = b.i on |");
});

test("handles parenthesised joins", () => {
    assertTables("from a join (b join c on |", "b / c");
    assertTables("from a join (b join c on b.i = c.i) on |", "a / b, c");
    assertTables("from (a join b on a.i = b.i) join c on |", "a, b / c");
    assertTables("from ((a join b on 1 = 1) join (c join d on 1 = 1) on 1 = 1) join e on |", "a, b, c, d / e");
    assertTables("from a join (b cross join c) on |", "a / b, c");
    assertTables("from (a) join b on |", "a / b");
    assertTables("from ((select 1 x) union (select 2)) as u join b on |", "!u / b");
});

test("a comma starts a new group", () => {
    assertTables("from a, b join c on |", "b / c");
    assertTables("from a join b on a.i = b.i, c join d on |", "c / d");
    assertTables("from a x, dbo.b as y inner join c on |", "y / c");
});

test("the condition goes on through AND, OR and parentheses", () => {
    const typed = [
        "a.x = b.y and ",
        "a.x = b.y or (a.z = 1 and ",
        "(a.x = b.y) and (b.z in (1, 2, ",
        "a.x = b.y /* c */ and -- d\n ",
        "a.x = case when b.y = 1 then 2 else 3 end and ",
        "left(a.x, 3) = right(b.y, 3) and ",
        "a.x is not distinct from b.y and ",
        "a.[order] = N'where' and ",
        "a.order = b.group and order.id = ",
        "exists (",
        "trim(' ' from a.x) = ",
    ];
    for (const text of typed) {
        const context = on(`from a join b on ${text}|`);
        assert.equal(context.typed, text);
        assert.equal(`${show(context.left)} / ${show(context.right)}`, "a / b", text);
    }
});

test("the condition ends at the next clause or statement", () => {
    const ends = [
        "join ",
        "left join ",
        "left ",
        "cross apply ",
        ", ",
        "where ",
        "where",
        "group by ",
        "order by ",
        "having ",
        "union ",
        "union all select ",
        "except ",
        "intersect ",
        "option (",
        "for xml path",
        "; ",
        "\ngo\n",
        "\n  GO 5 -- twice\n",
        "\ngo",
        ") ",
        "pivot (",
        "select ",
        "insert into t ",
        "update t set ",
        "delete ",
        "merge ",
        "declare @x int ",
        "set @x = ",
        "exec p ",
        "if ",
        "else ",
        "end ",
        "create ",
        "with x as (",
        "print ",
    ];
    for (const end of ends) {
        assertOther(`from a join b on a.x = b.y ${end}|`);
    }
    assertOther("from (a join b on a.x = b.y) |", "from a join b on (a.x = b.y where |");
    assertOther("from a join b on\nwhere |", "from a join b on a.\nwhere |");
});

test("GO counts only on its own line", () => {
    assertOther("from a join b\r\ngo\r\non |", "from a join b /* go */\n go -- x\non |");
    assertTables("from go join b on |", "go / b");
    assertTables("from a join b go on |", "a / go");
    assertTables("from a join\ngo x on |", "a / x");
});

test("other uses of ON", () => {
    assertOther(
        "on |",
        "join b on |",
        "create index i on |",
        "create unique clustered index i on |",
        "set nocount on |",
        "create trigger t on |",
        "merge into t using s on |",
        "merge t as x using (select * from a join b on a.i = b.i) s on |",
        "alter table t add foreign key (x) references y (z) on |",
        // After an unfinished or unterminated FROM clause.
        "select * from a join b\nset nocount on |",
        "select * from a join\nset nocount on |",
        "select * from a join\nset identity_insert t on |",
        "select * from a join\ncreate index i on |",
        "select * from a join b on a.x = b.x\ncreate index i on |",
        "select * from a join b on a.x = b.x where 1 = 1 on |",
    );
    assertTables("merge t using (select * from a join b on |", "a / b");
});

test("words that only contain ON", () => {
    assertOther("from a join b joiners on|x", "from a join b |on ", "from a join b o|n ", "from a join b [on] |");
    assertOther("from a join b on_ |", "from a join b @on |", "from a join b 'on' |", "from a join b -- on\n|");
    assertTables("from onion join conn on |", "onion / conn");
});

test("a table is missing", () => {
    assertOther("from a join on |", "from join b on |", "from a join b join on |");
});

test("reads aliases and table hints", () => {
    assertTables("from a as x with (nolock) join b y with (index(ix), updlock) on |", "x / y");
    assertTables("from a with (nolock) as x join b with (nolock) y on |", "x / y");
    assertTables("from a (nolock) join b (nolock) y on |", "a / y");
    assertTables("from a x (nolock) join dbo.b(updlock, rowlock) on |", "x / dbo.b");
    assertTables("from a as join b on |", "a / b");
    assertTables("from a x tablesample system (10 percent) repeatable (5) join b tablesample (5 rows) y on |", "x / y");
});

test("reads FOR SYSTEM_TIME", () => {
    const periods = [
        "all",
        "as of '2020-01-01'",
        "as of @d",
        "from @a to @b",
        "between '2020' and '2021'",
        "contained in (@a, @b)",
    ];
    for (const period of periods) {
        assertTables(`from a for system_time ${period} join b for system_time ${period} as x on |`, "a / x");
    }
    assertTables("from a for system_time as of\njoin b on |", "a / b");
    assertOther("from a for xml path('') join b on |");
});

test("CTE names are unsupported within their statement", () => {
    assertTables("with c as (select 1 x) select * from C join t on |", "!C / t");
    assertTables("with c (x) as (select 1), [d e] as (select 2) select * from c join [d e] y on |", "!c / !y");
    assertTables("with c as (select 1), d as (select * from c join t on |", "!c / t");
    assertTables("with c as (select 1 union all select 1 from t join c on |", "t / !c");
    assertTables("with c as (select 1) insert into x select a, t from t join c on |", "t / !c");
    assertTables("with c as (select 1) update c set x = 1 from c join t on |", "!c / t");
    assertTables("with c as (select 1) select 1 union all select 1 from c join t on |", "!c / t");
    // With a schema it is a real table.
    assertTables("with c as (select 1) select * from dbo.c join t on |", "dbo.c / t");
    // Later statements don't see it.
    assertTables("with c as (select 1) select * from c; select * from c join t on |", "c / t");
    assertTables("with c as (select 1) select * from c\nselect * from c join t on |", "c / t");
    // The select list isn't a list of CTEs.
    assertTables("with c as (select 1) select x, t from t join y on |", "t / y");
    assertTables("with c as (select 1) select top (5) with ties * from c join t on |", "!c / t");
});

test("other sources we can't look up", () => {
    assertTables("from (select 1 x) d join (values (1), (2)) as v(x) on |", "!d / !v");
    assertTables("from #t join ##t x on |", "!#t / !x");
    assertTables("from @t x join [@t] on |", "!x / [@t]");
    assertTables("from openjson(@j) with (id int '$.id') as j join dbo.fn(1) on |", "!j / !dbo.fn");
    assertTables("from db.dbo.t join db..t on |", "!db.dbo.t / !db..t");
    assertTables("from srv.db.dbo.t x join dbo. on |", "!x / !dbo.");
    assertTables("from a cross apply a.doc.nodes('/x') n(c) join b on |", "a, !n / b");
    assert.deepEqual(on("from db..t join (select 1) on |").left[0]?.nameParts, ["db", "", "t"]);
    assert.deepEqual(on("from t join (select 1) on |").right, [{ nameParts: [], refText: "", supported: false }]);
});

test("PIVOT replaces the tables before it", () => {
    assertTables("from a pivot (sum(x) for y in ([p], [q])) as p join b on |", "!p / b");
    assertTables("from a join b unpivot (x for y in (p, q)) u on |", "a / !u");
    assertTables("from a join b on a.i = b.i pivot (max(x) for y in ([p])) p join c on |", "!p / c");
});

test("accepts reserved words as table names", () => {
    assertTables("from user as a join address b on |", "a / b");
    assertTables("from user u join order o on |", "u / o");
    assertTables("from user join order on |", "user / order");
    assertTables("from group join union on |", "group / union");
    assertTables("from dbo.order join dbo.user on |", "dbo.order / dbo.user");
    assertTables("from set s join left on |", "s / left");
    assertTables("from user join order on user.id = order.userid join group g on |", "user, order / g");
    assertOther("from a join order by b on |", "from a join where b on |", "from a join select b on |");
    assertTables("select x. from a join b on |", "a / b");
});

test("reports the keyword, typed text and missing space", () => {
    assert.equal(on("FROM a JOIN b ON |").keyword, "ON");
    assert.equal(on("from a join b On a.|").keyword, "On");
    assert.equal(on("from a join b on -- first\n  /* c */  a.x = |").typed, "a.x = ");
    assert.equal(on("from a join b on /* c */ |").typed, "");
    assert.equal(on("from a join b on a.i|").typed, "a.i");
    assert.equal(on("from a join b on(a.|").typed, "(a.");
    assert.equal(on("from a join b on|").needsSpace, true);
    assert.equal(on("from a join b on|\nwhere 1 = 1").needsSpace, true);
    assert.equal(on("from a join b on|(a.x = 1)").needsSpace, true);
    assert.equal(on("from a join b on\n|").needsSpace, false);
    assert.equal(on("from a join b on a|").needsSpace, false);
});

test("a keyword still being typed may be the start of a name", () => {
    for (const typed of ["order", "a.x = left", "a.x = b.y and group", "a.on", "a.from"]) {
        assert.equal(on(`from a join b on ${typed}|`).typed, typed);
    }
});

test("detects a condition after the cursor", () => {
    const followed = [
        "| a.x = b.y",
        "|a.x = b.y",
        "a.|x = b.y",
        "a.x|y = b.y",
        "a.x| = b.y",
        "a.x = | 'text'",
        "a.x = | [b].y",
        "| -- comment\n /* another */ a.x = b.y",
        "|(a.x = b.y)",
        "a.x = b.y | and a.z = 1",
        "| order.id = a.x",
        "| left(a.x, 2) = b.y",
        "a.x = case when 1 = 1 then 2 | end",
    ];
    for (const text of followed) {
        assert.equal(on(`from a join b on ${text}`).followedByCondition, true, text);
    }
    const notFollowed = [
        "|",
        "|   \n -- where\n /* x",
        "|;",
        "(|)",
        "|, c",
        "a.|\nwhere x = 1",
        "| group by x",
        "| order by x",
        "| union select 1",
        "| option (recompile)",
        "| join c on 1 = 1",
        "| left join c on 1 = 1",
        "| cross apply f(1)",
        "| on a.x = b.y",
        "|\ngo\nselect 1",
        "|\nselect 1",
        "|\nupdate t set x = 1",
        "|\nend",
    ];
    for (const text of notFollowed) {
        assert.equal(on(`from a join b on ${text}`).followedByCondition, false, text);
    }
});

test("nothing inside strings, comments and quoted names", () => {
    assertOther(
        "-- from a join b on |",
        "-- from a join b on |\nselect 1",
        "from a join b on -- |",
        "from a join b on /* | */",
        "from a join b on /* /* */ | */",
        "from a join b on /* |",
        "from a join b on a.x = '|",
        "from a join b on a.x = 'it''|s'",
        "from a join b on a.x = N|'x'",
        "from a join b on a.[na|me] = 1",
        "from a join b on a.[|]",
        'from a join b on a."na|me" = 1',
        "select 'from a join b on |",
        // Unclosed text runs to the end.
        "select 'x from a join b on a.i = b.i |",
        "select [x from a join b on |",
    );
    assertTables("select '--', N'it''s /*' from a /* /* */ on */ join b on |", "a / b");
    assertTables("from a -- it's\njoin b on '' = 'x'|", "a / b");
    assertTables("from a join b on /* c */|", "a / b");
});

test("an unclosed name still being typed is part of the text", () => {
    assert.equal(on("from a join b on [|").typed, "[");
    assert.equal(on("from a join b on a.[na|").typed, "a.[na");
    assert.equal(on('from a join b on a."na|').typed, 'a."na');
    // The bracket that closes it belongs to a later line.
    const context = on("from a join b on a.[na|\nwhere [x] = 1");
    assert.equal(context.typed, "a.[na");
    assert.equal(context.followedByCondition, false);
});

test("recovers from unfinished SQL before the join", () => {
    assertTables("select * from x where i in (1, 2\nselect * from a join b on |", "a / b");
    assertTables("select * from x join y on (x.i = \nselect * from a join b on |", "a / b");
    assertTables("select * from x join\nselect * from a join b on |", "a / b");
    assertTables("select max(x from y; select * from a join b on |", "a / b");
    assertTables("select 1) from a join b on |", "a / b");
    assertTables("from a join b on (a.x = b.y join c on |", "a, b / c");
    assertTables("from a left join b on a.x = join c on |", "a, b / c");
});

test("never throws, whatever the offset", () => {
    const messy = `
        with c (x) as (select 1), d as (select * from c join [t]]x] on c.x = (select max(y) from "q""r" r on
        go 5
        select a.*, N'it''s' x from user u left outer hash join order o on u.id = o.[user id] and (o.x in (1, 2)
        cross apply openjson(@j) with (id int '$.id') j pivot (sum(x) for y in ([a])) p join (b join c on ) on ,
        /* /* nested */ */ db..t for system_time as of join tablesample ))) ; merge t using s on t.i = s.i when
        matched then update set x = 1.5e3; from . . a join .b on . on on case end else zażółć 😀 \ud83d 0x1F
        update t set x = 1 from t with (nolock join #x as on a."b
        [unclosed 'string /* comment -- all`;
    for (let offset = 0; offset <= messy.length; offset++) {
        // Both with the rest of the text and as if it was being typed.
        for (const sql of [messy, messy.slice(0, offset), messy.slice(offset)]) {
            assert.doesNotThrow(() => getSqlContext(sql, offset), `offset ${offset}`);
        }
    }
    for (const offset of [-1, 1e9, NaN, Infinity]) {
        assert.doesNotThrow(() => getSqlContext("from a join b on ", offset));
    }
    assert.deepEqual(getSqlContext("", 0), { kind: "other" });
});

test("reads the database of the last USE above the cursor", () => {
    const database = (marked: string): string | undefined => at(marked).database;
    assert.equal(database("use sales\ngo\nselect * from a join b on |"), "sales");
    assert.equal(on("use sales\ngo\nselect * from a join b on |").database, "sales");
    assert.equal(database("USE [odd ]] name];\nselect |"), "odd ] name");
    assert.equal(database('use /* x */ "sales" -- y\n|'), "sales");
    assert.equal(database("use sales go\nuse hr\ngo\n|"), "hr");
    assert.equal(database("select 1 use sales select |"), "sales");
    assert.equal(database("use sales\n/* | */"), "sales");
    assert.equal(database("|use sales\ngo"), undefined);
    assert.equal(database("select |\nuse sales"), undefined);
});

test("a USE still being typed doesn't count", () => {
    for (const marked of ["use |", "use sal|", "use sales|", "use sal|es\ngo", "use [sal|es]", "use [sales|", "use\ngo\n|"]) {
        assert.equal(at(marked).database, undefined, marked);
        assert.equal(at(`use hr\ngo\n${marked}`).database, "hr", marked);
    }
});

test("other words that look like USE don't count", () => {
    for (const marked of [
        "select * from a option (use hint('x')) |",
        "select * from a option (recompile, use plan N'x') |",
        "select a.use b |",
        "select [use] sales |",
        "select 'use sales' |",
        "-- use sales\n|",
        "select @use sales |",
        "use 'sales' |",
    ]) {
        assert.equal(at(marked).database, undefined, marked);
    }
});

test("handles deep nesting", () => {
    const depth = 100_000;
    assertTables(`from ${"(".repeat(depth)}a${")".repeat(depth)} join b on ${"(".repeat(depth)}|`, "a / b");
    assertTables(`select ${"(select ".repeat(depth)} 1 from a join b on |`, "a / b");
    assert.equal(on(`from a${" join b".repeat(depth)}${" on 1 = 1".repeat(depth - 1)} on |`).right.length, depth);
});

test("is fast on a 1 MB script", () => {
    const statement = "select u.id, isnull(o.note, 'x') from dbo.[user] u join orders o on o.userid = u.id -- note\n";
    const sql = statement.repeat(Math.ceil(2 ** 20 / statement.length)) + "select * from a join b on ";
    getSqlContext(sql, sql.length);
    const start = performance.now();
    assert.equal(getSqlContext(sql, sql.length).kind, "on");
    const elapsed = performance.now() - start;
    // Normally about 20 ms. The limit is loose so that a busy machine doesn't fail the test.
    assert.ok(elapsed < 250, `took ${elapsed.toFixed(0)} ms`);
});
