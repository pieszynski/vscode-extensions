// Acceptance tests written from PRD.md (sections 4, 5.1 to 5.3 and 7), not from the implementation.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createJoinCompletion } from "../../src/core/joinCompletion.ts";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import { suggest } from "../../src/core/suggest.ts";
import type { DatabaseSchema } from "../../src/core/types.ts";
import { database, foreignKey, table, withAddressKey, withoutAddressKey } from "./fixtures.ts";

interface Options {
    readonly schema?: DatabaseSchema;
    readonly nameMatching?: boolean;
}

/** `|` in the SQL marks the cursor. The expected texts are what gets inserted there, best first. */
type Case = readonly [name: string, sql: string, expected: readonly string[]];

function suggestAt(markedSql: string, { schema = withoutAddressKey, nameMatching = true }: Options = {}): string[] {
    const [before, after, ...rest] = markedSql.split("|");
    assert.ok(before !== undefined && after !== undefined && rest.length === 0, "the SQL needs exactly one cursor");
    const index = createSchemaIndex(schema);
    return suggest(before + after, before.length, () => index, [createJoinCompletion({ nameMatching })]);
}

function check(area: string, cases: readonly Case[], options: Options = {}): void {
    describe(area, () => {
        for (const [name, sql, expected] of cases) {
            test(name, () => assert.deepEqual(suggestAt(sql, options), expected));
        }
    });
}

const nothing: readonly string[] = [];
const userAddress = ["a.id = b.userid"];
const userOrders = ["u.id = o.created_by", "u.id = o.updated_by"];

// PRD section 7, acceptance examples

const userJoinAddress = "from [user] as a join address b on |";

check("acceptance, address has a foreign key", [
    ["aliases", userJoinAddress, userAddress],
    ["no aliases", "from [user] join address on |", ["[user].id = address.userid"]],
], { schema: withAddressKey });

check("acceptance, address has a foreign key and name matching is off", [
    ["aliases", userJoinAddress, userAddress],
], { schema: withAddressKey, nameMatching: false });

check("acceptance, address has no foreign key", [
    ["aliases", userJoinAddress, userAddress],
    ["no aliases", "from [user] join address on |", ["[user].id = address.userid"]],
    ["two foreign keys to the same table", "from [user] u join orders o on |", userOrders],
    ["unrelated tables", "from address a join orders o on |", nothing],
    ["line comment", "-- join address b on |", nothing],
]);

check("acceptance, address has no foreign key and name matching is off", [
    ["aliases", userJoinAddress, nothing],
], { nameMatching: false });

// PRD section 4, in the first version

check("join types", [
    ...[
        "join", "inner join", "left join", "left outer join", "right join", "right outer join", "full join",
        "full outer join", "inner hash join", "left loop join", "inner merge join",
    ].map((join): Case => [join, `select * from [user] a ${join} address b on |`, userAddress]),
    ["cross join takes no ON", "select * from [user] a cross join address b on |", nothing],
    [
        "join after a cross join",
        "select * from [user] u cross join address b join orders o on |",
        userOrders,
    ],
]);

check("statements", [
    ["select", "select a.name, b.street from [user] a join address b on |", userAddress],
    ["update", "update b set street = '' from [user] a join address b on |", userAddress],
    ["update by table name", "update address set street = '' from [user] a join address b on |", userAddress],
    ["delete", "delete b from [user] a join address b on |", userAddress],
    ["delete with two FROMs", "delete from b from [user] a join address b on |", userAddress],
    ["insert from select", "insert into phone (id) select a.id from [user] a join address b on |", userAddress],
    [
        "inside a procedure",
        "create procedure p as\nbegin\n    select * from [user] a join address b on |\nend",
        userAddress,
    ],
    ["inside IF EXISTS", "if exists (select 1 from [user] a join address b on |) print 'x'", userAddress],
]);

check("ways to write a table", [
    ["AS alias", "from [user] as a join address as b on |", userAddress],
    ["alias on the first table only", "from [user] a join address on |", ["a.id = address.userid"]],
    ["alias on the second table only", "from [user] join address b on |", ["[user].id = b.userid"]],
    ["schema and alias", "from dbo.[user] a join dbo.address b on |", userAddress],
    ["schema, brackets and alias", "from [dbo].[user] a join [dbo].[address] b on |", userAddress],
    ["schema, no alias", "from dbo.[user] join dbo.address on |", ["dbo.[user].id = dbo.address.userid"]],
    ["brackets that aren't needed, no alias", "from [user] join [address] on |", ["[user].id = [address].userid"]],
    ["reserved word without brackets", "from user as a join address b on |", userAddress],
    ["alias in brackets", "from [user] [the user] join address b on |", ["[the user].id = b.userid"]],
    ["alias that is another table's name", "from orders address join [user] u on |", [
        "address.created_by = u.id",
        "address.updated_by = u.id",
    ]],
    ["another schema", "from [user] u join [my sales].[invoice item] i on |", ["u.id = i.[user id]"]],
    ["another schema, not written", "from [user] u join [invoice item] i on |", nothing],
    ["unknown table", "from [user] a join missing b on |", nothing],
]);

check("same table name in two schemas", [
    ["default schema", "from [user] a join address b on |", ["a.id = b.userid"]],
    ["other schema", "from [user] a join archive.address b on |", ["a.id = b.owner_id"]],
], {
    schema: database(
        [
            table("user", "id* int"),
            table("archive.address", "id* int, owner_id int"),
            table("address", "id* int, userid int"),
        ],
        [foreignKey("archive.address(owner_id)", "user(id)"), foreignKey("address(userid)", "user(id)")],
    ),
});

check("several joins", [
    [
        "joins to a table before the previous one",
        "from [user] u join address b on u.id = b.userid join orders o on |",
        userOrders,
    ],
    [
        "ignores tables joined after the cursor",
        "from address b join orders o on | join [user] u on u.id = b.userid",
        nothing,
    ],
    [
        "first ON of two",
        "from [user] a join address b on | join orders o on a.id = o.created_by",
        userAddress,
    ],
    [
        "table separated by a comma is out of reach",
        "from address b, orders o join [user] u on |",
        ["o.created_by = u.id", "o.updated_by = u.id"],
    ],
    [
        "inside a nested join, the outer table is out of reach",
        "from orders o join (address b join [user] a on |) on o.created_by = a.id",
        ["b.userid = a.id"],
    ],
    [
        "after a nested join, both of its tables are candidates",
        "from [user] a join (address b join phone p on b.userid = p.userid) on |",
        ["a.id = p.userid", "a.id = b.userid"],
    ],
]);

const lineShipment = "l.order_id = s.order_id and l.line_no = s.line_no";

check("foreign keys with two columns", [
    ["referenced table first", "from order_line l join shipment s on |", [lineShipment]],
    [
        "declaring table first",
        "from shipment s join order_line l on |",
        ["s.order_id = l.order_id and s.line_no = l.line_no"],
    ],
    [
        "first column typed",
        "from order_line l join shipment s on l.order_id = s.order_id|",
        [" and l.line_no = s.line_no"],
    ],
    ["AND typed", "from order_line l join shipment s on l.order_id = s.order_id and |", ["l.line_no = s.line_no"]],
]);

describe("self-joins", () => {
    test("both directions of the key", () => {
        // The PRD doesn't say which direction comes first.
        assert.deepEqual(suggestAt("from employee e join employee m on |").sort(), [
            "e.id = m.manager_id",
            "e.manager_id = m.id",
        ]);
    });
    test("typed text picks the direction", () => {
        assert.deepEqual(suggestAt("from employee e join employee m on e.m|"), ["anager_id = m.id"]);
    });
});

check("unfinished SQL", [
    ["no select list", "select from [user] a join address b on |", userAddress],
    ["trailing comma", "select a.name, from [user] a join address b on |", userAddress],
    ["trailing dot", "select a.\nfrom [user] a join address b on |", userAddress],
    [
        "open bracket in a subquery",
        "select * from phone where id in (select a.id from [user] a join address b on |",
        userAddress,
    ],
    ["unfinished statement before", "select * from\n\nselect * from [user] a join address b on |", userAddress],
    ["no table before the join", "join address b on |", nothing],
]);

check("several statements, earlier tables don't leak", [
    ["semicolon", "select * from [user] a; select * from orders o join address b on |", nothing],
    ["GO", "select * from [user] a\nGO\nselect * from orders o join address b on |", nothing],
    ["no separator", "select * from [user] a\nselect * from orders o join address b on |", nothing],
    ["UNION", "select id from [user] a union all select o.id from orders o join address b on |", nothing],
    [
        "UNION, own tables work",
        "select id from orders union all select a.id from [user] a join address b on |",
        userAddress,
    ],
    [
        "MERGE before",
        "merge phone t using orders s on t.id = s.id when matched then delete;\nselect * from [user] a join address b on |",
        userAddress,
    ],
]);

check("what may follow the cursor", [
    ...[
        ";", " where a.id = 1", "\norder by a.name", "\ngroup by a.name", "\nleft join orders o on a.id = o.created_by",
        "\ncross join phone", ", phone p", "\nunion all select 1, 2", "\nGO\nselect 1", "\nselect * from orders",
        "\nupdate phone set number = ''", "\ndelete from phone", "\ninsert into phone (id) values (1)",
        "\ndeclare @x int", "\nexec p", " -- the owner", " /* the owner */",
    ].map((after): Case => [
        JSON.stringify(after),
        `select * from [user] a join address b on |${after}`,
        userAddress,
    ]),
]);

check("an existing condition after the cursor", [
    ...[
        "a.id = b.userid", " a.id = b.userid", "\n    a.id = b.userid", " [a].id = b.userid", " (a.id = b.userid)",
        " 1 = 1", " @id = a.id", " not a.id = b.userid", " exists (select 1)", " left(b.street, 1) = 'x'",
        " case when a.id = 1 then 1 else 0 end = 1", " and b.street is not null", " /* owner */ a.id = b.userid",
    ].map((after): Case => [JSON.stringify(after), `select * from [user] a join address b on |${after}`, nothing]),
    ["directly after ON", "from [user] a join address b on| a.id = b.userid", nothing],
    ["inside the left side", "from [user] a join address b on a.|id = b.userid", nothing],
    ["after the left side", "from [user] a join address b on a.id| = b.userid", nothing],
]);

// PRD section 4, not in the first version

check("not in the first version", [
    ["tables after JOIN", "from [user] a join |", nothing],
    ["ON after the table", "from [user] a join address b |", nothing],
    ["the rest of ON", "from [user] a join address b o|", nothing],
    ["CTE as the new table", "with x as (select 1 as userid) select * from [user] a join x on |", nothing],
    [
        "CTE named like a table",
        "with address as (select 1 as userid) select * from [user] a join address b on |",
        nothing,
    ],
    [
        "CTE with a column list",
        "with address (id, userid) as (select 1, 2) select * from [user] a join address b on |",
        nothing,
    ],
    [
        "second CTE",
        "with x as (select 1 as n), address as (select 1 as userid) select * from [user] a join address b on |",
        nothing,
    ],
    ["CTE as the earlier table", "with [user] as (select 1 as id) select * from [user] a join address b on |", nothing],
    ["subquery as the new table", "from [user] a join (select * from address) b on |", nothing],
    ["subquery as the earlier table", "from (select * from [user]) a join address b on |", nothing],
    ["temp table", "from [user] a join #address b on |", nothing],
    ["global temp table", "from [user] a join ##address b on |", nothing],
    ["temp table as the earlier table", "from #user a join address b on |", nothing],
    ["table variable", "from [user] a join @address b on |", nothing],
    ["function call", "from [user] a join dbo.address(1) b on |", nothing],
    ["other database", "from [user] a join other.dbo.address b on |", nothing],
    ["other database, no schema", "from [user] a join other..address b on |", nothing],
    ["linked server", "from [user] a join srv.other.dbo.address b on |", nothing],
    ["MERGE", "merge address as b using [user] as a on |", nothing],
    ["MERGE INTO", "merge into address b using [user] a on |", nothing],
]);

check("supported tables next to unsupported ones", [
    ["temp table", "from #t t join [user] a on t.id = a.id join address b on |", userAddress],
    ["subquery", "from [user] a join (select 1 as id) s on s.id = a.id join address b on |", userAddress],
    [
        "apply",
        "from [user] a outer apply (select top 1 * from phone p where p.userid = a.id) x join address b on |",
        userAddress,
    ],
    ["join inside a CTE", "with x as (select a.id from [user] a join address b on |) select * from x", userAddress],
    [
        "a CTE lasts for one statement",
        "with address as (select 1 as userid) select * from address; select * from [user] a join address b on |",
        userAddress,
    ],
    [
        "a schema means the real table, not the CTE",
        "with address as (select 1 as userid) select * from [user] a join dbo.address b on |",
        userAddress,
    ],
]);

check("not a join condition", [
    ["SET option", "set nocount on |", nothing],
    [
        "SET option before a query",
        "set nocount on |\nselect * from [user] a join address b on a.id = b.userid",
        nothing,
    ],
    ["CREATE INDEX", "create index ix on |", nothing],
    ["CREATE TRIGGER", "create trigger tr on |", nothing],
    ["ON DELETE", "alter table phone add foreign key (userid) references [user](id) on |", nothing],
    ["WHERE", "from [user] a join address b on a.id = b.userid where |", nothing],
    ["before ON", "from [user] a join address b | on a.id = b.userid", nothing],
    ["inside ON", "from [user] a join address b o|n ", nothing],
    ["alias [on]", "from [user] a join address [on] |", nothing],
    ["string", "select 'from [user] a join address b on |'", nothing],
    ["string in the condition", "from [user] a join address b on a.name = '|", nothing],
    ["block comment", "/* from [user] a join address b on | */", nothing],
    ["nested block comment", "/* /* x */ from [user] a join address b on | */", nothing],
    ["comment after ON", "from [user] a join address b on -- |", nothing],
]);

check("comments and strings around a join", [
    ["comment between the tables", "from [user] a /* join orders o on */ join address b on |", userAddress],
    ["line comment between the tables", "from [user] a -- , orders o\njoin address b on |", userAddress],
    ["string with SQL and a quote", "select 'it''s from orders o' from [user] a join address b on |", userAddress],
    ["block comment before the cursor", "from [user] a join address b on /* owner */ |", userAddress],
    ["line comment before the cursor", "from [user] a join address b on -- owner\n|", userAddress],
]);

// PRD section 5.1, finding candidates

check("foreign keys in either direction", [
    ["referenced table first", "from [user] a join phone b on |", ["a.id = b.userid"]],
    ["declaring table first", "from phone a join [user] b on |", ["a.userid = b.id"]],
], { nameMatching: false });

check("a foreign key hides name matches between the same two tables", [
    ["key on the new table", "from [user] a join invoice b on |", ["a.id = b.approved_by"]],
    ["key on the earlier table", "from [user] a join team b on |", ["a.main_team = b.id"]],
], {
    schema: database(
        [
            table("user", "id* int, main_team int"),
            table("invoice", "id* int, user_id int, approved_by int"),
            table("team", "id* int, user_id int"),
        ],
        [foreignKey("invoice(approved_by)", "user(id)"), foreignKey("user(main_team)", "team(id)")],
    ),
});

check("a foreign key to a column that isn't the primary key", [
    ["unique column", "from country a join city b on |", ["a.iso = b.country"]],
], {
    schema: database(
        [table("country", "id* int, iso char"), table("city", "id* int, country char")],
        [foreignKey("city(country)", "country(iso)")],
    ),
});

/** Each case joins `[a table] a` to `[b table] b` without foreign keys. */
const nameCases: readonly (readonly [name: string, a: string, b: string, expected: readonly string[]])[] = [
    ["table and key: userid", "user: id* int", "b: id* int, userid int", ["a.id = b.userid"]],
    ["table and key: user_id", "user: id* int", "b: id* int, user_id int", ["a.id = b.user_id"]],
    ["table and key: UserId", "user: id* int", "b: id* int, UserId int", ["a.id = b.UserId"]],
    ["key on the new table", "a: id* int, user_id int", "user: id* int", ["a.user_id = b.id"]],
    ["key that isn't called id", "country: code* char", "b: id* int, country_code char", ["a.code = b.country_code"]],
    ["underscore in the table name", "order_item: id* int", "b: id* int, OrderItemId int", ["a.id = b.OrderItemId"]],
    ["plural table", "users: id* int", "b: id* int, user_id int", ["a.id = b.user_id"]],
    ["singular table ending in s", "address: id* int", "b: id* int, address_id int", ["a.id = b.address_id"]],
    ["compatible types", "user: id* int", "b: id* int, user_id bigint", ["a.id = b.user_id"]],
    ["incompatible types", "user: id* int", "b: id* int, user_id uniqueidentifier", nothing],
    ["same specific name", "user: user_id* int", "b: id* int, user_id int", ["a.user_id = b.user_id"]],
    ["same name, other case and underscores", "user: UserId* int", "b: id* int, user_id int", ["a.UserId = b.user_id"]],
    ["same name, both primary keys", "user: user_id* int", "b: user_id* int", ["a.user_id = b.user_id"]],
    ["same name, incompatible types", "user: user_id* int", "b: id* int, user_id uniqueidentifier", nothing],
    ["same name, neither is a key", "a: id* int, user_id int", "b: id* int, user_id int", nothing],
    ["same name, two-column key", "a: user_id* int, line* int", "b: id* int, user_id int", nothing],
    ["table and key, two-column key", "user: id* int, line* int", "b: ref* int, user_id int", nothing],
    ["table and key, no primary key", "user: id int", "b: ref* int, user_id int", nothing],
    ["never id = id, both keys", "user: id* int", "b: id* int", nothing],
    ["never id = id, one key", "user: id* int", "b: id int", nothing],
    ["other prefix", "user: id* int", "b: id* int, owner_id int", nothing],
    ["extra words", "user: id* int", "b: id* int, created_user_id int", nothing],
];

describe("name matches", () => {
    for (const [name, a, b, expected] of nameCases) {
        const [aName = "", aColumns = ""] = a.split(": ");
        const [bName = "", bColumns = ""] = b.split(": ");
        const schema = database([table(aName, aColumns), table(bName, bColumns)]);
        const sql = `select * from [${aName}] a join [${bName}] b on |`;
        test(name, () => assert.deepEqual(suggestAt(sql, { schema }), expected));
        test(`${name}, name matching off`, () => {
            assert.deepEqual(suggestAt(sql, { schema, nameMatching: false }), nothing);
        });
    }
});

// PRD section 5.2, ranking

check("ranking, foreign keys before names", [
    [
        "even if the name match is with a more recent table",
        "from order_line l join orders o on l.order_id = o.id join shipment s on |",
        [lineShipment, "o.id = s.order_id"],
    ],
    [
        "also if the foreign key is with the more recent table",
        "from orders o join order_line l on l.order_id = o.id join shipment s on |",
        [lineShipment, "o.id = s.order_id"],
    ],
]);

check("ranking, name matching off leaves the foreign keys", [
    [
        "two pairs",
        "from order_line l join orders o on l.order_id = o.id join shipment s on |",
        [lineShipment],
    ],
], { nameMatching: false });

const visitTables = [
    table("user", "id* int"),
    table("orders", "id* int"),
    table("visit", "id* int, user_id int, order_id int"),
];
const visitKeys = [foreignKey("visit(user_id)", "user(id)"), foreignKey("visit(order_id)", "orders(id)")];

for (const [kind, keys] of [["foreign keys", visitKeys], ["names", []]] as const) {
    check(`ranking, most recently joined table first, ${kind}`, [
        [
            "orders is more recent",
            "from [user] u join orders o on u.id = o.id join visit v on |",
            ["o.id = v.order_id", "u.id = v.user_id"],
        ],
        [
            "user is more recent",
            "from orders o join [user] u on u.id = o.id join visit v on |",
            ["u.id = v.user_id", "o.id = v.order_id"],
        ],
        [
            "same table twice",
            "from [user] u1 join [user] u2 on u1.id = u2.id join visit v on |",
            ["u2.id = v.user_id", "u1.id = v.user_id"],
        ],
    ], { schema: database(visitTables, keys) });
}

check("ranking, column order", [
    ["keys on the new table", "from [user] u join orders o on |", userOrders],
    ["keys on the earlier table", "from orders o join [user] u on |", ["o.created_by = u.id", "o.updated_by = u.id"]],
]);

check("ranking, column order of name matches", [
    ["not alphabetical", "from [user] u join visit v on |", ["u.id = v.userid", "u.id = v.user_id"]],
], { schema: database([table("user", "id* int"), table("visit", "id* int, userid int, user_id int")]) });

// PRD section 5.3, inserted text

describe("brackets around column names", () => {
    const columns: readonly (readonly [column: string, written: string])[] = [
        ["owner", "owner"],
        ["type", "type"],
        ["Owner_2", "Owner_2"],
        ["_owner", "_owner"],
        ["owner#1", "owner#1"],
        ["użytkownik", "użytkownik"],
        ["user id", "[user id]"],
        ["user-id", "[user-id]"],
        ["2nd_owner", "[2nd_owner]"],
        ["user", "[user]"],
        ["Order", "[Order]"],
        ["a]b", "[a]]b]"],
    ];
    for (const [column, written] of columns) {
        test(`${column} is written as ${written}`, () => {
            const schema = database(
                [table("person", "id* int"), table("item", `id* int, ${column} int`)],
                [foreignKey(`item(${column})`, "person(id)")],
            );
            assert.deepEqual(suggestAt("from person a join item b on |", { schema }), [`a.id = b.${written}`]);
            assert.deepEqual(suggestAt("from item b join person a on |", { schema }), [`b.${written} = a.id`]);
        });
    }
});

check("AND follows the case of ON", [
    ["on", "from order_line l join shipment s on |", ["l.order_id = s.order_id and l.line_no = s.line_no"]],
    ["ON", "from order_line l join shipment s ON |", ["l.order_id = s.order_id AND l.line_no = s.line_no"]],
    [
        "only that ON counts",
        "FROM orders o JOIN order_line l ON o.id = l.order_id JOIN shipment s on |",
        ["l.order_id = s.order_id and l.line_no = s.line_no", "o.id = s.order_id"],
    ],
]);

check("space after ON", [
    ["directly after on", "from [user] a join address b on|", [" a.id = b.userid"]],
    [
        "directly after ON",
        "from order_line l join shipment s ON|",
        [" l.order_id = s.order_id AND l.line_no = s.line_no"],
    ],
    ["every candidate", "from [user] u join orders o on|", [" u.id = o.created_by", " u.id = o.updated_by"]],
    ["directly after on, text follows", "from [user] a join address b on|\nwhere a.id = 1", [" a.id = b.userid"]],
    ["two spaces", "from [user] a join address b on  |", userAddress],
    ["tab", "from [user] a join address b on\t|", userAddress],
    ["new line", "from [user] a join address b on\n    |", userAddress],
]);

check("partly typed conditions", [
    ["alias", "from [user] a join address b on a|", [".id = b.userid"]],
    ["alias and dot", "from [user] a join address b on a.|", ["id = b.userid"]],
    ["other case", "from [user] a join address b on A.I|", ["d = b.userid"]],
    ["left side", "from [user] a join address b on a.id|", [" = b.userid"]],
    ["equals sign", "from [user] a join address b on a.id = |", ["b.userid"]],
    ["most of it", "from [user] a join address b on a.id = b.user|", ["id"]],
    ["on a new line", "from [user] a join address b on\n    a.|", ["id = b.userid"]],
    ["name in brackets", "from [user] join address on [user].|", ["id = address.userid"]],
    ["keeps all matches", "from [user] u join orders o on u.id = o.|", ["created_by", "updated_by"]],
    ["filters the matches", "from [user] u join orders o on u.id = o.u|", ["pdated_by"]],
    ["text after the cursor", "from [user] a join address b on a.|\nwhere a.id = 1", ["id = b.userid"]],
    ["complete", "from [user] a join address b on a.id = b.userid|", nothing],
    ["complete and AND", "from [user] a join address b on a.id = b.userid and |", nothing],
    ["starts with the new table", "from [user] a join address b on b.|", ["userid = a.id"]],
    ["starts with the new table's alias only", "from [user] a join address b on b|", [".userid = a.id"]],
    ["starts with the new table, other case", "from [user] a join address b on B.U|", ["serid = a.id"]],
    ["starts with the new table, wrong column", "from [user] a join address b on b.street|", nothing],
    ["starts with the new table, two candidates", "from [user] u join orders o on o.|", ["created_by = u.id", "updated_by = u.id"]],
    ["starts with the new table, two columns", "from shipment s join order_line l on l.|", [
        "order_id = s.order_id and l.line_no = s.line_no",
    ]],
    ["starts with the new table, self-join", "from employee e join employee m on m.|", [
        "id = e.manager_id",
        "manager_id = e.id",
    ]],
    ["other column", "from [user] a join address b on a.n|", nothing],
    ["unknown alias", "from [user] a join address b on x.|", nothing],
    ["bracket", "from [user] a join address b on (|", nothing],
]);

// Realistic use

check("subqueries", [
    ["in EXISTS", "select * from phone p where exists (select 1 from [user] a join address b on |)", userAddress],
    [
        "tables of the outer query are not in the same FROM",
        "select * from orders o where exists (select 1 from address b join [user] a on |)",
        ["b.userid = a.id"],
    ],
    ["in a derived table", "select * from (select a.id from [user] a join address b on |) x", userAddress],
    [
        "in the select list, before the cursor",
        "select (select count(*) from orders o where o.created_by = a.id) as n from [user] a join address b on |",
        userAddress,
    ],
    [
        "in an earlier condition",
        "from [user] u join address b on b.id = (select max(x.id) from address x) join orders o on |",
        userOrders,
    ],
]);

check("table hints", [
    ["with aliases", "from [user] a with (nolock) join address b with (nolock) on |", userAddress],
    ["without aliases", "from [user] with (nolock) join address with (nolock) on |", ["[user].id = address.userid"]],
    [
        "several hints",
        "from [user] a with (index(ix_name), nolock) join address b with (updlock, rowlock) on |",
        userAddress,
    ],
    ["old form without WITH", "from [user] a (nolock) join address b (nolock) on |", userAddress],
]);

check("mixed case", [
    ["upper case", "SELECT * FROM [USER] A JOIN ADDRESS B ON |", ["A.id = B.userid"]],
    ["mixed case", "Select * From User As a Left Outer Join Address As b On |", userAddress],
    ["names as the user wrote them", "FROM [User] JOIN Address ON |", ["[User].id = Address.userid"]],
]);

const polishTables = [
    table("użytkownik", "id* int, imię nvarchar"),
    table("zamówienie", "id* int, użytkownik_id int, źródło nvarchar"),
];
const polishKeys = [foreignKey("zamówienie(użytkownik_id)", "użytkownik(id)")];

for (const [kind, keys] of [["foreign key", polishKeys], ["names", []]] as const) {
    check(`Polish names, ${kind}`, [
        ["aliases", "from użytkownik u join zamówienie z on |", ["u.id = z.użytkownik_id"]],
        ["no aliases", "from użytkownik join zamówienie on |", ["użytkownik.id = zamówienie.użytkownik_id"]],
        ["other direction", "from zamówienie z join użytkownik u on |", ["z.użytkownik_id = u.id"]],
        ["upper case", "FROM UŻYTKOWNIK U JOIN ZAMÓWIENIE Z ON |", ["U.id = Z.użytkownik_id"]],
        [
            "Polish aliases",
            "from użytkownik właściciel join zamówienie źródło on |",
            ["właściciel.id = źródło.użytkownik_id"],
        ],
        ["partly typed", "from użytkownik join zamówienie on UŻY|", ["tkownik.id = zamówienie.użytkownik_id"]],
        [
            "Polish data and an emoji before the cursor",
            "-- żółć 😀\nupdate użytkownik set imię = N'Łucja' where id = 1;\nselect * from użytkownik u join zamówienie z on |",
            ["u.id = z.użytkownik_id"],
        ],
    ], { schema: database(polishTables, keys) });
}

const beforeAddress = `-- Zamówienia użytkowników, raport dzienny
use podpowiadasie_test;
go
set nocount on;
declare @from date = '2026-01-01';

update [user] set name = N'Żaneta Ślęczka' where id = 1;

select u.name as [nazwa użytkownika],
       a.street,
       case when o.updated_by is null then N'join address x on ' else N'tak' end as zmienione
from [user] as u
    left join address as a with (nolock)
        on `;
const beforeOrders = `
    inner join orders as o
        on `;
const afterOrders = `
where u.name like N'%ł%'
  and a.street is not null
order by u.name;
go

delete from phone where number = '';
select * from employee e join employee m on e.manager_id = m.id;
`;
const scriptCases: readonly Case[] = [
    ["last join", `${beforeAddress}u.id = a.userid${beforeOrders}|${afterOrders}`, userOrders],
    ["join in the middle", `${beforeAddress}|${beforeOrders}u.id = o.created_by${afterOrders}`, ["u.id = a.userid"]],
    ["finished join", `${beforeAddress}u.id = a.userid${beforeOrders}|u.id = o.created_by${afterOrders}`, nothing],
];

check("script with several statements", scriptCases);
check("script with several statements, CRLF", [
    ...scriptCases.map(([name, sql, expected]): Case => [name, sql.replaceAll("\n", "\r\n"), expected]),
    ["cursor on the line after ON", "from [user] a\r\njoin address b on\r\n    |\r\nwhere a.id = 1", userAddress],
    ["cursor directly after ON", "from [user] a\r\njoin address b on|\r\nwhere a.id = 1", [" a.id = b.userid"]],
    ["line comment ends at the line break", "from [user] a -- the owner\r\njoin address b on |", userAddress],
]);

// PRD section 7, speed

test("takes under 50 ms with 5,000 tables and a long file", () => {
    const names = Array.from({ length: 5000 }, (_, i) => `table_${i}`);
    const schema = createSchemaIndex(database(
        names.map((name, i) => table(name, `id* int, parent_id int, table_${i + 1}_id int, name nvarchar`)),
        names.slice(1).map((name, i) => foreignKey(`${name}(parent_id)`, `table_${i}(id)`)),
    ));
    const modules = [createJoinCompletion({ nameMatching: true })];
    const filler = "select a.name from table_1 a join table_2 b on a.id = b.parent_id where a.name = N'żółć';\n".repeat(1000);
    const before = `${filler}select * from table_10 a join table_11 b on `;
    const sql = `${before}\n;\n${filler}`;

    const times = Array.from({ length: 11 }, () => {
        const start = performance.now();
        assert.deepEqual(suggest(sql, before.length, () => schema, modules), ["a.id = b.parent_id"]);
        return performance.now() - start;
    }).sort((x, y) => x - y);
    const median = times[5] ?? Infinity;
    assert.ok(median < 50, `median was ${median.toFixed(1)} ms`);
});

test("asks for the schema of the database named by USE", () => {
    const asked: (string | undefined)[] = [];
    const complete = (sql: string): string[] =>
        suggest(sql, sql.length, (database) => void asked.push(database), [createJoinCompletion({ nameMatching: true })]);
    assert.deepEqual(complete("select * from [user] a join address b on "), []);
    assert.deepEqual(complete("use sales\ngo\nselect * from [user] a join address b on "), []);
    assert.deepEqual(asked, [undefined, "sales"]);
});
