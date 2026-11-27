# Mastra

Mastra traces its own agent runs. Its documented `OtelExporter` sends those spans to
nomi's receiver, and the SDK adds the run around them, its work item, decisions and
effects. Tested with `@mastra/core` 1.85.0 and `@mastra/otel-exporter` 1.6.0 and 1.6.1
(range `>=1.85,<1.86` with `>=1.6,<1.7`: one minor version, on purpose, because what
Mastra's spans say changes between releases), on Node 22.13, Mastra's own minimum.

`runnomi-sdk` 1.0.1 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`).
Beside `@mastra/core` install `@mastra/observability` and `@mastra/otel-exporter`. No
OTLP exporter package is needed: `OtelExporter` hands its spans to nomi's own sender.

## What is recorded

- Model calls: provider, requested and returned model, input, output and cache-read
  tokens, the finish reason as Mastra reports it, and the prompt and reply.
- Mastra's own retries of a failed model call, each as a failed call.
- Tool calls: name, the provider's tool-call ID, arguments, result, duration and errors.
- The agent run and its steps, with success and errors as Mastra reports them.
- What your code declares: decisions, issues and side effects.

Not recorded: a failed call's error class and HTTP status (Mastra's spans carry the
message; the scope around the run has the class and status), the requested output cap
and response ID, retries inside the provider client, and code locations of model and
tool steps.

Aborted and timed-out runs: Mastra returns an empty answer and ends every span OK.
With the run's options passed through `runOptions()`, nomi hears of the abort from
Mastra's `onAbort`: an aborted signal is recorded as a cancelled run, an
`AbortSignal.timeout` that fires as a failed run (`TimeoutError`), with or without a
scope around the run. Limits: options not passed through `runOptions()` are stored as
Mastra reports them, a success; a tool call in flight is marked only when its body is
inside `within()`, otherwise it reads as a success. Mastra hands its spans over in
batches: a killed process loses them. Spans handed over after `observer.close()` are
not sent, and one line says so.

## Add it

```ts
import { Observability } from "@mastra/observability";
import { OtelExporter } from "@mastra/otel-exporter";
import { Observer } from "runnomi-sdk";
import { exporterConfig, runOptions } from "runnomi-sdk/integrations/mastra";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });
const nomi = exporterConfig(observer);   // null when nomi is off or Mastra is outside the range
const mastra = new Mastra({
  agents: { support },
  ...(nomi && { observability: new Observability({ configs: { nomi: { serviceName: "my-agent", exporters: [new OtelExporter(nomi)] } } }) }),
});

await observer.observe("support_turn", { workflow: "support", group: conversation.id }, () =>
  mastra.getAgent("support").generate(message, runOptions({ abortSignal: request.signal })));   // your own options, if any, inside

// Mastra first, then the observer: without the flush Mastra's spans are not delivered.
if (nomi) await mastra.observability.flush();
await observer.close();
```

Pass every run's options through `runOptions({...})`, with your own `abortSignal` and
`onAbort` inside it. It joins Mastra's run to the scope and tells nomi when Mastra
aborts the run. `await mastra.observability.flush()` before `await observer.close()` is
required for delivery. Inside a tool, `within(context, fn)` nests your own nomi calls
under the tool's span. Attached the earlier way? `tracingOptions: tracingOptions()`
becomes `runOptions({...})` around the whole options object, and
`@opentelemetry/exporter-trace-otlp-proto` can leave your `package.json`. Outside the
tested versions `exporterConfig` returns `null` with one line (`mastraSupport()` says why).

Events are held in memory only (durable delivery is not in this version). Only the
Anthropic provider was run, never against the real API.

Example: [examples/typescript/mastra](../../examples/typescript/mastra/).
