// An installed copy of the SDK uses the application's own @opentelemetry/api.
//
// The other tests load the SDK from this folder, where a require() of the optional
// peer finds the folder's development copy. An application installs the SDK into its
// own node_modules, as a link to the folder (`npm install <folder>`) or from the packed
// tarball; with a link Node resolves the SDK's files through their real path, and a
// plain require() there never looks in the application. Each case here is a scratch
// application installed by npm from a copy of the SDK folder that has no node_modules,
// with its own OpenTelemetry packages, run as its own process.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";
import { scratchApp, sdkCopy } from "../test-support/scratch-install.mjs";

const OTEL = ["api", "context-async-hooks", "core", "resources", "sdk-trace", "sdk-trace-base", "semantic-conventions"];
const packages = Object.fromEntries(OTEL.map((name) => [`@opentelemetry/${name}`, join(SDK_ROOT, "node_modules/@opentelemetry", name)]).filter(([, from]) => existsSync(from)));

// The application: a recording tracer provider, a nomi scope, a framework span inside
// it and a nomi tool scope inside that. Events are collected instead of sent.
const BODY = `
  const rows = [];
  const client = new Client("http://127.0.0.1:9", "x".repeat(32), "app");
  client._enqueue = (kind, payload) => (rows.push([kind, payload]), true);
  const observer = new Observer(client);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(new BasicTracerProvider());
  const tracer = trace.getTracer("framework");
  let framework = null;
  let inScope = null;
  await observer.observe("turn", async () => {
    inScope = trace.getActiveSpan()?.spanContext().traceId ?? null;
    await tracer.startActiveSpan("chat model", { attributes: { "gen_ai.operation.name": "chat" } }, async (span) => {
      framework = { trace: span.spanContext().traceId, span: span.spanContext().spanId, parent: span.parentSpanContext?.spanId ?? "" };
      await observer.tool("lookup", async () => undefined);
      span.end();
    });
  });
  const starts = rows.filter(([k]) => k === "lifecycle").map(([, p]) => JSON.parse(p)).filter((e) => e.kind === "start");
  const named = (name) => starts.find((e) => e.metadata.name === name);
  console.log(JSON.stringify({ inScope, framework, turn: named("turn"), lookup: named("lookup") }));
`;
const ENTRY = {
  module: `
    import { context, trace } from "@opentelemetry/api";
    import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
    import { BasicTracerProvider } from "@opentelemetry/sdk-trace-base";
    import { Client, Observer } from "runnomi-sdk";
    ${BODY}`,
  commonjs: `
    const { context, trace } = require("@opentelemetry/api");
    const { AsyncLocalStorageContextManager } = require("@opentelemetry/context-async-hooks");
    const { BasicTracerProvider } = require("@opentelemetry/sdk-trace-base");
    const { Client, Observer } = require("runnomi-sdk");
    (async () => { ${BODY} })().catch((error) => { console.error(error); process.exit(1); });`,
};

describe("an installed copy and the application's @opentelemetry/api", { skip: Object.keys(packages).length < 3 && "the SDK folder's development packages are not installed" }, () => {
  let scratch;
  let sdk;
  before(() => {
    scratch = temporaryFolder("nomi-ts-install-");
    sdk = sdkCopy(scratch.folder);
  });
  after(() => scratch?.cleanup());

  function run(app, type, cwd = app) {
    const entry = join(app, type === "module" ? "main.mjs" : "main.cjs");
    writeFileSync(entry, ENTRY[type]);
    const env = { PATH: process.env.PATH, HOME: process.env.HOME };
    const result = spawnSync(process.execPath, [entry], { cwd, encoding: "utf8", env });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  }

  function joined(r) {
    assert.ok(r.turn, "the scope was recorded");
    assert.equal(r.inScope, r.turn.trace_id, "the scope is the current OpenTelemetry span inside it");
    assert.equal(r.framework.trace, r.turn.trace_id, "the framework's span is in the scope's trace");
    assert.equal(r.framework.parent, r.turn.span_id, "the framework's span is the scope's child");
    assert.equal(r.lookup.trace_id, r.turn.trace_id);
    assert.equal(r.lookup.parent_span_id, r.framework.span, "a nomi scope inside the framework's span takes it as parent");
  }

  for (const [method, spec] of [["the folder (a link)", () => sdk.folder], ["the packed tarball", () => sdk.tarball]]) {
    for (const type of ["module", "commonjs"]) {
      test(`installed from ${method}, ${type === "module" ? "an ES module" : "a CommonJS"} application: its spans join the scope`, () => {
        const app = scratchApp(join(scratch.folder, `app-${method.includes("link") ? "link" : "tarball"}-${type}`), spec(), { type, packages });
        assert.equal(lstatSync(join(app, "node_modules/runnomi-sdk")).isSymbolicLink(), method.includes("link"));
        assert.equal(existsSync(join(sdk.folder, "node_modules")), false, "the SDK folder has no packages of its own");
        joined(run(app, type));
      });
    }
  }

  test("a linked install started from another working directory finds the copy beside the entry file", () => {
    const app = scratchApp(join(scratch.folder, "app-elsewhere"), sdk.folder, { type: "module", packages });
    joined(run(app, "module", scratch.folder));
  });

  test("an application without @opentelemetry/api: scopes are recorded, nothing is printed or thrown", () => {
    const app = scratchApp(join(scratch.folder, "app-none"), sdk.folder, { type: "commonjs" });
    const entry = join(app, "main.cjs");
    writeFileSync(entry, `
      const { Client, Observer } = require("runnomi-sdk");
      const rows = [];
      const client = new Client("http://127.0.0.1:9", "x".repeat(32), "app");
      client._enqueue = (kind, payload) => (rows.push([kind, payload]), true);
      new Observer(client).observe("turn", async () => 7).then((value) => console.log(JSON.stringify({ value, events: rows.length })));`);
    const result = spawnSync(process.execPath, [entry], { cwd: app, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const out = JSON.parse(result.stdout);
    assert.equal(out.value, 7);
    assert.ok(out.events >= 2);
  });
});
