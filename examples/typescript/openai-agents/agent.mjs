// The smallest OpenAI Agents SDK (JavaScript) agent that nomi records: one runner.run
// that calls one tool. Run it with `node --env-file=.env agent.mjs`.
import * as agents from "@openai/agents";
import { Agent, Runner, tool } from "@openai/agents";
import { Observer } from "runnomi-sdk";
import { instrument, runHooks } from "runnomi-sdk/integrations/openai-agents";
import { z } from "zod";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };

// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-openai-agents", { project: "nomi-examples", agent: "openai-agents" });
instrument(observer, agents); // once, at startup

const lookupOrder = tool({
  name: "lookup_order",
  description: "Look up an order by its ID.",
  parameters: z.object({ order_id: z.string() }),
  execute: async ({ order_id }) => ORDERS[order_id] ?? { error: "no such order" },
});
const agent = new Agent({
  name: "Support agent",
  instructions: "Answer questions about orders. Look the order up first.",
  model: process.env.OPENAI_MODEL || "gpt-5",
  tools: [lookupOrder],
});
// runHooks gives each tool call its exact call ID.
const runner = runHooks(observer, new Runner());

const result = await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  const result = await runner.run(agent, "Where is my order A-1001?");
  observer.decision("answered", "order status given");
  return result;
});

console.log(result.finalOutput);
await observer.close(5);
