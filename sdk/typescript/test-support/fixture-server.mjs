// A deterministic local model endpoint for tests; the JavaScript counterpart of the
// Python tests' openai_server.py. No provider is ever contacted.
//
// A script is a list of steps, one per model request, in order:
//   { calls: [[name, arguments], ...] }   the model asks for tool calls
//   { text: "...", stop: "max_tokens" }   the model answers (stop is optional)
//   { status: 500, headers: {...} }       the request fails with that HTTP status
//   { drop: true }                        the connection is dropped mid-response
//   { hang: true }                        the request is accepted and never answered
// Any step may add { delayMs: n } to answer late. After the last step every request
// gets { text: "done" }. Anthropic Messages, OpenAI Chat Completions and OpenAI
// Responses are served, the first two streamed (server-sent events) when asked.
import { createServer } from "node:http";

const usageResponses = (index) => ({
  input_tokens: 100 + index,
  input_tokens_details: { cached_tokens: 0 },
  output_tokens: 10 + index,
  output_tokens_details: { reasoning_tokens: 0 },
  total_tokens: 110 + 2 * index,
});

function responsesBody(index, step, body) {
  const output = step.calls
    ? step.calls.map(([name, args], n) => ({ type: "function_call", id: `fc_${index}_${n}`, call_id: `call_${index}_${n}`, name, arguments: JSON.stringify(args), status: "completed" }))
    : [{ type: "message", id: `msg_${index}`, role: "assistant", status: "completed", content: [{ type: "output_text", text: step.text, annotations: [] }] }];
  return {
    id: `resp_${index}`, object: "response", created_at: Math.floor(Date.now() / 1000), model: "fixture-model-2026-01-01", status: "completed",
    error: null, incomplete_details: null, instructions: body.instructions ?? null, max_output_tokens: body.max_output_tokens ?? null,
    metadata: body.metadata ?? {}, output, parallel_tool_calls: true, temperature: 1.0, tool_choice: "auto", tools: [], top_p: 1.0, usage: usageResponses(index),
  };
}

function chatBody(index, step) {
  const message = step.calls
    ? { role: "assistant", content: null, tool_calls: step.calls.map(([name, args], n) => ({ id: `call_${index}_${n}`, type: "function", function: { name, arguments: JSON.stringify(args) } })) }
    : { role: "assistant", content: step.text };
  return {
    id: `chatcmpl_${index}`, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: "fixture-model-2026-01-01",
    choices: [{ index: 0, message, finish_reason: step.calls ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 100 + index, completion_tokens: 10 + index, total_tokens: 110 + 2 * index },
  };
}

function anthropicBody(index, step) {
  const content = step.calls
    ? step.calls.map(([name, args], n) => ({ type: "tool_use", id: `toolu_${index}_${n}`, name, input: args }))
    : [{ type: "text", text: step.text }];
  return {
    id: `msg_${index}`, type: "message", role: "assistant", model: "fixture-model-2026-01-01", content,
    stop_reason: step.calls ? "tool_use" : (step.stop ?? "end_turn"), stop_sequence: null,
    usage: { input_tokens: 100 + index, output_tokens: 10 + index },
  };
}

function* anthropicEvents(payload) {
  yield ["message_start", { type: "message_start", message: { ...payload, content: [], stop_reason: null, usage: { input_tokens: payload.usage.input_tokens, output_tokens: 1 } } }];
  for (const [i, block] of payload.content.entries()) {
    if (block.type === "text") {
      yield ["content_block_start", { type: "content_block_start", index: i, content_block: { type: "text", text: "" } }];
      yield ["content_block_delta", { type: "content_block_delta", index: i, delta: { type: "text_delta", text: block.text } }];
    } else {
      yield ["content_block_start", { type: "content_block_start", index: i, content_block: { ...block, input: {} } }];
      yield ["content_block_delta", { type: "content_block_delta", index: i, delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) } }];
    }
    yield ["content_block_stop", { type: "content_block_stop", index: i }];
  }
  yield ["message_delta", { type: "message_delta", delta: { stop_reason: payload.stop_reason, stop_sequence: null }, usage: { ...payload.usage } }];
  yield ["message_stop", { type: "message_stop" }];
}

function* chatEvents(payload, body) {
  const choice = payload.choices[0];
  const base = { id: payload.id, object: "chat.completion.chunk", created: payload.created, model: payload.model };
  const delta = { role: "assistant", content: choice.message.content ?? "" };
  if (choice.message.tool_calls) delta.tool_calls = choice.message.tool_calls.map((t, n) => ({ ...t, index: n }));
  yield [null, { ...base, choices: [{ index: 0, delta, finish_reason: null }] }];
  yield [null, { ...base, choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }] }];
  if (body.stream_options?.include_usage) yield [null, { ...base, choices: [], usage: payload.usage }];
}

export class FixtureServer {
  /** Start a model endpoint that plays `steps`. */
  static async start(steps = []) {
    const fixture = new FixtureServer(steps);
    await new Promise((done) => fixture.server.listen(0, "127.0.0.1", done));
    return fixture;
  }

  constructor(steps) {
    this.steps = [...steps];
    /** Every request received: { path, body, headers } (header names in lower case). */
    this.requests = [];
    this.count = 0;
    this.sockets = new Set();
    this.server = createServer((request, response) => this.#handle(request, response));
    this.server.on("connection", (socket) => {
      this.sockets.add(socket);
      socket.on("close", () => this.sockets.delete(socket));
    });
  }

  get port() {
    return this.server.address().port;
  }

  /** `http://127.0.0.1:<port>`: the Anthropic client's base URL. */
  get base() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** `http://127.0.0.1:<port>/v1`: the OpenAI client's base URL. */
  get url() {
    return this.base + "/v1";
  }

  async stop() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((done) => this.server.close(done));
  }

  async #handle(request, response) {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    } catch {
      body = {};
    }
    const path = request.url.split("?", 1)[0];
    const index = this.requests.length;
    this.requests.push({ path, body, headers: { ...request.headers } });
    const step = index < this.steps.length ? this.steps[index] : { text: "done" };
    if (step.delayMs) await new Promise((r) => setTimeout(r, step.delayMs));
    if (step.hang) return; // held open until stop()
    // Every response carries a request ID, as the Anthropic API's do.
    this.count += 1;
    response.setHeader("request-id", `req_fixture_${this.count}`);
    if (step.drop) {
      // Headers and the start of a body, then the connection goes away.
      response.writeHead(200, { "content-type": "application/json", "content-length": "4096" });
      response.write('{"id":"msg_dropped","type":"message","content":[');
      setTimeout(() => request.socket.destroy(), 20);
      return;
    }
    let payload;
    if (step.status) {
      for (const [name, value] of Object.entries(step.headers ?? {})) response.setHeader(name, value);
      response.statusCode = step.status;
      payload = { type: "error", error: { message: "fixture failure", type: step.status >= 500 ? "api_error" : "invalid_request_error" } };
    } else if (path.endsWith("/chat/completions")) {
      payload = chatBody(index, step);
      if (body.stream) return this.#stream(response, chatEvents(payload, body), true);
    } else if (path.endsWith("/messages")) {
      payload = anthropicBody(index, step);
      if (body.stream) return this.#stream(response, anthropicEvents(payload), false);
    } else {
      payload = responsesBody(index, step, body);
    }
    const data = Buffer.from(JSON.stringify(payload));
    response.setHeader("content-type", "application/json");
    response.setHeader("content-length", String(data.length));
    response.end(data);
  }

  #stream(response, events, done) {
    response.writeHead(200, { "content-type": "text/event-stream", connection: "close" });
    for (const [event, data] of events) response.write(`${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`);
    if (done) response.write("data: [DONE]\n\n");
    response.end();
  }
}
