// The provider helpers with the official JavaScript clients, against the local
// fixture endpoint: observer.anthropic, observer.chatCompletions, observer.responses.
// They take the call and its arguments; the client is neither wrapped nor patched.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { RAW_RESPONSE_NOT_OBSERVED, STREAM_NOT_OBSERVED } from "runnomi-sdk";

import { FixtureServer } from "../test-support/fixture-server.mjs";
import { capture } from "../test-support/wire.mjs";

const ATTEMPTS = "retries by the provider client are not reported on this route";
const last = (c) => c.spans().at(-1);

describe("observer.anthropic with @anthropic-ai/sdk", () => {
  const args = { model: "claude-sonnet-5-5", max_tokens: 64, system: "be brief", messages: [{ role: "user", content: "where is A-1?" }] };
  const withServer = async (steps, work, options = {}) => {
    const server = await FixtureServer.start(steps);
    try {
      return await work(new Anthropic({ apiKey: "fixture", baseURL: server.base, maxRetries: 0, ...options }), server);
    } finally {
      await server.stop();
    }
  };

  test("a reply: requested and returned model, tokens, stop reason, cap, response ID", async () => {
    await withServer([{ text: "A-1 was delivered." }, { calls: [["lookup_order", { order_id: "A-1" }]] }, { text: "cut off", stop: "max_tokens" }], async (client) => {
      const c = capture({ captureContent: true });
      const reply = await c.observer.anthropic((a) => client.messages.create(a), args);
      assert.equal(reply.content[0].text, "A-1 was delivered."); // the client's own parsed reply
      assert.equal(reply._request_id, "req_fixture_1");
      const span = last(c);
      const { source_data: source, code_location: where, code_version: version, duration_monotonic_ns: took, ...meta } = span.meta;
      assert.equal(version.source, "git"); // a root scope: it carries the code version
      assert.deepEqual(meta, {
        type: "response",
        provider: "anthropic",
        requested_model: "claude-sonnet-5-5",
        requested_max_output_tokens: 64,
        provider_attempts_unavailable: ATTEMPTS,
        usage: { input_tokens: 100, output_tokens: 10 },
        usage_state: "reported",
        returned_model: "fixture-model-2026-01-01",
        model: "fixture-model-2026-01-01",
        response_id: "msg_0",
        status: "end_turn",
        name: "model_call",
        framework: "manual/1",
        content_policy: "opt_in",
        client_durable: false,
        sampling: "no_inspector_sampling; upstream_unknown",
      });
      assert.equal(span.status, 1);
      assert.equal(where.function, "<anonymous>");
      assert.match(where.file, /test\/providers\.test\.mjs$/);
      assert.deepEqual(source, {
        instructions: { state: "captured", text: "be brief" },
        output: { state: "captured", text: "A-1 was delivered." },
        input: { state: "captured", text: '[{"role":"user","content":"where is A-1?"}]' },
      });
      await c.observer.anthropic((a) => client.messages.create(a), args);
      assert.equal(last(c).meta.status, "tool_use");
      assert.equal(last(c).meta.source_data.output.text, '{"tool_use": "lookup_order", "input": {"order_id": "A-1"}}');
      // A reply cut off at the cap: the stop reason says so, beside the cap asked for.
      await c.observer.anthropic((a) => client.messages.create(a), args);
      assert.deepEqual([last(c).meta.status, last(c).meta.requested_max_output_tokens], ["max_tokens", 64]);
    });
  });

  test("the helper sends nothing of its own: the same request as without it", async () => {
    await withServer([{ text: "one" }, { text: "two" }], async (client, server) => {
      const c = capture();
      await client.messages.create(args);
      await c.observer.observe("turn", () => c.observer.anthropic((a) => client.messages.create(a), args));
      const [plain, observed] = server.requests;
      assert.deepEqual(observed.body, plain.body);
      assert.deepEqual(Object.keys(observed.headers).sort(), Object.keys(plain.headers).sort());
      for (const name of Object.keys(plain.headers)) assert.equal(observed.headers[name], plain.headers[name], name);
      assert.ok(!("traceparent" in observed.headers));
    });
  });

  test(".withResponse(): the application still gets its response and headers; the body is recorded", async () => {
    await withServer([{ text: "hello" }], async (client) => {
      const c = capture();
      const result = await c.observer.anthropic((a) => client.messages.create(a).withResponse(), args);
      assert.equal(result.response.headers.get("request-id"), "req_fixture_1");
      assert.equal(result.data.content[0].text, "hello");
      assert.deepEqual([last(c).meta.status, last(c).meta.response_id, last(c).meta.usage.output_tokens], ["end_turn", "msg_0", 10]);
    });
  });

  test(".asResponse(): the unread response is returned untouched and the step says the reply was not observed", async () => {
    await withServer([{ text: "hello" }], async (client) => {
      const c = capture();
      const raw = await c.observer.anthropic((a) => client.messages.create(a).asResponse(), args);
      assert.equal(raw.bodyUsed, false);
      assert.equal((await raw.json()).content[0].text, "hello");
      assert.equal(last(c).meta.reply_not_observed, RAW_RESPONSE_NOT_OBSERVED);
      assert.equal(last(c).status, 0); // no status: not success, not error
      assert.ok(!("usage" in last(c).meta) && !("usage_state" in last(c).meta) && !("status" in last(c).meta));
    });
  });

  test("a stream is returned untouched; the step says its reply was not observed", async () => {
    await withServer([{ text: "streamed words" }], async (client) => {
      const c = capture({ captureContent: true });
      const stream = await c.observer.anthropic((a) => client.messages.create(a), { ...args, stream: true });
      // The step ended when the stream was opened; nothing of it was read.
      const span = last(c);
      assert.equal(span.meta.reply_not_observed, STREAM_NOT_OBSERVED);
      assert.equal(span.status, 0);
      assert.ok(!("usage" in span.meta) && !("status" in span.meta) && !("returned_model" in span.meta));
      assert.ok(!("output" in span.meta.source_data));
      // The application reads every event itself, afterwards.
      const events = [];
      for await (const event of stream) events.push(event.type);
      assert.deepEqual(events, ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"]);
    });
  });

  test("a stream recorded by the application with modelCall() and finish()", async () => {
    await withServer([{ text: "streamed words" }], async (client) => {
      const c = capture({ captureContent: true });
      const text = await c.observer.modelCall("claude-sonnet-5-5", { provider: "anthropic", input: args.messages, maxOutputTokens: 64 }, async (call) => {
        const stream = client.messages.stream(args);
        const message = await stream.finalMessage();
        call.finish({ output: message.content[0].text, usage: message.usage, returnedModel: message.model, responseId: message.id, status: message.stop_reason });
        return message.content[0].text;
      });
      assert.equal(text, "streamed words");
      const meta = last(c).meta;
      assert.deepEqual([meta.status, meta.returned_model, meta.usage.input_tokens, meta.usage.output_tokens], ["end_turn", "fixture-model-2026-01-01", 100, 10]);
      assert.equal(last(c).status, 1);
    });
  });

  test("failed calls: the client's error, unchanged, with its type and status recorded", async () => {
    await withServer([{ status: 500 }, { status: 429 }, { status: 401 }], async (client) => {
      const c = capture();
      for (const [type, status] of [["InternalServerError", 500], ["RateLimitError", 429], ["AuthenticationError", 401]]) {
        let caught;
        await c.observer.anthropic((a) => client.messages.create(a), args).catch((error) => (caught = error));
        assert.equal(caught.constructor.name, type);
        assert.equal(caught.status, status);
        const span = last(c);
        assert.equal(span.status, 2);
        assert.deepEqual(span.meta.source_data.error, { type, status_code: status, message: { state: "omitted", reason: "inspector_policy" } });
        assert.equal(span.meta.provider_attempts_unavailable, ATTEMPTS);
        assert.ok(!("usage" in span.meta) && !("usage_state" in span.meta) && !("returned_model" in span.meta));
      }
    });
  });

  test("the client's own retries are not reported by the client: recorded as unknown, never counted", async () => {
    await withServer([{ status: 500 }, { status: 500 }, { text: "third time" }], async (client, server) => {
      const c = capture();
      const reply = await c.observer.anthropic((a) => client.messages.create(a), args);
      assert.equal(reply.content[0].text, "third time");
      assert.equal(server.requests.length, 3);
      assert.deepEqual(server.requests.map((r) => r.headers["x-stainless-retry-count"]), ["0", "1", "2"]);
      const meta = last(c).meta;
      assert.equal(meta.provider_attempts_unavailable, ATTEMPTS);
      assert.ok(!("provider_attempts" in meta));
      assert.equal(c.spans().length, 1); // one step for the one call the application made
    }, { maxRetries: 2 });
  });

  test("an aborted call is recorded as cancelled", async () => {
    await withServer([{ hang: true }], async (client) => {
      const c = capture();
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 50);
      await assert.rejects(c.observer.anthropic((a) => client.messages.create(a, { signal: controller.signal }), args), { name: "Error", constructor: { name: "APIUserAbortError" } }).catch(async () => undefined);
      assert.deepEqual(c.events().filter((e) => e.kind === "cancelled").map((e) => e.metadata.name), ["model_call"]);
      assert.equal(last(c).meta.source_data.error.type, "APIUserAbortError");
    });
  });
});

const openaiVersions = [["openai 6", OpenAI]];
if (Number(process.versions.node.split(".")[0]) >= 22) openaiVersions.push(["openai 7", (await import("openai-v7")).default]);

for (const [label, Client] of openaiVersions) {
  describe(`observer.chatCompletions and observer.responses with ${label}`, () => {
    let server;
    let client;
    before(async () => {
      server = await FixtureServer.start([]);
      client = new Client({ apiKey: "fixture", baseURL: server.url, maxRetries: 0 });
    });
    after(() => server.stop());
    const chat = { model: "gpt-5", max_completion_tokens: 32, messages: [{ role: "user", content: "hi" }] };

    test("chat completions: tokens under OpenAI's names, the finish reason, where it was sent", async () => {
      server.steps = [];
      server.requests.length = 0;
      const c = capture({ captureContent: true });
      const reply = await c.observer.chatCompletions((a) => client.chat.completions.create(a), chat, { client });
      assert.equal(reply.choices[0].message.content, "done");
      const meta = last(c).meta;
      assert.deepEqual(meta.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110 });
      assert.deepEqual([meta.type, meta.status, meta.requested_model, meta.returned_model, meta.response_id, meta.requested_max_output_tokens], ["response", "stop", "gpt-5", "fixture-model-2026-01-01", "chatcmpl_0", 32]);
      // Not api.openai.com: the provider is unknown and the endpoint says where it went.
      assert.ok(!("provider" in meta));
      assert.equal(meta.provider_endpoint, `127.0.0.1:${server.port}`);
      assert.equal(meta.source_data.output.text, "done");
      // A provider the application names is kept; without the client nothing is known.
      await c.observer.chatCompletions((a) => client.chat.completions.create(a), { ...chat, max_completion_tokens: undefined, max_tokens: 16 }, { provider: "openrouter", client });
      assert.deepEqual([last(c).meta.provider, last(c).meta.provider_endpoint, last(c).meta.requested_max_output_tokens], ["openrouter", undefined, 16]);
      await c.observer.chatCompletions((a) => client.chat.completions.create(a), { model: "gpt-5", messages: chat.messages });
      assert.ok(!("provider" in last(c).meta) && !("provider_endpoint" in last(c).meta) && !("requested_max_output_tokens" in last(c).meta));
      const official = new Client({ apiKey: "fixture" });
      await c.observer.chatCompletions(async () => reply, chat, { client: official });
      assert.equal(last(c).meta.provider, "openai");
    });

    test("chat completions: tool calls as output, and a stream that is not observed", async () => {
      server.steps = [{ calls: [["lookup_order", { order_id: "A-1" }]] }, { text: "streamed" }];
      server.requests.length = 0;
      const c = capture({ captureContent: true });
      await c.observer.chatCompletions((a) => client.chat.completions.create(a), chat);
      assert.equal(last(c).meta.status, "tool_calls");
      assert.equal(last(c).meta.source_data.output.text, '{"tool_call": "lookup_order", "arguments": "{\\"order_id\\":\\"A-1\\"}"}');
      const stream = await c.observer.chatCompletions((a) => client.chat.completions.create(a), { ...chat, stream: true });
      assert.equal(last(c).meta.reply_not_observed, STREAM_NOT_OBSERVED);
      assert.equal(last(c).status, 0);
      assert.ok(!("usage" in last(c).meta));
      let text = "";
      for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? "";
      assert.equal(text, "streamed");
    });

    test("responses: usage with its details, status, response ID and reply text", async () => {
      server.steps = [];
      server.requests.length = 0;
      const c = capture({ captureContent: true });
      const reply = await c.observer.responses((a) => client.responses.create(a), { model: "gpt-5", instructions: "be brief", input: "hi", max_output_tokens: 40 }, { client });
      assert.equal(reply.output_text, "done");
      const meta = last(c).meta;
      assert.deepEqual(meta.usage, { input_tokens: 100, output_tokens: 10, total_tokens: 110, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } });
      assert.deepEqual([meta.name, meta.type, meta.status, meta.model, meta.returned_model, meta.response_id, meta.usage_state, meta.requested_max_output_tokens, meta.provider_endpoint], ["provider_request", "response", "completed", "fixture-model-2026-01-01", "fixture-model-2026-01-01", "resp_0", "reported", 40, `127.0.0.1:${server.port}`]);
      assert.equal(meta.provider_attempts_unavailable, ATTEMPTS);
      assert.deepEqual(Object.keys(meta.source_data).sort(), ["input", "instructions", "output"]);
      assert.equal(meta.source_data.output.text, "done");
    });

    test("a failed call: the client's error passes through, with type and status recorded", async () => {
      server.steps = [{ status: 503 }, { status: 400 }];
      server.requests.length = 0;
      const c = capture();
      const first = await c.observer.chatCompletions((a) => client.chat.completions.create(a), chat).catch((e) => e);
      assert.equal(first.status, 503);
      assert.deepEqual(last(c).meta.source_data.error, { type: "InternalServerError", status_code: 503, message: { state: "omitted", reason: "inspector_policy" } });
      const second = await c.observer.responses((a) => client.responses.create(a), { model: "gpt-5", input: "hi" }).catch((e) => e);
      assert.equal(second.status, 400);
      assert.deepEqual(last(c).meta.source_data.error, { type: "BadRequestError", status_code: 400, message: { state: "omitted", reason: "inspector_policy" } });
      assert.equal(last(c).status, 2);
    });
  });
}
