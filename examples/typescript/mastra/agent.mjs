// The smallest Mastra agent that nomi records: one generate() call that uses one tool.
// Model and tool calls come from Mastra's own OpenTelemetry exporter; the nomi SDK adds
// the run, its conversation and a decision. Run it with `node --env-file=.env agent.mjs`.
import { anthropic } from "@ai-sdk/anthropic";
import { Agent } from "@mastra/core/agent";
import { Mastra } from "@mastra/core/mastra";
import { createTool } from "@mastra/core/tools";
import { Observability } from "@mastra/observability";
import { OtelExporter } from "@mastra/otel-exporter";
import { Observer } from "runnomi-sdk";
import { exporterConfig, runOptions } from "runnomi-sdk/integrations/mastra";
import { z } from "zod";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };

// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-mastra", { project: "nomi-examples", agent: "mastra" });
// Settings for Mastra's own exporter; null when nomi is off or Mastra is outside the tested range.
const nomi = exporterConfig(observer);

const lookupOrder = createTool({
  id: "lookup_order",
  description: "Look up an order by its ID.",
  inputSchema: z.object({ order_id: z.string() }),
  execute: async (input) => ORDERS[input.order_id] ?? { error: "no such order" },
});
const support = new Agent({
  id: "support",
  name: "support",
  instructions: "Answer questions about orders. Look the order up first.",
  model: anthropic(process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"),
  tools: { lookup_order: lookupOrder },
});
const mastra = new Mastra({
  agents: { support },
  ...(nomi && {
    observability: new Observability({
      configs: { nomi: { serviceName: "example-mastra", exporters: [new OtelExporter(nomi)] } },
    }),
  }),
});

const text = await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  // runOptions() joins Mastra's run to this scope and tells nomi if Mastra aborts it.
  // Pass the run's own options (an abortSignal, memory) inside it: runOptions({ ... }).
  const result = await mastra.getAgent("support").generate("Where is my order A-1001?", runOptions());
  observer.decision("answered", "order status given");
  return result.text;
});

console.log(text);
// Mastra first, then the observer: without the flush Mastra's spans are not delivered.
if (nomi) await mastra.observability.flush();
await observer.close(5);
