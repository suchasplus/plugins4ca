import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { pluginLib, REPO_ROOT } from "./helpers.mjs";

const { extractJsonObject, validateAgainstSchema, parseStructuredReply, readOutputSchema } = await import(pluginLib("pi", "structured.mjs"));
const schema = readOutputSchema(path.join(REPO_ROOT, "core", "schemas", "review-output.schema.json"));
const valid = { verdict: "approve", summary: "Ship it.", findings: [], next_steps: [] };

test("extractJsonObject handles bare JSON, fences, prose and garbage", () => {
  assert.deepEqual(extractJsonObject(JSON.stringify(valid)), valid);
  assert.deepEqual(extractJsonObject(`Here you go:\n\`\`\`json\n${JSON.stringify(valid)}\n\`\`\``), valid);
  assert.deepEqual(extractJsonObject(`Result: ${JSON.stringify(valid)} -- done`), valid);
  assert.deepEqual(extractJsonObject('{"a": "brace } in string", "b": {"c": 1}}'), { a: "brace } in string", b: { c: 1 } });
  assert.deepEqual(extractJsonObject('noise {bad} then {"ok": true}'), { ok: true });
  assert.equal(extractJsonObject("no json here"), null);
  assert.equal(extractJsonObject(""), null);
  assert.equal(extractJsonObject("[1,2]"), null);
  assert.equal(extractJsonObject("{ unterminated"), null);
});

test("validateAgainstSchema accepts a valid review and reports precise errors", () => {
  assert.deepEqual(validateAgainstSchema(schema, valid), []);
  const finding = { severity: "urgent", title: "", body: "x", file: "a", line_start: 0, line_end: 1, confidence: 2, recommendation: "r", extra: 1 };
  const errors = validateAgainstSchema(schema, { ...valid, verdict: "maybe", findings: [finding], bonus: true });
  assert.ok(errors.some((e) => e.includes("$.verdict: must be one of")));
  assert.ok(errors.some((e) => e.includes('unexpected property "bonus"')));
  assert.ok(errors.some((e) => e.includes("$.findings[0].severity")));
  assert.ok(errors.some((e) => e.includes("$.findings[0].title: must not be empty")));
  assert.ok(errors.some((e) => e.includes("$.findings[0].line_start: must be >= 1")));
  assert.ok(errors.some((e) => e.includes("$.findings[0].confidence: must be <= 1")));
  assert.deepEqual(validateAgainstSchema(schema, []), ["$: expected object"]);
  const missing = validateAgainstSchema(schema, { verdict: "approve" });
  assert.ok(missing.some((e) => e.includes('missing required property "summary"')));
  assert.deepEqual(validateAgainstSchema(null, 1), []);
  assert.deepEqual(validateAgainstSchema({ type: "boolean" }, "x"), ["$: expected boolean"]);
  assert.deepEqual(validateAgainstSchema({ type: "null" }, null), []);
  assert.deepEqual(validateAgainstSchema({ type: "number" }, Number.NaN), ["$: expected number"]);
});

test("parseStructuredReply prefers native structured output and reports failures", () => {
  assert.deepEqual(parseStructuredReply("ignored", schema, { structured: valid }).parsed, valid);
  assert.deepEqual(parseStructuredReply(JSON.stringify(valid), schema).parsed, valid);

  const noJson = parseStructuredReply("I could not decide.", schema);
  assert.equal(noJson.parsed, null);
  assert.match(noJson.parseError, /did not contain a JSON object/);

  const empty = parseStructuredReply("", schema, { failureMessage: "pi crashed" });
  assert.equal(empty.parseError, "pi crashed");
  assert.match(parseStructuredReply(null, schema).parseError, /no final message/);

  const badShape = parseStructuredReply('{"verdict":"approve"}', schema);
  assert.equal(badShape.parsed, null);
  assert.match(badShape.parseError, /did not match the review schema/);
  assert.deepEqual(badShape.candidate, { verdict: "approve" });

  assert.deepEqual(parseStructuredReply('{"x":1}', null).parsed, { x: 1 });
});
