// Scopes over AsyncLocalStorage, declarations and the Observer's guarantees: the body
// runs once, its result and its errors pass through unchanged, and a failure inside
// nomi never reaches it.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { describe, test } from "node:test";

import { Observer } from "runnomi-sdk";

import { capture } from "../test-support/wire.mjs";

const tick = (ms = 1) => new Promise((done) => setTimeout(done, ms));
const byName = (spans) => Object.fromEntries(spans.map((s) => [s.meta.name, s]));

describe("scopes nest by asynchronous context", () => {
  test("sync and async bodies: the value comes back, parents are right", async () => {
    const c = capture();
    const sync = c.observer.observe("root", () => c.observer.observe("child", () => c.observer.observe("leaf", () => 41) + 1));
    assert.equal(sync, 42);
    const promise = c.observer.observe("aroot", async () => {
      await tick();
      return c.observer.observe("achild", async () => {
        await tick();
        return "done";
      });
    });
    assert.ok(promise instanceof Promise);
    assert.equal(await promise, "done");
    const spans = byName(c.spans());
    assert.equal(spans.root.parent, "");
    assert.equal(spans.child.parent, spans.root.span);
    assert.equal(spans.leaf.parent, spans.child.span);
    assert.equal(spans.achild.parent, spans.aroot.span);
    assert.equal(spans.achild.trace, spans.aroot.trace);
    assert.notEqual(spans.aroot.trace, spans.root.trace);
    // Every scope has a start event before it ends, with the same IDs.
    const starts = c.events().filter((e) => e.kind === "start");
    assert.equal(starts.length, 5);
    assert.deepEqual(starts.map((e) => e.span_id).sort(), Object.values(spans).map((s) => s.span).sort());
    assert.ok(Object.values(spans).every((s) => s.status === 1 && s.end >= s.start));
    assert.ok(spans.aroot.meta.duration_monotonic_ns >= 1_000_000);
  });

  test("Promise.all: concurrent runs keep their own scopes", async () => {
    const c = capture();
    await Promise.all(
      [0, 1, 2, 3, 4].map((n) =>
        c.observer.observe("run" + n, async () => {
          await tick(5 - n);
          await Promise.all([
            c.observer.observe(`run${n}-a`, async () => tick(n + 1)),
            c.observer.modelCall("m", { name: `run${n}-b` }, async () => tick(1)),
            c.observer.tool(`run${n}-c`, async () => tick(2)),
          ]);
        }),
      ),
    );
    const spans = byName(c.spans());
    assert.equal(new Set([0, 1, 2, 3, 4].map((n) => spans["run" + n].trace)).size, 5);
    for (const n of [0, 1, 2, 3, 4]) {
      for (const suffix of ["a", "b", "c"]) {
        assert.equal(spans[`run${n}-${suffix}`].parent, spans["run" + n].span);
        assert.equal(spans[`run${n}-${suffix}`].trace, spans["run" + n].trace);
      }
    }
    assert.equal(c.observer.current, null);
  });

  test("timers, callbacks, event emitters and streams started inside a scope stay in it", async () => {
    const c = capture();
    await c.observer.observe("root", async () => {
      await new Promise((done) => setTimeout(() => c.observer.observe("timer", () => done()), 2));
      await new Promise((done) => setImmediate(() => c.observer.observe("immediate", () => done())));
      await new Promise((done) => process.nextTick(() => c.observer.observe("tick", () => done())));
      await Promise.resolve().then(() => c.observer.observe("then", () => undefined));
      const emitter = new EventEmitter();
      emitter.on("go", () => c.observer.observe("emitted", () => undefined));
      emitter.emit("go");
      for await (const chunk of Readable.from(["x", "y"])) c.observer.observe("stream-" + chunk, () => undefined);
      await new Promise((done) => {
        const stream = Readable.from(["z"]);
        stream.on("data", (chunk) => c.observer.observe("data-" + chunk, () => undefined));
        stream.on("end", done);
      });
      async function* generate() {
        yield c.observer.observe("generated", () => 1);
      }
      for await (const _ of generate());
    });
    const spans = byName(c.spans());
    for (const name of ["timer", "immediate", "tick", "then", "emitted", "stream-x", "stream-y", "data-z", "generated"]) {
      assert.equal(spans[name].parent, spans.root.span, name);
    }
  });

  test("current, find, elapsedNs, update and declare", async () => {
    const c = capture();
    const o = c.observer;
    assert.equal(o.current, null);
    assert.equal(o.elapsedNs(), 0);
    o.update({ ignored: 1 }); // no scope open: a no-op
    await o.observe("outer", { scopeKey: "the-outer" }, async (outer) => {
      assert.equal(o.current, outer);
      await o.observe("inner", async (inner) => {
        assert.equal(o.current, inner);
        assert.equal(o.find("the-outer"), outer);
        assert.equal(o.find("inner"), inner);
        assert.equal(o.find("nothing"), null);
        await tick(2);
        assert.ok(o.elapsedNs() >= 1_000_000);
        o.update({ attempt: 2 });
        o.update(() => ({ late: true }), { scope: outer });
        o.update({ skipped: true }, { scope: null }); // an explicit null scope is a no-op
        o.declare((scope) => (scope.declared = "yes"));
        o.declare(() => {
          throw new Error("a declaration that fails");
        });
        o.update(() => {
          throw new Error("metadata that fails");
        });
      });
      assert.equal(o.current, outer);
    });
    const metas = c.metas();
    assert.equal(metas.inner.attempt, 2);
    assert.equal(metas.inner.declared, "yes");
    assert.equal(metas.outer.late, true);
    assert.ok(!("skipped" in metas.outer) && !("skipped" in metas.inner));
  });

  test("another observer's scopes are not this one's", async () => {
    const a = capture();
    const b = capture();
    await a.observer.observe("a-root", async () => {
      assert.equal(b.observer.current, null);
      await b.observer.observe("b-root", async () => {
        assert.notEqual(a.observer.current, b.observer.current);
        await a.observer.observe("a-inner", () => undefined);
      });
    });
    // b's scope is a root of its own (its client's trace); a's inner scope, opened
    // below another client's scope, is a new root too, as in the Python SDK.
    assert.equal(byName(b.spans())["b-root"].parent, "");
    assert.equal(byName(a.spans())["a-inner"].parent, "");
  });
});

describe("the application's errors pass through unchanged", () => {
  test("a sync throw and an async rejection: the same error object, recorded with its type", async () => {
    const c = capture({ captureContent: true });
    class TicketError extends Error {}
    const thrown = new TicketError("ticket 7 not found, password=hunter2hunter2");
    assert.throws(() => c.observer.observe("sync", () => { throw thrown; }), (e) => e === thrown);
    const rejected = new RangeError("out of range");
    await assert.rejects(c.observer.observe("async", async () => { await tick(); throw rejected; }), (e) => e === rejected);
    await assert.rejects(c.observer.observe("string", async () => { throw "just a string"; }), (e) => e === "just a string");
    const spans = byName(c.spans());
    assert.equal(spans.sync.status, 2);
    assert.deepEqual(spans.sync.meta.source_data.error, { type: "TicketError", message: { state: "captured", text: "ticket 7 not found, password=[redacted]", redactions: 1 } });
    assert.equal(spans.async.meta.source_data.error.type, "RangeError");
    assert.deepEqual(spans.string.meta.source_data.error, { type: "string", message: { state: "captured", text: "just a string" } });
    assert.equal(c.events().filter((e) => e.kind === "cancelled").length, 0);
  });

  test("without content capture the message is omitted, the type kept", () => {
    const c = capture();
    assert.throws(() => c.observer.observe("fails", () => { throw new TypeError("secret detail"); }));
    const meta = c.metas().fails;
    assert.deepEqual(meta.source_data.error, { type: "TypeError", message: { state: "omitted", reason: "inspector_policy" } });
    assert.ok(!JSON.stringify(c.rows.map(([, p]) => p.toString("latin1"))).includes("secret detail"));
    assert.equal(meta.content_policy, "metadata_only");
  });

  test("an error that carries an HTTP status records it", () => {
    const c = capture();
    const error = Object.assign(new Error("upstream"), { status: 503 });
    assert.throws(() => c.observer.observe("fails", () => { throw error; }));
    assert.equal(c.metas().fails.source_data.error.status_code, 503);
  });

  test("a cancelled body is recorded as cancelled", async () => {
    const c = capture();
    const controller = new AbortController();
    const waiting = c.observer.observe("aborted", async () => {
      await new Promise((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason)));
    });
    controller.abort();
    await assert.rejects(waiting, { name: "AbortError" });
    // A custom abort reason is recognised through the scope's own signal.
    const custom = new AbortController();
    const reason = new Error("user closed the tab");
    const second = c.observer.observe("aborted-custom", { signal: custom.signal }, async () => {
      await tick();
      custom.signal.throwIfAborted();
    });
    custom.abort(reason);
    await assert.rejects(second, (e) => e === reason);
    // The application says so itself.
    assert.throws(() => c.observer.observe("declared", (scope) => { scope.status = "cancelled"; throw new Error("stop"); }));
    // A timeout is an error, not a cancellation.
    await assert.rejects(c.observer.observe("timed-out", { signal: AbortSignal.timeout(1) }, async () => { await tick(5); AbortSignal.timeout(0).throwIfAborted?.(); throw new DOMException("too slow", "TimeoutError"); }));
    // Still a timeout when what the body throws on it is a client's abort error: the
    // scope's own signal timed out, and that decides.
    class APIUserAbortError extends Error {}
    await assert.rejects(c.observer.observe("timed-out-client", { signal: AbortSignal.timeout(1) }, async () => { await tick(5); throw new APIUserAbortError("Request was aborted."); }));
    const cancelled = c.events().filter((e) => e.kind === "cancelled").map((e) => e.metadata.name);
    assert.deepEqual(cancelled, ["aborted", "aborted-custom", "declared"]);
    const spans = byName(c.spans());
    assert.equal(spans.aborted.status, 2);
    assert.equal(spans.aborted.meta.source_data.error.type, "AbortError");
    assert.equal(spans["timed-out"].meta.source_data.error.type, "TimeoutError");
  });

  test("expected errors end the scope as deferred, not failed, and are rethrown", async () => {
    class RateLimitWait extends Error {}
    const c = capture({}, { expected: [RateLimitWait] });
    const pause = new RateLimitWait("later");
    let finished = 0;
    await assert.rejects(c.observer.observe("paused", { onFinish: () => (finished += 1) }, async () => { throw pause; }), (e) => e === pause);
    assert.throws(() => c.observer.observe("failed", () => { throw new Error("real"); }));
    const spans = byName(c.spans());
    assert.equal(spans.paused.status, 1);
    assert.deepEqual(spans.paused.meta.deferred, { type: "RateLimitWait" });
    assert.ok(!("source_data" in spans.paused.meta));
    assert.equal(spans.failed.status, 2);
    assert.equal(finished, 1);
  });
});

describe("nomi's own failures never reach the body", () => {
  test("a disabled observer runs the body once and records nothing", async () => {
    const o = new Observer();
    let calls = 0;
    assert.equal(o.observe("x", (scope) => { calls += 1; scope.any = 1; return 5; }), 5);
    assert.equal(await o.modelCall("m", async (call) => { calls += 1; call.finish({ output: "x" }); return 6; }), 6);
    assert.equal(o.tool("t", (call) => { calls += 1; call.result(1); call.effect("committed", "r"); return 7; }), 7);
    assert.equal(o.anthropic((args) => { calls += 1; return args.model; }, { model: "m" }), "m");
    o.decision("x");
    o.update({ a: 1 });
    assert.equal(o.idle("no_work"), false);
    assert.equal(o.explain("developer_plan", "x"), undefined);
    assert.equal(await o.close(), true);
    assert.equal(calls, 4);
    assert.equal(o.setup, "disabled");
  });

  test("telemetry that throws at every step leaves the result and the errors as they were", async () => {
    const c = capture();
    const boom = () => { throw new Error("telemetry failure"); };
    c.client.lifecycle = boom;
    c.client.completed = boom;
    c.client.withBatched = boom;
    assert.equal(c.observer.observe("ok", () => 1), 1);
    assert.equal(await c.observer.observe("ok-async", async () => 2), 2);
    const error = new Error("application");
    assert.throws(() => c.observer.observe("fail", () => { throw error; }), (e) => e === error);
    const o = new Observer(c.client, { metadataFilter: boom });
    assert.equal(o.observe("filtered", { metadata: { a: 1 } }, () => 3), 3);
    assert.equal(c.observer.observe(boom, () => 4), 4);
    assert.equal(c.observer.observe("callbacks", { metadata: boom, declarations: boom, onFinish: boom, onError: boom }, () => 5), 5);
    assert.throws(() => c.observer.observe("callbacks-fail", { onFinish: boom, onError: boom }, () => { throw error; }), (e) => e === error);
    assert.equal(c.observer.tool("t", { actionId: { toString: boom } }, () => 6), 6);
    assert.equal(c.observer.modelCall("m", (call) => { call.finish({ usage: { get input_tokens() { return boom(); } } }); return 7; }), 7);
    c.observer.decision({ toString: boom });
    assert.ok(c.client.diagnostics().callback_errors >= 1);
  });

  test("metadata that is not plain data loses the scope's telemetry, not the body", () => {
    const c = capture();
    class Custom {}
    assert.equal(c.observer.observe("odd", { metadata: { thing: new Custom(), big: "x".repeat(100000) } }, () => 9), 9);
    assert.equal(c.spans().length, 0);
    assert.equal(c.client.diagnostics().callback_errors, 1);
  });

  test("the body runs exactly once, sync or async, pass or fail", async () => {
    const c = capture();
    let runs = 0;
    c.observer.observe("a", () => { runs += 1; });
    await c.observer.observe("b", async () => { runs += 1; });
    try { c.observer.observe("c", () => { runs += 1; throw new Error("x"); }); } catch {}
    await c.observer.observe("d", async () => { runs += 1; throw new Error("x"); }).catch(() => undefined);
    assert.equal(runs, 4);
  });
});

describe("declarations", () => {
  test("decisions and issues: labels on the scope, the reason as redacted content", () => {
    const c = capture({ captureContent: true });
    c.observer.observe("triage", () => {
      c.observer.decision("refund_declined", "customer said password=hunter2hunter2");
      c.observer.decision("  validator   rejected\ndraft ", null, { kind: "issue" });
      c.observer.decision("x".repeat(100), undefined, { kind: "nonsense" });
      for (let i = 0; i < 20; i++) c.observer.decision("d" + i);
    });
    const meta = c.metas().triage;
    assert.equal(meta.decisions.length, 16);
    assert.deepEqual(meta.decisions.slice(0, 3), ["refund_declined", "validator rejected draft", "x".repeat(64)]);
    assert.deepEqual(meta.issues, ["validator rejected draft"]);
    const explanations = c.events().filter((e) => e.kind === "explanation");
    assert.equal(explanations.length, 23);
    const first = explanations[0].metadata;
    assert.equal(first.category, "developer_decision");
    assert.equal(first.decision_kind, "result");
    assert.equal(first.origin, "application_provided");
    assert.equal(first.source_surface, "Inspector.explain");
    assert.equal(first.explanation_version, 1);
    assert.match(first.explanation_id, /^[0-9a-f]{32}$/);
    assert.deepEqual(first.content, { state: "captured", redactions: 1, text: "refund_declined: customer said password=[redacted]" });
    assert.equal(explanations[1].metadata.decision_kind, "issue");
    assert.equal(explanations[2].metadata.decision_kind, "result");
    assert.equal(explanations[0].span_id, c.spans()[0].span);
  });

  test("under the metadata profile a decision's reason is not sent", () => {
    const c = capture();
    c.observer.observe("triage", () => c.observer.decision("declined", "the private reason"));
    const [explanation] = c.events().filter((e) => e.kind === "explanation");
    assert.deepEqual(explanation.metadata.content, { state: "omitted", reason: "inspector_policy" });
    assert.ok(!c.rows.some(([, p]) => p.toString("utf8").includes("private reason")));
    assert.deepEqual(c.metas().triage.decisions, ["declined"]);
  });

  test("tools: effects, attempts of one action, a reused result, a failed attempt", () => {
    const c = capture({ captureContent: true });
    const o = c.observer;
    o.tool("issue_refund", { arguments: { order: 81 }, actionId: "refund:81", attempt: "1" }, (call) => {
      call.result({ id: "r1" });
      call.effect("committed", "payments:r1");
    });
    assert.throws(() => o.tool("issue_refund", { actionId: "refund:82", attempt: "1" }, () => { throw new Error("declined"); }));
    assert.throws(() => o.tool("issue_refund", { actionId: "refund:82", attempt: "2" }, (call) => { call.effect("unknown", "payments:?"); throw new Error("timeout"); }));
    o.tool("issue_refund", { actionId: "refund:82", attempt: "3" }, (call) => call.reused("payments", "refund", "r9"));
    o.tool("lookup", { actionId: "lookup:1" }, () => undefined);
    o.tool("plain", () => undefined);
    o.tool("bad-effect", { actionId: "x" }, (call) => call.effect("exploded", "ref"));
    const spans = c.spans();
    const actions = spans.map((s) => s.meta.logical_action);
    assert.deepEqual(actions[0], { action_id: "refund:81", attempt_id: "1", role: "execution", result: "completed", effect: { state: "committed", authority: "application", reference: "payments:r1" } });
    assert.deepEqual(actions[1], { action_id: "refund:82", attempt_id: "1", role: "execution", result: "execution_failed" });
    assert.deepEqual(actions[2], { action_id: "refund:82", attempt_id: "2", role: "execution", result: "effect_unknown", effect: { state: "unknown", authority: "application", reference: "payments:?" } });
    assert.deepEqual(actions[3], { action_id: "refund:82", attempt_id: "3", role: "request", result: "reused", reuse_of: { namespace: "payments", kind: "refund", value: "r9" } });
    assert.match(actions[4].attempt_id, /^[0-9a-f]{32}$/);
    assert.equal(actions[5], undefined);
    assert.deepEqual(actions[6], { action_id: "x", attempt_id: actions[6].attempt_id, role: "execution", result: "completed" });
    assert.equal(spans[0].meta.type, "function");
    assert.equal(spans[0].meta.tool, "issue_refund");
    assert.equal(spans[0].name, "function");
    assert.deepEqual(spans[0].meta.source_data, { input: { state: "captured", text: '{"order":81}' }, output: { state: "captured", text: '{"id":"r1"}' } });
    assert.deepEqual([spans[1].status, spans[2].status, spans[3].status], [2, 2, 1]);
  });

  test("model calls: unknown counters are left out, never zero", () => {
    const c = capture({ captureContent: true });
    const o = c.observer;
    o.modelCall("llama-3-8b", { provider: "ollama", input: "hi", instructions: "be brief", maxOutputTokens: 64 }, (call) =>
      call.finish({ output: "hello", reasoning: "thinking", usage: { prompt_eval_count: 7, eval_count: 3, load_duration: 99 }, returnedModel: "llama-3-8b-q4", responseId: "r-1", status: "stop" }),
    );
    o.modelCall("m", (call) => call.finish({ usage: { input_tokens: 0, output_tokens: -1, total_tokens: 1.5, cached_input_tokens: 2, reasoning_tokens: "3" } }));
    o.modelCall("m", { maxOutputTokens: 0 }, (call) => call.finish({ output: "no usage at all" }));
    o.modelCall("not a valid identifier!", { provider: "also bad!" }, () => undefined);
    const [full, partial, none, unfinished] = c.spans().map((s) => s.meta);
    assert.deepEqual(full.usage, { input_tokens: 7, output_tokens: 3 });
    assert.equal(full.usage_state, "reported");
    assert.deepEqual(full.usage_keys_not_read, ["load_duration"]);
    assert.deepEqual([full.type, full.provider, full.requested_model, full.returned_model, full.model, full.response_id, full.status, full.requested_max_output_tokens], ["response", "ollama", "llama-3-8b", "llama-3-8b-q4", "llama-3-8b-q4", "r-1", "stop", 64]);
    assert.deepEqual(Object.keys(full.source_data).sort(), ["input", "instructions", "output", "reasoning"]);
    assert.deepEqual(partial.usage, { input_tokens: 0, input_tokens_details: { cached_tokens: 2 } });
    assert.ok(!("usage" in none) && none.usage_state === "missing");
    assert.ok(!("requested_max_output_tokens" in none) && !("requested_max_output_tokens" in partial));
    assert.ok(!("usage_state" in unfinished) && !("provider" in unfinished) && !("requested_model" in unfinished));
  });

  test("workflow, group and step are kept outside the metadata filter", () => {
    const c = capture({}, { metadataFilter: (data) => Object.fromEntries(Object.entries(data).filter(([k]) => k === "ticket")) });
    c.observer.observe("handle", { metadata: { ticket: "T-1", customer_email: "a@example.com" }, workflow: "support", group: 42, step: " draft\n reply " }, () => undefined);
    const meta = c.metas().handle;
    assert.equal(meta.ticket, "T-1");
    assert.ok(!("customer_email" in meta));
    assert.deepEqual(meta.filtered_metadata_keys, ["customer_email"]);
    assert.equal(meta.workflow_name, "support");
    assert.equal(meta.step, "draft reply");
    assert.deepEqual(meta.session, { namespace: "support", session_id: "42", turn_id: "", turn_order: null });
    assert.deepEqual(c.observer.diagnostics().filtered_metadata, { customer_email: 1 });
  });

  test("idle: one event outside any run", () => {
    const c = capture();
    c.observer.observe("turn", () => {
      assert.equal(c.observer.idle("  rate   limited ", new Date("2026-12-01T10:00:00Z")), true);
    });
    assert.equal(c.observer.idle(""), false);
    assert.equal(c.observer.idle("x".repeat(100)), true);
    const [first, second] = c.events().filter((e) => e.kind === "producer");
    assert.deepEqual(first.metadata, { idle: { reason: "rate limited", until: "2026-12-01T10:00:00+00:00" }, client_durable: false });
    assert.notEqual(first.trace_id, c.spans()[0].trace);
    assert.equal(first.parent_span_id, "");
    assert.equal(second.metadata.idle.reason.length, 64);
  });

  test("explain: a plan on the current scope, or on an explicit one", () => {
    const c = capture({ captureContent: true });
    let id;
    c.observer.observe("choose", () => {
      id = c.observer.explain("developer_plan", "Read the supplied fixture.", { actionIds: ["read-1"], sourceTime: "2026-11-01T12:00:00Z" });
      c.observer.explain("developer_decision", "kept private", { contentAllowed: false });
    });
    assert.match(id, /^[0-9a-f]{32}$/);
    assert.equal(c.observer.explain("developer_plan", "outside any scope"), undefined); // guarded: no scope
    assert.equal(c.observer.explain("bogus", "x"), undefined);
    assert.throws(() => c.client.explain("developer_plan", "outside any scope"), /trace_id/);
    const [plan, decision] = c.events().filter((e) => e.kind === "explanation").map((e) => e.metadata);
    assert.equal(plan.explanation_id, id);
    assert.deepEqual(plan.source_time, { value: "2026-11-01T12:00:00Z", scope: "application_event", format: "RFC3339" });
    assert.deepEqual(plan.action_relationships, [{ kind: "application_declared", action_id: "read-1" }]);
    assert.deepEqual(plan.content, { state: "captured", text: "Read the supplied fixture." });
    assert.deepEqual(decision.content, { state: "omitted", reason: "application_policy" });
  });
});
