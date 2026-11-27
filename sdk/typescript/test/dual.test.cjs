// The CommonJS consumer: require() works, and import() from CommonJS gives the same code.
const assert = require("node:assert/strict");
const { test } = require("node:test");

test("require('runnomi-sdk') from CommonJS, and import() of it, are the same package", async () => {
  const cjs = require("runnomi-sdk");
  const esm = await import("runnomi-sdk");
  assert.equal(typeof cjs.Observer, "function");
  assert.equal(cjs.Observer, esm.Observer);
  assert.equal(cjs.Client, esm.Client);
  const rows = [];
  const client = new cjs.Client("http://127.0.0.1:9", "x".repeat(32), "app");
  client._enqueue = (kind) => (rows.push(kind), true);
  const observer = new esm.Observer(client);
  assert.equal(await observer.observe("turn", async () => observer.tool("t", () => 3)), 3);
  assert.deepEqual(rows, ["lifecycle", "lifecycle", "traces", "traces"]);
  assert.equal(typeof require("runnomi-sdk/compatibility").untested, "function");
  assert.equal(require("runnomi-sdk/package.json").name, "runnomi-sdk");
});
