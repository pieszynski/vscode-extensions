import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeName, quoteIdentifier, quoteReference } from "../../src/core/identifiers.ts";

test("leaves regular identifiers alone", () => {
    for (const name of ["id", "UserId", "user_id", "_id", "a1", "a@b", "a#b", "a$b", "zażółć", "Имя", "名前"]) {
        assert.equal(quoteIdentifier(name), name);
    }
});

test("puts brackets around names that are not regular identifiers", () => {
    for (const name of ["user id", "user-id", "1st", "$price", "#temp", "@var", "a.b", " id", "id ", "a\nb", "a\"b", ""]) {
        assert.equal(quoteIdentifier(name), `[${name}]`);
    }
});

test("puts brackets around supplementary characters, which T-SQL does not allow without them", () => {
    assert.equal(quoteIdentifier("\u{20000}"), "[\u{20000}]");
});

test("escapes closing brackets only", () => {
    assert.equal(quoteIdentifier("a]b"), "[a]]b]");
    assert.equal(quoteIdentifier("a[b"), "[a[b]");
    assert.equal(quoteIdentifier("]]"), "[]]]]]");
});

test("puts brackets around reserved words in any case and keeps the case", () => {
    assert.equal(quoteIdentifier("user"), "[user]");
    assert.equal(quoteIdentifier("User"), "[User]");
    // First and last words of the list, and some from the middle.
    for (const name of ["ADD", "ORDER", "KEY", "PLAN", "FILE", "PERCENT", "CURRENT_USER", "TRY_CONVERT", "WRITETEXT"]) {
        assert.equal(quoteIdentifier(name), `[${name}]`);
    }
});

test("leaves words alone that are keywords but not reserved", () => {
    for (const name of ["name", "type", "status", "date", "value", "int", "label", "within", "constructor", "__proto__"]) {
        assert.equal(quoteIdentifier(name), name);
    }
});

test("ignores case and underscores when comparing names", () => {
    assert.equal(normalizeName("User_Id"), "userid");
    assert.equal(normalizeName("__USER__ID"), "userid");
    assert.equal(normalizeName("user id"), "user id");
});

test("adds brackets to a table reference only for reserved words written without them", () => {
    const cases = [
        ["a", "a"], ["address", "address"], ["dbo.address", "dbo.address"], ["user", "[user]"], ["dbo.user", "dbo.[user]"],
        ["[user]", "[user]"], ["dbo.[user]", "dbo.[user]"], ["dbo . [user]", "dbo . [user]"], ['"user"', '"user"'],
        ["[my.table]", "[my.table]"], ["zamówienie", "zamówienie"],
    ];
    for (const [written = "", expected] of cases) {
        assert.equal(quoteReference(written), expected);
    }
});
