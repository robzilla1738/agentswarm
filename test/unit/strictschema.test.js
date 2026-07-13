const { test } = require("node:test");
const assert = require("node:assert");
const { toStrictSchema } = require("../../dist/deepseek.js");

test("toStrictSchema: adds additionalProperties:false and makes optionals nullable", () => {
  const schema = {
    type: "object",
    properties: {
      command: { type: "string", description: "Bash command" },
      cwd: { type: "string", description: "subdirectory" },
      timeout_sec: { type: "number", description: "timeout" },
    },
    required: ["command"],
  };
  const strict = toStrictSchema(schema);
  assert.ok(strict);
  assert.strictEqual(strict.type, "object");
  assert.strictEqual(strict.additionalProperties, false);
  assert.deepStrictEqual(strict.required, ["command", "cwd", "timeout_sec"]);
  // Optional props should be nullable
  assert.deepStrictEqual(strict.properties.cwd.type, ["string", "null"]);
  assert.deepStrictEqual(strict.properties.timeout_sec.type, ["number", "null"]);
  // Required props keep their original type
  assert.strictEqual(strict.properties.command.type, "string");
});

test("toStrictSchema: handles arrays with nested object items", () => {
  const schema = {
    type: "object",
    properties: {
      tasks: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            objective: { type: "string" },
            verify: { type: "boolean" },
          },
          required: ["title", "objective"],
        },
      },
    },
    required: ["tasks"],
  };
  const strict = toStrictSchema(schema);
  assert.ok(strict);
  assert.strictEqual(strict.additionalProperties, false);
  assert.ok(strict.properties.tasks.items.additionalProperties === false);
  assert.deepStrictEqual(strict.properties.tasks.items.required, ["title", "objective", "verify"]);
  assert.deepStrictEqual(strict.properties.tasks.items.properties.verify.type, ["boolean", "null"]);
});

test("toStrictSchema: returns null for unsupported features", () => {
  assert.strictEqual(toStrictSchema({ $ref: "#/defs/Foo" }), null);
  assert.strictEqual(toStrictSchema({ oneOf: [{ type: "string" }, { type: "number" }] }), null);
  assert.strictEqual(toStrictSchema({ anyOf: [{ type: "string" }] }), null);
  assert.strictEqual(toStrictSchema({ allOf: [{ type: "string" }] }), null);
  assert.strictEqual(toStrictSchema({ patternProperties: { "^S": { type: "string" } } }), null);
});

test("toStrictSchema: preserves descriptions and enums", () => {
  const schema = {
    type: "object",
    properties: {
      color: { type: "string", enum: ["red", "green", "blue"], description: "a color" },
      count: { type: "number" },
    },
    required: ["color"],
  };
  const strict = toStrictSchema(schema);
  assert.ok(strict);
  assert.deepStrictEqual(strict.properties.color.enum, ["red", "green", "blue"]);
  assert.strictEqual(strict.properties.color.description, "a color");
});

test("toStrictSchema: handles already-strict schemas (all required)", () => {
  const schema = {
    type: "object",
    properties: {
      a: { type: "string" },
      b: { type: "number" },
    },
    required: ["a", "b"],
    additionalProperties: false,
  };
  const strict = toStrictSchema(schema);
  assert.ok(strict);
  // All already required — no nulls added
  assert.strictEqual(strict.properties.a.type, "string");
  assert.strictEqual(strict.properties.b.type, "number");
  assert.strictEqual(strict.additionalProperties, false);
});

test("toStrictSchema: returns null for deeply nested schemas (>5)", () => {
  let schema = { type: "string" };
  for (let i = 0; i < 7; i++) {
    schema = { type: "object", properties: { x: schema }, required: ["x"] };
  }
  assert.strictEqual(toStrictSchema(schema), null);
});

test("toStrictSchema: handles empty properties object", () => {
  const schema = {
    type: "object",
    properties: {},
    required: [],
  };
  const strict = toStrictSchema(schema);
  assert.ok(strict);
  assert.strictEqual(strict.additionalProperties, false);
  assert.deepStrictEqual(strict.required, []);
  assert.deepStrictEqual(strict.properties, {});
});
