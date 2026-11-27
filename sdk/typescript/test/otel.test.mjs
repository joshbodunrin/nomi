// The OpenTelemetry bridge: a framework that writes its own spans inside a nomi
// scope joins that scope's run, and a nomi scope opened inside a framework's span
// takes it as its parent. With no recording tracer provider nothing is attached.
// Each case runs in its own process: the tracer provider is process-wide.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";

import { SDK_ROOT } from "../test-support/receiver.mjs";

function run(body) {
  const source = `
    const { trace, context } = require("@opentelemetry/api");
    const { AsyncLocalStorageContextManager } = require("@opentelemetry/context-async-hooks");
    const { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } = require("@opentelemetry/sdk-trace-base");
    const { Client, Observer } = require("runnomi-sdk");
    const rows = [];
    const client = new Client("http://127.0.0.1:9", "x".repeat(32), "app");
    client._enqueue = (kind, payload) => (rows.push([kind, payload]), true);
    const observer = new Observer(client);
    const starts = () => rows.filter(([k]) => k === "lifecycle").map(([, p]) => JSON.parse(p)).filter((e) => e.kind === "start");
    const named = (name) => starts().find((e) => e.metadata.name === name);
    const exporter = new InMemorySpanExporter();
    const install = () => {
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
      trace.setGlobalTracerProvider(new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }));
      return trace.getTracer("framework");
    };
    const ids = (span) => ({ trace: span.spanContext().traceId, span: span.spanContext().spanId, parent: span.parentSpanContext?.spanId ?? span.parentSpanId ?? "" });
    (async () => { ${body} })().then((result) => console.log(JSON.stringify(result)), (error) => { console.error(error); process.exit(1); });`;
  const result = spawnSync(process.execPath, ["-e", source], { cwd: SDK_ROOT, encoding: "utf8", env: { ...process.env, OTEL_EXPORTER_OTLP_ENDPOINT: "", OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "" } });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

describe("a nomi scope and a framework's OpenTelemetry spans", () => {
  test("a framework span started inside a scope is the scope's child, in its trace", () => {
    const r = run(`
      const tracer = install();
      let framework;
      await observer.observe("turn", async () => {
        await new Promise((r) => setTimeout(r, 1));
        await tracer.startActiveSpan("chat model", { attributes: { "gen_ai.operation.name": "chat" } }, async (span) => {
          framework = ids(span);
          // A nomi tool scope inside the framework's span takes that span as parent.
          await observer.tool("lookup", async () => undefined);
          span.end();
        });
        await observer.observe("after", async () => undefined);
      });
      return { framework, turn: named("turn"), lookup: named("lookup"), after: named("after") };`);
    assert.equal(r.framework.trace, r.turn.trace_id);
    assert.equal(r.framework.parent, r.turn.span_id);
    assert.equal(r.lookup.trace_id, r.turn.trace_id);
    assert.equal(r.lookup.parent_span_id, r.framework.span);
    assert.equal(r.after.parent_span_id, r.turn.span_id);
  });

  test("with no scope open, a nomi scope adopts a current GenAI span, and only a GenAI span", () => {
    const r = run(`
      const tracer = install();
      let genai, http;
      await tracer.startActiveSpan("execute_tool x", { attributes: { "gen_ai.operation.name": "execute_tool" } }, async (span) => {
        genai = ids(span);
        await observer.tool("inside-genai", async () => undefined);
        span.end();
      });
      await tracer.startActiveSpan("GET /orders", async (span) => {
        http = ids(span);
        await observer.observe("inside-http", async () => undefined);
        span.end();
      });
      return { genai, http, a: named("inside-genai"), b: named("inside-http") };`);
    assert.equal(r.a.trace_id, r.genai.trace);
    assert.equal(r.a.parent_span_id, r.genai.span);
    // The application's own trace is left alone: a new run, not re-parented.
    assert.notEqual(r.b.trace_id, r.http.trace);
    assert.equal(r.b.parent_span_id, "");
  });

  test("a scope opened inside the application's own trace does not take over its context", () => {
    const r = run(`
      const tracer = install();
      let inner;
      await tracer.startActiveSpan("GET /orders", async (http) => {
        await observer.observe("turn", async () => {
          await tracer.startActiveSpan("db query", async (span) => { inner = ids(span); span.end(); });
        });
        http.end();
        inner.http = ids(http);
      });
      return { inner, turn: named("turn") };`);
    assert.equal(r.inner.trace, r.inner.http.trace);
    assert.equal(r.inner.parent, r.inner.http.span);
    assert.notEqual(r.turn.trace_id, r.inner.http.trace);
  });

  test("without a recording tracer provider nothing is made current", () => {
    const r = run(`
      context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
      let active = "unset";
      await observer.observe("turn", async () => { active = trace.getActiveSpan() === undefined; });
      return { active, turn: named("turn") };`);
    // No current span means no instrumented client can add a traceparent header.
    assert.equal(r.active, true);
    assert.equal(r.turn.parent_span_id, "");
  });

  test("with a recording provider the scope is the current span: sampled, not recording", () => {
    const r = run(`
      install();
      let seen;
      await observer.observe("turn", async () => {
        const span = trace.getActiveSpan();
        seen = { ...ids(span), recording: span.isRecording(), flags: span.spanContext().traceFlags };
      });
      const after = trace.getActiveSpan() === undefined;
      return { seen, after, turn: named("turn"), exported: exporter.getFinishedSpans().length };`);
    assert.equal(r.seen.trace, r.turn.trace_id);
    assert.equal(r.seen.span, r.turn.span_id);
    assert.equal(r.seen.recording, false);
    assert.equal(r.seen.flags, 1);
    assert.equal(r.after, true);
    assert.equal(r.exported, 0);
  });

  test("an exporter that sends to this nomi is named on the run's first event", () => {
    const r = run(`
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:9";
      await observer.observe("turn", async () => observer.observe("step", async () => undefined));
      process.env.OTEL_EXPORTER_OTLP_ENDPOINT = "http://127.0.0.1:4318";
      await observer.observe("elsewhere", async () => undefined);
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT = "http://localhost:9/v1/traces";
      client.batchedRoutes.add("claude_code");
      await observer.observe("traces-endpoint", async () => undefined);
      return { turn: named("turn"), step: named("step"), elsewhere: named("elsewhere"), traces: named("traces-endpoint") };`);
    assert.deepEqual(r.turn.metadata.batched_telemetry, ["opentelemetry_spans"]);
    assert.ok(!("batched_telemetry" in r.step.metadata)); // only the run's first event
    assert.ok(!("batched_telemetry" in r.elsewhere.metadata));
    assert.deepEqual(r.traces.metadata.batched_telemetry, ["claude_code", "opentelemetry_spans"]);
  });
});

test("without @opentelemetry/api installed the SDK works and attaches nothing", () => {
  // Module resolution is made to fail for the package, as when it is not installed.
  const source = `
    const Module = require("node:module");
    const resolve = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
      if (request.startsWith("@opentelemetry/")) throw Object.assign(new Error("Cannot find module"), { code: "MODULE_NOT_FOUND" });
      return resolve.call(this, request, ...rest);
    };
    const { Client, Observer } = require("runnomi-sdk");
    const rows = [];
    const client = new Client("http://127.0.0.1:9", "x".repeat(32), "app");
    client._enqueue = (kind, payload) => (rows.push(kind), true);
    const observer = new Observer(client);
    observer.observe("turn", () => observer.tool("t", () => 1));
    console.log(JSON.stringify(rows));`;
  const result = spawnSync(process.execPath, ["-e", source], { cwd: SDK_ROOT, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ["lifecycle", "lifecycle", "traces", "traces"]);
});
