# OpenAI Agents SDK for JavaScript

One call at startup records model calls, tool calls and handoffs from every
`runner.run`. Tested with `@openai/agents` 0.20 to 0.22 (range `>=0.20,<0.23`) and
`openai` 7.62.0 (range `>=7.2,<8`), on Node 22.13. `openai` 7 needs Node 22, so this
route does too.

`runnomi-sdk` 1.0.1 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`).

## What is recorded

- Model calls: the returned model, tokens, status and the output cap the provider
  echoed (Responses API); the requested model and tokens (Chat Completions); the prompt
  and reply.
- Tool calls: name, arguments, result, duration and errors. With `runHooks`, exact
  tool-call IDs, and nomi calls made inside a tool nest under it.
- Structure: task, agent, turn, model, tool and handoff steps, and Runner-managed model
  retries.
- What your code declares: decisions, issues and side effects.

Not recorded: a tool's file and line (JavaScript doesn't say where a function was
defined), a failed model call's error class and HTTP status (the scope around the run
has them), the stop reason and returned model on Chat Completions, retries inside the
`openai` client, and a tool's error message under the default failure handler.

A cancelled run is recorded as cancelled only when your app gives its `AbortSignal` to
a nomi scope around the run:

```ts
await observer.observe("turn", { signal }, () => runner.run(agent, input, { signal }));
```

Then the scope and every framework step that ended in an error after the signal fired
are cancelled. A signal only in `runner.run`'s options, with no scope given it, is not
seen: the run is stored as the framework reports it, failed. A signal that timed out
(`AbortSignal.timeout`) is stored as a failure, not a cancellation.

## Add it

```ts
import * as agents from "@openai/agents";
import { Runner } from "@openai/agents";
import { Observer } from "runnomi-sdk";
import { instrument, runHooks } from "runnomi-sdk/integrations/openai-agents";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });
instrument(observer, agents);                         // once, at startup
const runner = runHooks(observer, new Runner());      // where you create the Runner

await observer.observe("support_turn", { workflow: "support", group: conversation.id, signal }, async () =>
  (await runner.run(agent, input, { signal })).finalOutput);
```

`instrument` adds a trace processor beside the framework's own, and `runHooks` adds
listeners to the Runner or Agent; neither replaces or wraps any method.
Call it after any `setTraceProcessors(...)` of yours. Outside the tested versions it
turns itself off with one line, and your agent runs as usual (`openaiAgentsSupport()`
says why). Under `NODE_ENV=test` the framework creates no spans, so nomi records only
your own scopes; by the framework's source, `OPENAI_AGENTS_DISABLE_TRACING=1` does the
same (not tested). Unlike Python, that switch is not a way to keep nomi and stop the
framework's export to OpenAI.

Events are held in memory only (durable delivery is not in this version). Nothing was
run against a real provider API.

Example: [examples/typescript/openai-agents](../../examples/typescript/openai-agents/).
