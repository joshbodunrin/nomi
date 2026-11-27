// The manual route's agent for the never-affects test: the application's own loop
// with the official Anthropic client, observed through nomi's scopes and helpers.
import Anthropic from "@anthropic-ai/sdk";
import { Observer } from "runnomi-sdk";

import { agentLinger, agentSetup } from "../../test-support/agent-common.mjs";

const lookupOrder = ({ order_id }) => `order ${order_id}: delivered`;

async function turn(observer) {
  const client = new Anthropic({ apiKey: "fixture", baseURL: process.env.APP_MODEL_URL, maxRetries: 0 });
  const messages = [{ role: "user", content: "where is A-1?" }];
  const tools = [{ name: "lookup_order", description: "Look up an order.", input_schema: { type: "object", properties: { order_id: { type: "string" } } } }];
  return observer.observe("turn", async () => {
    for (;;) {
      const reply = await observer.anthropic((args) => client.messages.create(args), { model: "claude-sonnet-5-5", max_tokens: 64, messages, tools });
      messages.push({ role: "assistant", content: reply.content });
      const calls = reply.content.filter((block) => block.type === "tool_use");
      if (!calls.length) return reply.content.filter((block) => block.type === "text").map((block) => block.text).join("");
      const results = [];
      for (const call of calls) {
        const out = await observer.tool(call.name, { arguments: call.input }, (handle) => {
          const value = lookupOrder(call.input);
          handle.result(value);
          return value;
        });
        results.push({ type: "tool_result", tool_use_id: call.id, content: out });
      }
      messages.push({ role: "user", content: results });
    }
  });
}

agentSetup();
const observer = Observer.fromEnv("app", { prefix: "APP_NOMI" });
let answer;
try {
  answer = await turn(observer);
  await agentLinger();
} finally {
  await observer.close(5);
}
console.log(answer);
