// The parity scenario, TypeScript SDK side. Every action here has the same action,
// in the same order, in scenario.py; the parity test runs both against a real nomi
// home and compares what was stored. Keep the two files in step.
import Anthropic from "@anthropic-ai/sdk";
import { randomBytes } from "node:crypto";
import OpenAI from "openai";
import {
  Observer,
  declaredAction,
  declaredContext,
  declaredExternalId,
  declaredLink,
  declaredRunLink,
  declaredSession,
  declaredTrigger,
} from "runnomi-sdk";

const URL_ = process.env.APP_MODEL_URL;
const LONG = "START sk-abcdefghijklmnop1234 " + "lorem ipsum é漢\u{1f600} ".repeat(3000) + " password=hunter2hunter2 END";
const MODEL = "claude-sonnet-5-5";
const QUESTION = [{ role: "user", content: "where is A-1?" }];
const TOOLS = [{ name: "lookup_order", description: "Look up an order.", input_schema: { type: "object", properties: { order_id: { type: "string" } } } }];

class OrderNotFound extends Error {}
class RateLimitWait extends Error {}
class Stopped extends Error {}

const keep = (data) => Object.fromEntries(Object.entries(data).filter(([k]) => k !== "customer_email"));

const observer = Observer.fromEnv("parity-app", { project: "parity", agent: "scenario", prefix: "APP_NOMI", expected: [RateLimitWait], metadataFilter: keep });
const claude = new Anthropic({ apiKey: "fixture", baseURL: URL_, maxRetries: 0 });
const gpt = new OpenAI({ apiKey: "fixture", baseURL: URL_ + "/v1", maxRetries: 0 });
const messagesCreate = (args) => claude.messages.create(args);

async function nested() {
  await observer.observe("handle_ticket", { metadata: { ticket: "T-42", attempt: 1, customer_email: "a@example.com" }, workflow: "support", group: "ticket-42", step: "resolve" }, async () => {
    observer.observe("lookup", () => {
      observer.observe("inner", { metadata: { depth: 2 } }, () => undefined);
    });
    const reply = await observer.anthropic(messagesCreate, { model: MODEL, max_tokens: 64, system: "You answer order questions.", messages: QUESTION, tools: TOOLS });
    const call = reply.content[0];
    observer.tool(call.name, { arguments: call.input, actionId: "lookup:A-1", attempt: "1" }, (handle) => {
      handle.result("order A-1: delivered");
      handle.effect("completed", "orders:A-1");
    });
    await observer.anthropic(messagesCreate, {
      model: MODEL, max_tokens: 64, system: "You answer order questions.", tools: TOOLS,
      messages: [...QUESTION, { role: "assistant", content: "Looking it up." }, { role: "user", content: "order A-1: delivered" }],
    });
    observer.decision("refund_issued", "order 81, password=hunter2hunter2");
    observer.decision("validator_rejected_draft", "tone", { kind: "issue" });
    observer.update({ stage: "done", customer_email: "b@example.com" });
    observer.explain("developer_plan", "Answer from the order system.", { actionIds: ["lookup:A-1"], sourceTime: "2026-11-01T12:00:00Z" });
  });
}

async function errors() {
  try {
    await observer.observe("failing_turn", { workflow: "support", step: "fail" }, async () => {
      try {
        observer.tool("lookup_order", { arguments: { order_id: "A-404" } }, () => {
          throw new OrderNotFound("order A-404 not found, api_key=abcdefgh12345678");
        });
      } catch (error) {
        if (!(error instanceof OrderNotFound)) throw error;
      }
      await observer.anthropic(messagesCreate, { model: MODEL, max_tokens: 64, messages: QUESTION });
    });
  } catch (error) {
    if (!(error instanceof Anthropic.APIError)) throw error;
  }
}

async function effects() {
  observer.observe("refund", { workflow: "support", step: "refund" }, () => {
    const failing = (work) => {
      try {
        work();
      } catch (error) {
        if (!(error instanceof OrderNotFound)) throw error;
      }
    };
    failing(() =>
      observer.tool("issue_refund", { arguments: { order: 81, amount: 20 }, actionId: "refund:81", attempt: "1" }, () => {
        throw new OrderNotFound("declined");
      }),
    );
    failing(() =>
      observer.tool("issue_refund", { arguments: { order: 81, amount: 20 }, actionId: "refund:81", attempt: "2" }, (handle) => {
        handle.effect("unknown", "payments:pending");
        throw new OrderNotFound("timed out");
      }),
    );
    observer.tool("issue_refund", { arguments: { order: 81, amount: 20 }, actionId: "refund:81", attempt: "3" }, (handle) => {
      handle.result({ id: "r-9", amount: 20 });
      handle.effect("committed", "payments:r-9", { authority: "payments" });
    });
    observer.tool("issue_refund", { actionId: "refund:81", attempt: "4" }, (handle) => {
      handle.reused("payments", "refund", "r-9");
    });
    observer.tool("send_email", { arguments: { to: "customer" } }, (handle) => {
      handle.result("sent");
    });
  });
}

async function expected() {
  try {
    observer.observe("paused", { workflow: "support", step: "wait" }, () => {
      throw new RateLimitWait("retry at 10:00");
    });
  } catch (error) {
    if (!(error instanceof RateLimitWait)) throw error;
  }
}

async function cancelled() {
  try {
    observer.observe("stopped_run", { workflow: "support", step: "stop" }, () => {
      observer.observe("stopped_step", (inner) => {
        inner.status = "cancelled";
        throw new Stopped("the user stopped it");
      });
    });
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
  }
  try {
    observer.observe("cancelled_run", { workflow: "support", step: "cancel" }, () => {
      throw new DOMException("", "AbortError");
    });
  } catch (error) {
    if (error.name !== "AbortError") throw error;
  }
}

async function models() {
  await observer.observe("models", { workflow: "support", step: "models" }, async () => {
    observer.modelCall("llama-3-8b", { provider: "ollama", input: LONG, instructions: "be brief", maxOutputTokens: 128 }, (call) => {
      call.finish({
        output: "short reply é漢\u{1f600}", reasoning: "thinking ".repeat(10),
        usage: { prompt_eval_count: 7, eval_count: 3, load_duration: 99 },
        returnedModel: "llama-3-8b-q4", responseId: "local-1", status: "stop",
      });
    });
    observer.modelCall("llama-3-8b", { input: [{ role: "user", content: "token Bearer abcdefghijklmnop.qrst" }], name: "long_reply" }, (call) => {
      call.finish({ output: LONG, usage: {} });
    });
    observer.modelCall(null, { name: "never_finished" }, () => undefined);
    await observer.chatCompletions((args) => gpt.chat.completions.create(args), { model: "gpt-5", max_completion_tokens: 32, messages: [{ role: "user", content: "hi" }] }, { client: gpt });
    const chat = await observer.chatCompletions((args) => gpt.chat.completions.create(args), { model: "gpt-5", messages: [{ role: "user", content: "hi" }], stream: true }, { provider: "openrouter", client: gpt });
    for await (const _ of chat);
    await observer.responses((args) => gpt.responses.create(args), { model: "gpt-5", instructions: "be brief", input: "hi", max_output_tokens: 40 }, { client: gpt });
    const stream = await observer.anthropic(messagesCreate, { model: MODEL, max_tokens: 64, messages: QUESTION, stream: true });
    for await (const _ of stream);
    await observer.anthropic(messagesCreate, { model: MODEL, max_tokens: 8, messages: QUESTION });
  });
}

const history = (turns, size) =>
  Array.from({ length: turns }, (_, i) =>
    i % 2 ? { role: "assistant", content: [{ type: "output_text", text: `reply ${i} ` + "x".repeat(size) }], type: "message", status: "completed" } : { role: "user", content: `question ${i} ` + "y".repeat(size) },
  );

async function adapter() {
  // A later turn of a framework conversation: the model call's input is the history
  // passed back in, a list. Sent as the OpenAI Agents adapter sends a model call: a
  // start event before the call, then the end through client.metadata. Over one
  // field's size bound; over the event's structure bound only (the reply in many
  // parts), its text within the text bound; and over it with its text not.
  const client = observer.client;
  const small = Array.from({ length: 44 }, (_, i) => ({ role: "user", content: `q${i}` }));
  const latest = { role: "user", content: "the latest question" };
  for (const [items, parts] of [
    [[...history(7, 600), latest], 1],
    [[...small.slice(0, 29), latest], 20],
    [[...small, latest], 1],
  ]) {
    // A quarter second apart: JavaScript's clock reads in milliseconds.
    const began = Date.now();
    const [trace, span, start, end] = [randomBytes(16).toString("hex"), randomBytes(8).toString("hex"), new Date(began).toISOString(), new Date(began + 250).toISOString()];
    client.lifecycle("start", trace, span, "", client.metadata({ type: "response", model: "gpt-5" }), start);
    const output = [{ type: "message", role: "assistant", content: Array.from({ length: parts }, (_, n) => ({ type: "output_text", text: `ok ${n}` })) }];
    const meta = client.metadata({ type: "response", model: "gpt-5", input: items, output, usage: { input_tokens: 100, output_tokens: 10 } });
    client.completed(trace, span, "", start, end, meta, { error: false });
  }
}

async function declared() {
  const client = observer.client;
  const identity = declaredExternalId("my-service", "assignment", "task-42");
  client.operation(
    "process ticket",
    {
      workflowName: "triage",
      session: declaredSession("support-app", "ticket-42", { turnId: "turn-a", turnOrder: 3 }),
      trigger: declaredTrigger("webhook", "ticket.created", { excerpt: "Synthetic ticket" }),
      runContext: declaredContext({ taskTitle: "Refund order 81", taskSummary: "private summary", outcome: "refunded" }),
      externalIds: [identity],
      runRelationships: [declaredRunLink("retry_of", declaredExternalId("my-service", "assignment", "task-41"))],
      agentName: "triage",
    },
    () => {
      client.operation(
        "retry lookup",
        {
          actionRelationships: [declaredLink("0123456789abcdef", { type: "retry_of", label: "application retry" })],
          logicalAction: declaredAction("lookup:1", "2", "execution", { result: "completed", effect: { state: "committed", authority: "orders", reference: "o-1" } }),
        },
        () => undefined,
      );
    },
  );
}

async function idle() {
  observer.idle("rate_limited", new Date(Date.UTC(2026, 11, 1, 10, 0, 0)));
  observer.idle("no_work");
}

for (const step of [nested, errors, effects, expected, cancelled, models, adapter, declared, idle]) await step();
const flushed = await observer.close(10);
const d = observer.diagnostics();
console.log(JSON.stringify({ flushed, delivered: d.delivered, lost: d.lost_since_boot, callback_errors: d.callback_errors, notes: d.setup_notes }));
