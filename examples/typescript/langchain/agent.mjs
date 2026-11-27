// The smallest LangChain.js agent that nomi records: one agent call that uses one tool.
// Run it with `node --env-file=.env agent.mjs`.
import { ChatAnthropic } from "@langchain/anthropic";
import * as context from "@langchain/core/context";
import { tool } from "@langchain/core/tools";
import { createAgent } from "langchain";
import { Observer } from "runnomi-sdk";
import { instrument } from "runnomi-sdk/integrations/langchain";
import { z } from "zod";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };

// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-langchain", { project: "nomi-examples", agent: "langchain" });
instrument(observer, context); // once, at startup; reaches every chain, agent and graph started after it

const lookupOrder = tool(({ order_id }) => JSON.stringify(ORDERS[order_id] ?? { error: "no such order" }), {
  name: "lookup_order",
  description: "Look up an order by its ID.",
  schema: z.object({ order_id: z.string() }),
});
const model = new ChatAnthropic({ model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5", maxTokens: 512 });
const agent = createAgent({ model, tools: [lookupOrder], systemPrompt: "Answer questions about orders. Look the order up first." });

const state = await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  const state = await agent.invoke({ messages: [{ role: "user", content: "Where is my order A-1001?" }] });
  observer.decision("answered", "order status given");
  return state;
});

console.log(state.messages.at(-1).text);
await observer.close(5);
