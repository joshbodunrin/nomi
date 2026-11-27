// The smallest Claude Agent SDK (TypeScript) agent that nomi records: one query() that
// calls one in-process tool. Run it with `node --env-file=.env agent.mjs`.
//
// Model calls, the prompt and the reply are recorded from the Claude Code program's own
// telemetry, which instrument() switches on and points at nomi; the tool call is
// recorded by nomi's adapter in this process. Both land in one run.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { Observer } from "runnomi-sdk";
import { instrument, observeTool } from "runnomi-sdk/integrations/claude-agent-sdk";
import { z } from "zod";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };
const HERE = dirname(fileURLToPath(import.meta.url));

// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-claude-agent-sdk", { project: "nomi-examples", agent: "claude-agent-sdk" });

// observeTool gives the tool call its line of code and lets nomi calls inside it nest.
const lookupOrder = observeTool(
  observer,
  tool("lookup_order", "Look up an order by its ID.", { order_id: z.string() }, async (args) => ({
    content: [{ type: "text", text: JSON.stringify(ORDERS[args.order_id] ?? { error: "no such order" }) }],
  })),
);

/** The Claude Code program's environment. In this SDK `env` replaces the inherited
 * one, so it starts from this process's. Nothing is set for telemetry: with nomi on,
 * instrument() below sends the program's own telemetry to nomi. */
function claudeCodeEnv() {
  return { ...process.env, CLAUDE_CONFIG_DIR: join(HERE, ".claude-agent") };
}

// instrument() adds nomi's tool hooks and switches on Claude Code's telemetry to nomi.
const options = instrument(observer, {
  model: process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5",
  systemPrompt: "Answer questions about orders. Look the order up first.",
  tools: [], // only the tool below: no files, shell or web
  mcpServers: { shop: createSdkMcpServer({ name: "shop", tools: [lookupOrder] }) },
  allowedTools: ["mcp__shop__lookup_order"],
  permissionMode: "dontAsk",
  settingSources: [],
  maxTurns: 4,
  env: claudeCodeEnv(),
});

let answer = null;
await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  for await (const message of query({ prompt: "Where is my order A-1001?", options })) {
    if (message.type === "result") answer = message.result;
  }
  observer.decision("answered", "order status given");
});

console.log(answer);
await observer.close(5);
