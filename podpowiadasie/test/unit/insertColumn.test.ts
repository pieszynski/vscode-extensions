import assert from "node:assert/strict";
import { test } from "node:test";
import { getInsertColumn } from "../../src/core/insertColumn.ts";

/** Runs on SQL where `|` marks the cursor. For a filled value, shows the name after the line up to the value's end. */
function at(marked: string): string | undefined {
    const offset = marked.indexOf("|");
    assert.ok(offset >= 0, marked);
    const sql = marked.slice(0, offset) + marked.slice(offset + 1);
    const column = getInsertColumn(sql, offset);
    if (column?.isEmpty) {
        assert.equal(column.end, offset, marked);
    }
    return column?.isEmpty === false ? `${sql.slice(0, column.end).split("\n").at(-1)}<${column.name}>` : column?.name;
}

function check(examples: readonly (readonly [sql: string, column: string | undefined])[]): void {
    for (const [sql, column] of examples) {
        assert.equal(at(sql), column, sql);
    }
}

const INTO = "insert into [user] (id, name, [birth date])\n";

test("names the column of an empty value", () => {
    check([
        [`${INTO}values (|)`, "id"],
        [`${INTO}values (5,|)`, "name"],
        [`${INTO}values (5, |)`, "name"],
        [`${INTO}values (5, |, 7)`, "name"],
        [`${INTO}values (5, 'a', |`, "birth date"],
        [`${INTO}values (\n    5,\n    |\n)`, "name"],
        [`${INTO}VALUES (5, -- the name\n|)`, "name"],
    ]);
});

test("counts only the commas between values", () => {
    check([
        [`${INTO}values (isnull(1, 2), |)`, "name"],
        [`${INTO}values ((select max(id) from t where a in (1, 2)), |)`, "name"],
        [`${INTO}values ('a, b, (', |)`, "name"],
        [`${INTO}values (5 /* a, b */, |)`, "name"],
    ]);
});

test("starts again in each row", () => {
    check([
        [`${INTO}values (1, 'a', null), (|)`, "id"],
        [`${INTO}values (1, 'a', null),\n(2, |)`, "name"],
        [`${INTO}values (1, 'a', null), |`, undefined],
    ]);
});

test("works for a select list", () => {
    check([
        [`${INTO}select |, u.id, 7\nfrom [user] u`, "id"],
        [`${INTO}select 1, |, 7\nfrom [user] u`, "name"],
        [`${INTO}select 1, u.name, |\nfrom [user] u`, "birth date"],
        [`${INTO}select top 5 a, |`, "name"],
        [`${INTO}select f(1, 2), |`, "name"],
        [`${INTO}select 1, 2, 3 union all select 1, |`, "name"],
        [`${INTO}select 1, 2, 3 from a, |`, undefined],
        [`${INTO}select 1, 2, 3 from a order by b, |`, undefined],
        [`${INTO}select|`, undefined],
    ]);
});

test("reads every form of the target", () => {
    for (const target of [
        "insert t", "INSERT INTO dbo.t", "insert into [my db].[dbo].[t]", "insert into #t", "insert into @t",
        "insert top (5) into t", "insert into t with (tablock)", "with c as (select 1 a, 2 b) insert into t",
        "merge into t using s on t.a = s.a when not matched then insert",
    ]) {
        check([[`${target} (a, b) values (1, |)`, "b"]]);
    }
    check([[`insert into t (a, b) output inserted.a, inserted.b into @x (a, b) values (1, |)`, "b"]]);
});

test("names the column of a filled value, after the whole value", () => {
    check([
        [`${INTO}values (5|)`, "values (5<id>"],
        [`${INTO}values (|5, 'a')`, "values (5<id>"],
        [`${INTO}values (5,| 'a' , 7)`, "values (5, 'a'<name>"],
        [`${INTO}values (5, 'a|, b')`, "values (5, 'a, b'<name>"],
        [`${INTO}values (5, isnull(|'a', 'b'), 7)`, "values (5, isnull('a', 'b')<name>"],
        [`${INTO}values (isnull(|))`, "values (isnull()<id>"],
        [`${INTO}values (5, (select max(x), |min(y) from t) + 1, 7)`, "values (5, (select max(x), min(y) from t) + 1<name>"],
        [`${INTO}values (1, 'a', null), (2, 'b|', null)`, "values (1, 'a', null), (2, 'b'<name>"],
        [`${INTO}values (5, 7| -- note, more\n)`, "values (5, 7<name>"],
        [`${INTO}select 1, u.n|ame, 7 from [user] u`, "select 1, u.name<name>"],
        [`${INTO}select 1, 2, u.b| from [user] u`, "select 1, 2, u.b<birth date>"],
        [`${INTO}select 1, 2, 3 union select 4|, 5, 6`, "select 1, 2, 3 union select 4<id>"],
    ]);
});

test("stays on the line of the cursor", () => {
    check([
        [`${INTO}values (5, (select 1|\nfrom t), 7)`, "values (5, (select 1<name>"],
        [`${INTO}values (5, (select 1\nfrom |t), 7)`, "from t)<name>"],
        [`${INTO}values (5, f(1,\n|\n2))`, undefined],
        // Unfinished, so the next statement looks like part of the value.
        [`${INTO}values (5, 7|\nselect * from t`, "values (5, 7<name>"],
        [`${INTO}values (5, |\nselect * from t`, "name"],
    ]);
});

test("shows nothing where there is no value or no column for it", () => {
    check([
        [`${INTO}values (1, 2, 3, |)`, undefined],
        [`${INTO}values (1, 2, 3)|`, undefined],
        [`insert into t (id, |)`, undefined],
        [`insert into t (id, |) values (1, 2)`, undefined],
        [`insert into t values (1, |)`, undefined],
        [`insert into t (|`, undefined],
        [`select a, |`, undefined],
        [`${INTO}values (1, 2, 3)\nselect 1, |`, undefined],
        [`${INTO}select 1, 2, 3\nselect 1, |`, undefined],
        [`${INTO}values (1, 2, 3);\nselect f(|)`, undefined],
        [`${INTO}values (1, 2, 3)\ngo\nselect f(1, |)`, undefined],
        [`${INTO}values (5, -- |`, undefined],
        ["|", undefined],
    ]);
});

test("ends with its own statement", () => {
    check([
        [`${INTO}select 1, 2, 3\nreturn 0|`, undefined],
        [`${INTO}select 1, 2, 3\n|go`, undefined],
        [`${INTO}select 1, 2, 3\nend|`, undefined],
        [`${INTO}exec p\nselect 1, |`, undefined],
        [`grant insert on t to app\ncreate index ix on t (a, b)\nselect 1, |`, undefined],
        [`${INTO}select case when 1 = 1 then 2 else 3 end, |`, "name"],
        [`${INTO}select string_agg(a, ',') within group (order by a), |`, "name"],
        [`${INTO}select 1 as x, |`, "name"],
    ]);
});

test("doesn't guess the number of columns in *", () => {
    check([[`${INTO}select u.*, |\nfrom [user] u`, undefined], [`${INTO}select 2 * 3, |`, "name"]]);
});

test("never throws and is fast in a long script", () => {
    const sql = `${INTO}values (1, 'a', null), (2, |)`;
    for (let i = 0; i <= sql.length; i++) {
        getInsertColumn(sql.slice(0, i), i);
        getInsertColumn(sql, i);
    }
    const rows = `${INTO}values ${"(1, 'some name', null),\n".repeat(20_000)}`;
    const start = performance.now();
    assert.equal(getInsertColumn(`${rows}(1, `, rows.length + 4)?.name, "name");
    assert.ok(performance.now() - start < 300);
});
