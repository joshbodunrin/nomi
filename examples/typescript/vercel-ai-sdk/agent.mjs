// The smallest Vercel AI SDK agent that nomi records: one generateText call that uses
// one tool. Model and tool calls come from the AI SDK's own OpenTelemetry spans; the
// nomi SDK adds the run, its conversation and a decision. Run it with
// `node --env-file=.env agent.mjs`.
import { anthropic } from "@ai-sdk/anthropic";
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { generateText, registerTelemetry, stepCountIs, tool } from "ai";
import { Observer } from "runnomi-sdk";
import { instrument } from "runnomi-sdk/integrations/vercel";
import { z } from "zod";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };

// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-vercel-ai-sdk", { project: "nomi-examples", agent: "vercel-ai-sdk" });
const tracing = instrument(observer);
// nomi builds the exporter for its own receiver; with nomi off it sends nothing.
const sdk = new NodeSDK({ traceExporter: tracing.exporter(OTLPTraceExporter), metricReaders: [] });
sdk.start();
registerTelemetry(new OpenTelemetry());

const text = await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  const result = await generateText({
    model: anthropic(process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5"),
    system: "Answer questions about orders. Look the order up first.",
    prompt: "Where is my order A-1001?",
    maxOutputTokens: 512,
    stopWhen: stepCountIs(4),
    tools: {
      lookup_order: tool({
        description: "Look up an order by its ID.",
        inputSchema: z.object({ order_id: z.string() }),
        execute: async ({ order_id }) => ORDERS[order_id] ?? { error: "no such order" },
      }),
    },
  });
  observer.decision("answered", "order status given");
  return result.text;
});

console.log(text);
await sdk.shutdown(); // sends the last batch of spans
await observer.close(5);
