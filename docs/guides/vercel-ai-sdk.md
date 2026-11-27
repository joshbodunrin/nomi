# Vercel AI SDK

The AI SDK writes its own OpenTelemetry spans. Point its exporter at nomi's receiver and
model and tool calls are recorded. There are two shapes:

- **Spans plus the SDK** (recommended): nomi's TypeScript SDK adds the run around the
  AI SDK's calls, its work item, decisions, issues and effects. Tested with `ai` 7.0.0,
  7.0.179 and 7.0.181 (range `>=7.0.0,<7.0.182`, with `@ai-sdk/otel` `>=1.0.0,<1.0.182`).
- **Spans only**: no nomi code, as before there was a TypeScript SDK. Still valid.
  Tested with ai 7.0.179 and a test app.

`ai` 7 needs Node 22; everything here ran on Node 22.13.

## What is recorded

- Model calls: requested and returned model, tokens, finish reason, the output cap, and
  the prompt and reply unless you turn content off.
- Tool calls: name, tool-call ID, arguments, result and errors.
- Each conversation as a work item: the scope's `group`, or, spans only, the ID you put
  on the spans.
- With the SDK: the run's outcome and code location, the commit, and what your code
  declares.

Not recorded: code locations of model and tool steps; success of a step (the AI SDK
leaves it unset, so steps are unspecified); the AI SDK's own retries as attempts; the
HTTP status on a failed model step (the scope has it). An aborted `streamText` does not
throw, so the run reads as finished unless you call `abortSignal.throwIfAborted()`. The
spans are sent in batches: if the process is killed, they are lost and the run says
model calls may be missing. Spans only: no decisions, issues or effects, no framework
version, and the run's outcome is not observed.

## Add it: spans plus the SDK

`runnomi-sdk` 1.0.1 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`).

```ts
import { OpenTelemetry } from "@ai-sdk/otel";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-proto";   // not the JSON exporter
import { NodeSDK } from "@opentelemetry/sdk-node";
import { generateText, registerTelemetry } from "ai";
import { Observer } from "runnomi-sdk";
import { instrument } from "runnomi-sdk/integrations/vercel";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });
const tracing = instrument(observer);
const sdk = new NodeSDK({ traceExporter: tracing.exporter(OTLPTraceExporter), metricReaders: [] });
sdk.start();
registerTelemetry(new OpenTelemetry());

await observer.observe("reply", { workflow: "support", group: conversation.id }, () =>
  generateText({ /* ...model, messages, tools... */ }));

await sdk.shutdown();      // sends the last batch, then
await observer.close();
```

Pass the exporter class: nomi builds it with the receiver, token and a 500 ms timeout
from the observer, so no `OTEL_EXPORTER_OTLP_*` setting is needed, and a failed export is
counted in nomi's closing line instead of ending the process with exit code 1. Outside
the tested versions the exporter sends nothing, with one line (`vercelSupport()` says
why). Events are held in memory only (durable delivery is not in this version).

## Add it: spans only

Export the spans to the receiver (endpoint and write token from your nomi home). Keep
the timeout (milliseconds for JavaScript) and turn off `NodeSDK`'s metrics export, which
nomi doesn't take:

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4320
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$(cat "$HOME/.nomi/write-token")"
export OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=500
export OTEL_METRICS_EXPORTER=none
```

```ts
const sdk = new NodeSDK({ traceExporter: new OTLPTraceExporter() });
sdk.start();
registerTelemetry(new OpenTelemetry({
  // Group a conversation's runs: write its ID onto every span.
  enrichSpan: ({ runtimeContext }) =>
    typeof runtimeContext?.conversationId === "string"
      ? { "gen_ai.conversation.id": runtimeContext.conversationId }
      : undefined,
}));

await generateText({
  // ...model, messages, tools...
  runtimeContext: { conversationId },
  telemetry: { includeRuntimeContext: { conversationId: true } },
});

// At exit. shutdown() rejects when its last export fails (nomi down, hanging or
// answering an error); left uncaught, that ends the process with exit code 1.
await sdk.shutdown().catch((e) => console.error(`tracing: spans not exported: ${e.message}`));
```

An application that starts its `NodeSDK` only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set
must drop that condition when it moves to spans plus the SDK. Nothing on either shape
was run against a real provider API.

Example: [examples/typescript/vercel-ai-sdk](../../examples/typescript/vercel-ai-sdk/) (spans plus the SDK).
Full guide: https://runnomi.com/guides/vercel-ai-sdk/
