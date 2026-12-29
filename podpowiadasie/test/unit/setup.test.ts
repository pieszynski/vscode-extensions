import assert from "node:assert/strict";
import { test } from "node:test";
import { createJoinCompletion } from "../../src/core/joinCompletion.ts";
import { createSchemaIndex } from "../../src/core/schemaIndex.ts";
import { suggest } from "../../src/core/suggest.ts";

test("suggests nothing for an empty file and an empty schema", () => {
    const schema = createSchemaIndex({ defaultSchema: "dbo", tables: [], foreignKeys: [] });
    assert.deepEqual(suggest("", 0, () => schema, [createJoinCompletion({ nameMatching: true })]), []);
});
