// Failures are recorded truthfully (manual route). A small agent fails in one way
// per case, as its own process; each assertion is about what the receiver stored,
// read back the way a developer reads it (the home's API, through the nomi CLI):
// the error type and HTTP status where there is one, a cancelled run as cancelled
// and not as an error, a killed run as not finished and never as succeeded, and
// unknown values absent rather than zero.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { FixtureServer } from "../test-support/fixture-server.mjs";
import { freePort, Home, nomiProgram, receiverProgram, SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";

const AGENT = join(SDK_ROOT, "test/agents/failing.mjs");
const skip = nomiProgram() && receiverProgram() ? false : "needs the nomi and nomi-receiver programs: set NOMI_BIN and NOMI_RECEIVER";

describe("failures recorded truthfully: the manual route", { skip }, () => {
  const tmp = temporaryFolder("nomi-ts-failures-");
  let home;
  const runs = {};

  /** Run the agent for one case; returns what it printed. `kill` ends it with SIGKILL once it says it is ready. */
  async function agent(kind, steps, { profile = "dev", kill = false, refused = false } = {}) {
    const server = await FixtureServer.start(steps);
    const modelUrl = refused ? `http://127.0.0.1:${await freePort()}` : server.base;
    try {
      const child = spawn(process.execPath, [AGENT, kind], {
        cwd: SDK_ROOT,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, APP_MODEL_URL: modelUrl, APP_NOMI_ENABLED: "1", APP_NOMI_ENDPOINT: home.endpoint, APP_NOMI_TOKEN_FILE: home.tokenFile, APP_NOMI_PROFILE: profile },
      });
      let out = "";
      let err = "";
      child.stderr.on("data", (c) => (err += c));
      child.stdout.on("data", (c) => {
        out += c;
        if (kill && out.includes("ready to be killed")) child.kill("SIGKILL");
      });
      const [code, signal] = await new Promise((done) => child.on("close", (c, s) => done([c, s])));
      return { out: out.trim().split("\n").pop(), err, code, signal, requests: server.requests.length };
    } finally {
      await server.stop();
    }
  }

  before(async () => {
    home = await Home.start(tmp.folder);
    const cases = [
      ["connection_refused", [], { refused: true }],
      ["dropped", [{ drop: true }]],
      ["timeout", [{ hang: true }]],
      ["http_400", [{ status: 400 }]],
      ["http_429", [{ status: 429 }]],
      ["http_500", [{ status: 500 }]],
      ["http_500_metadata", [{ status: 500 }], { profile: "metadata" }],
      ["tool_throws", [{ text: "let me look" }]],
      ["cancelled", [{ hang: true }]],
      ["killed", [{ text: "let me look" }], { kill: true }],
      ["succeeds", [{ text: "A-1 was delivered." }]],
    ];
    for (const [kind, steps, options] of cases) runs[kind] = { process: await agent(kind, steps, options) };
    // Read everything back once the home has all of the runs.
    const stored = await home.runs(cases.length);
    for (const run of stored) {
      const trace = run.freshness.trace_id;
      const explained = await home.read("explain", "-trace", trace);
      const kind = explained.run.agent;
      Object.assign(runs[kind], { summary: run.summary, explained, steps: Object.fromEntries(explained.steps.map((s) => [s.name, s])) });
    }
    runs.failures = await home.read("failures", "-limit", "100");
    if (process.env.NOMI_TEST_DUMP) for (const kind of process.env.NOMI_TEST_DUMP.split(",")) console.log(kind, JSON.stringify(runs[kind].explained ?? runs[kind], null, 1));
  });
  after(async () => {
    await home?.stop();
    tmp.cleanup();
  });

  const failed = (kind, type, status) => {
    const run = runs[kind];
    assert.equal(run.process.code, 0, run.process.err);
    assert.equal(run.process.out, `threw ${type}`);
    assert.equal(run.explained.run.outcome, "root_reported_failure");
    const call = run.steps.model_call;
    assert.equal(call.observed.status, "reported_error");
    assert.equal(call.observed.error.type, type);
    // The status is there when the failure had one, and absent (not 0) when it had none.
    if (status === undefined) assert.ok(!("status_code" in call.observed.error), JSON.stringify(call.observed.error));
    else assert.equal(call.observed.error.status_code, status);
    // No reply: no returned model, no tokens, no stop reason. Unknown, never zero.
    assert.equal(call.observed.model.requested, "claude-sonnet-5-5");
    assert.equal(call.observed.model.returned, null);
    assert.ok(!("tokens" in call.observed) && !("usage" in call.observed), JSON.stringify(call.observed));
    assert.equal(run.explained.run.tokens, "unknown");
    assert.equal(run.explained.run.model_calls_without_usage, 1);
    assert.deepEqual(run.explained.run.usage_by_model, {});
    assert.ok(run.explained.unknowns.includes("token usage was not reported"));
    // The failing step is the model call, not only the turn around it.
    assert.equal(run.explained.first_failure.span_id, call.span_id);
    assert.equal(run.steps.turn.observed.status, "reported_error");
    // What the application asked for is still there.
    assert.equal(call.observed.tokens_output_limit_requested, 64);
    return run;
  };

  test("the model provider refuses the connection", () => {
    const run = failed("connection_refused", "APIConnectionError");
    assert.match(run.steps.model_call.observed.error.message, /Connection error/);
  });

  test("the connection is dropped mid-response", () => {
    // The official client (1.12.0) lets the failed body read through as fetch's own
    // TypeError ("terminated"); what the application caught is what is recorded.
    const run = failed("dropped", "TypeError");
    assert.equal(run.process.requests, 1);
    assert.equal(run.steps.model_call.observed.error.message, "terminated");
  });

  test("the model provider never answers and the client times out", () => {
    failed("timeout", "APIConnectionTimeoutError");
  });

  test("HTTP 4xx: the client's error type and the status", () => {
    failed("http_400", "BadRequestError", 400);
    failed("http_429", "RateLimitError", 429);
  });

  test("HTTP 5xx: the client's error type and the status", () => {
    const run = failed("http_500", "InternalServerError", 500);
    assert.match(run.steps.model_call.observed.error.message, /^500 /);
    // The client's own retries are not reported by the JavaScript clients: said, not counted.
    assert.equal(run.steps.model_call.observed.provider_attempts, "unknown");
  });

  test("under the metadata profile the type and status are recorded, the message is not", () => {
    const run = failed("http_500_metadata", "InternalServerError", 500);
    const error = run.steps.model_call.observed.error;
    assert.ok(!JSON.stringify(error).includes("fixture failure"), JSON.stringify(error));
    assert.ok(!("input" in run.steps.model_call.observed));
  });

  test("a tool that throws: the tool step failed, the model call before it did not", () => {
    const run = runs.tool_throws;
    assert.equal(run.process.out, "threw RangeError");
    assert.equal(run.explained.run.outcome, "root_reported_failure");
    const tool = run.steps.lookup_order;
    assert.equal(tool.observed.status, "reported_error");
    assert.equal(tool.observed.error.type, "RangeError");
    assert.equal(tool.observed.error.message, "order A-1 not found");
    assert.ok(!("status_code" in tool.observed.error));
    assert.equal(tool.observed.kind, "tool");
    assert.deepEqual(tool.declared.action, { action_id: "lookup:A-1", attempt_id: "1", result: "execution_failed" });
    assert.equal(run.explained.first_failure.span_id, tool.span_id);
    const call = run.steps.model_call;
    assert.equal(call.observed.status, "reported_success");
    assert.equal(call.observed.model.returned, "fixture-model-2026-01-01");
    assert.equal(run.explained.run.tokens !== "unknown", true);
  });

  test("a cancelled run is cancelled, not an error", () => {
    const run = runs.cancelled;
    assert.equal(run.process.out, "threw APIUserAbortError");
    assert.equal(run.summary.outcome, "root_reported_cancellation");
    assert.equal(run.explained.run.outcome, "root_reported_cancellation");
    assert.equal(run.explained.run.error_spans, "0");
    assert.equal(run.steps.turn.observed.status, "explicit_cancellation");
    assert.equal(run.steps.model_call.observed.status, "explicit_cancellation");
    // It is not among the failed runs.
    assert.ok(!runs.failures.runs.some((r) => r.agent === "cancelled"), "a cancelled run is not listed as a failure");
  });

  test("a process killed mid-run is shown as not finished, never as succeeded", () => {
    const run = runs.killed;
    assert.equal(run.process.signal, "SIGKILL");
    const outcome = run.explained.run.outcome;
    assert.ok(!/success/.test(outcome), outcome);
    assert.equal(outcome, "not_observed");
    // No end was recorded, so no duration: null, not 0.
    assert.equal(run.explained.run.duration_ms, null);
    // The model call that ended before the kill is recorded with its tokens...
    assert.equal(run.steps.model_call.observed.status, "reported_success");
    // ...the tool call that was running and the turn around it have a start and no end.
    for (const name of ["slow_tool", "turn"]) {
      assert.equal(run.steps[name].observed.status, "completion_not_observed", name);
      assert.ok(!("duration_ms" in run.steps[name].observed), name);
      assert.ok(!("error" in run.steps[name].observed), name);
    }
  });

  test("a run that succeeds, beside them: success, with its tokens", () => {
    const run = runs.succeeds;
    assert.equal(run.process.out, "returned");
    assert.equal(run.explained.run.outcome, "root_reported_success");
    const call = run.steps.model_call;
    assert.equal(call.observed.status, "reported_success");
    assert.ok(!("error" in call.observed));
    assert.deepEqual(run.explained.run.usage_by_model, { "fixture-model-2026-01-01": { input_tokens: "100", output_tokens: "10" } });
  });

  test("the failures list has the failed runs and the one that never finished, and no other", () => {
    const listed = Object.fromEntries(runs.failures.runs.map((r) => [r.agent, r.outcome]));
    assert.deepEqual(Object.keys(listed).sort(), ["connection_refused", "dropped", "http_400", "http_429", "http_500", "http_500_metadata", "killed", "timeout", "tool_throws"]);
    assert.equal(listed.killed, "not_observed");
    for (const [agent, outcome] of Object.entries(listed)) if (agent !== "killed") assert.equal(outcome, "root_reported_failure", agent);
  });
});
