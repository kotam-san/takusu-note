import test from "node:test";
import assert from "node:assert/strict";
import { flattenSchema, unflatten } from "../local/schema.mjs";
import { COACH_SCHEMA, DIAGNOSE_SCHEMA, REFLECT_SCHEMA, START_SCHEMA } from "../worker/src/prompts.js";

const text = { type: "string" };
const obj = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required, additionalProperties: false });

test("入れ子の項目を平らにし、必須かどうかを引き継ぐ", () => {
  const flat = flattenSchema(obj({ a: text, b: obj({ c: text, d: obj({ e: text }) }, ["d"]) }));
  assert.deepEqual(flat, obj({ a: text, b__c: text, b__d__e: text }, ["a", "b__d__e"]));
  // 外側が任意なら、中身も任意
  assert.deepEqual(flattenSchema(obj({ b: obj({ c: text }) }, [])).required, []);
});

test("平らな答えを元の形に戻す。欠けた項目は足さない", () => {
  const schema = obj({ a: text, b: obj({ c: text, d: obj({ e: text }) }) });
  assert.deepEqual(unflatten(schema, { a: "1", b__c: "2", b__d__e: "3" }), { a: "1", b: { c: "2", d: { e: "3" } } });
  assert.deepEqual(unflatten(schema, { a: "1" }), { a: "1" });
  assert.deepEqual(unflatten(schema, { a: "1", b__c: "2" }), { a: "1", b: { c: "2" } });
});

test("AI に渡す4つの形は、どれも入れ子の項目が無くなる（一覧の中はそのまま）", () => {
  for (const schema of [START_SCHEMA, DIAGNOSE_SCHEMA, COACH_SCHEMA, REFLECT_SCHEMA]) {
    assert.ok(Object.values(flattenSchema(schema).properties).every((p) => p.type !== "object"));
  }
  assert.deepEqual(flattenSchema(DIAGNOSE_SCHEMA).properties.axis_notes, DIAGNOSE_SCHEMA.properties.axis_notes);
});
