# Claude Agent SDK for TypeScript

The SDK starts the Claude Code program as a separate process. Model calls, the turn's
prompt and the replies are read from that program's own log events, and its traces add
detail when they arrive; nomi's adapter records the tool calls in your process. All of
it lands in one run, joined by IDs. Tested with `@anthropic-ai/claude-agent-sdk`
0.3.327, 0.3.330 and 0.3.331 (range `>=0.3.327,<0.3.332`) and the Claude Code each
brings, on Node 22.13. Node 22 or later is required.

`runnomi-sdk` 1.0.1 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`).

## What is recorded

- Model calls: the model Claude Code reports, tokens (with cache reads and writes),
  duration, Claude Code's own cost estimate and the request ID; when the call's trace
  span arrives, also the requested model, the stop reason and the program's own retries.
- Prompts and replies, with content capture on: the turn's prompt, and the reply text
  of each call that answered in text.
- Tool calls: name, arguments, result, errors, the exact tool-use ID and subagent IDs;
  file and line for in-process tools passed through `observeTool`.
- Tool calls Claude Code refused, as failed steps.
- What your code declares: decisions, issues and side effects.

Not recorded: each model call's own input, the system prompt and thinking, the returned
model, a reply for a call that only asked for tools, the model call in flight when a
`query()` is aborted, and code locations of built-in, external MCP or unwrapped tools.
Claude Code sends its telemetry in batches: if your process is killed, a model call is
stored only if Claude Code exported it first. Claude Code labels its telemetry beta.

With nomi up, Claude Code waits at most 500 ms for its own exporters at the end of each
`query()` (`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`, which `instrument` sets when the app
has not; Claude Code's default is 2 s). In the receiver's `sync_each_request` mode, or on
a disk too slow for even the write, when other processes sync to disk heavily it can
drop its last export, so the last reply, or, with Claude Code's span export off, the
model calls, may not reach nomi. The model call then keeps what its span recorded
(status, stop reason, tokens, request ID) and says
`output_not_recorded: "no_reply_event"`; a run whose model calls were lost has no model
steps and says `model_calls: "unknown"`, with the reason in `model_calls_unknown` and in `unknowns` (no model call from Claude Code reached this home), and `tokens: "unknown"` ("token usage was not reported"). When only some of a run's model
calls are lost, nothing stored shows it: the run shows the calls that arrived. With the
default durability (`batched`) nomi answers once a request is written, and under the
same disk load no export was lost (0 of 18 runs, against 15 of 18 with
`sync_each_request`). An app can set
`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS` higher itself, and its value is kept, at the cost
of up to that long at the end of each `query()` when nomi hangs.

## Add it

```ts
import { createSdkMcpServer, query, tool } from "@anthropic-ai/claude-agent-sdk";
import { Observer } from "runnomi-sdk";
import { instrument, observeTool } from "runnomi-sdk/integrations/claude-agent-sdk";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });
const lookupOrder = observeTool(observer, tool("lookup_order", "Look up an order.", schema, handler));
const options = instrument(observer, {
  mcpServers: { shop: createSdkMcpServer({ name: "shop", tools: [lookupOrder] }) },
  env: { ...process.env }, // if you set env at all: see below
  // ...the rest of your options
});

await observer.observe("support_turn", { workflow: "support", group: conversation.id }, async () => {
  for await (const message of query({ prompt, options })) { /* ... */ }
});
```

That is all: `instrument` also switches on Claude Code's own telemetry and points it at
this nomi, with the endpoint and the token the observer already holds, so nothing is
set where you launch the agent (runnomi-sdk 1.0.1 or later). A setting you made
yourself is kept; if your app sends Claude Code's telemetry to another collector,
`instrument` leaves it there and model calls are not recorded in nomi. In this SDK
`options.env` replaces the program's environment rather than adding to it, so if you
set `env`, start it from `process.env`.

Events are held in memory only (durable delivery is not in this version). Nothing was
run against the real Anthropic API, where Claude Code's tracing can start a turn before
it is on when its config folder is warm (the receiver then records the call from its
log event).

Example: [examples/typescript/claude-agent-sdk](../../examples/typescript/claude-agent-sdk/).
