// The smallest Claude Agent SDK (TypeScript) agent that nomi records: one query() that
// calls one in-process tool. Run it with `node --env-file=.env agent.mjs`.
//
// Model calls, the prompt and the reply are recorded from the Claude Code program's own
// telemetry (instrument switches the prompt and reply export on); the tool call is
// recorded by nomi's adapter in this process. Both land in one run.
import { readFileSync } from "node:fs";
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
 * one, so it starts from this process's. Its telemetry goes to nomi's receiver when
 * NOMI_ENABLED=1. */
function claudeCodeEnv() {
  const env = { ...process.env, CLAUDE_CONFIG_DIR: join(HERE, ".claude-agent") };
  if (process.env.NOMI_ENABLED === "1") {
    const token = readFileSync(process.env.NOMI_TOKEN_FILE, "utf8").trim();
    Object.assign(env, {
      CLAUDE_CODE_ENABLE_TELEMETRY: "1",
      CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
      OTEL_TRACES_EXPORTER: "otlp",
      OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
      OTEL_EXPORTER_OTLP_ENDPOINT: process.env.NOMI_ENDPOINT,
      // Claude Code needs a literal space here, not %20.
      OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`,
    });
  }
  return env;
}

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
