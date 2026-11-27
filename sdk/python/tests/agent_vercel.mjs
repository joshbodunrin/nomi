// A small Vercel AI SDK agent for test_never_affects_vercel: one tool call, then an answer,
// from the fixture endpoint in APP_MODEL_URL. Its tracing is set up exactly as nomi's
// Vercel guide gives it (NodeSDK with the protobuf trace exporter, registerTelemetry, the
// shutdown's rejection caught); the OTEL_* settings come from the environment.
import { createAnthropic } from "@ai-sdk/anthropic";
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";
import { NodeSDK } from "@opentelemetry/sdk-node";
import { generateText, registerTelemetry, stepCountIs, tool } from "ai";
import { z } from "zod";

const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
sdk.start();
registerTelemetry(new OpenTelemetry());

const anthropic = createAnthropic({ baseURL: `${process.env.APP_MODEL_URL}/v1`, apiKey: "fixture" });
const result = await generateText({
  model: anthropic("claude-sonnet-5-5"),
  prompt: "where is A-1?",
  maxOutputTokens: 64,
  maxRetries: 0,
  stopWhen: stepCountIs(5),
  tools: {
    lookup_order: tool({
      description: "Look up an order.",
      inputSchema: z.object({ order_id: z.string() }),
      execute: async ({ order_id }) => `order ${order_id}: delivered`,
    }),
  },
});
await sdk.shutdown().catch((e) => console.error(`tracing: spans not exported: ${e.message}`));
console.log(result.text);
