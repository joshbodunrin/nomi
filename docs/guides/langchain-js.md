# LangChain.js and LangGraph.js

One call at startup reaches every chain, agent and graph started after it. Nothing
changes where you invoke them, and your own callbacks keep working. Tested with
`@langchain/core` 1.1.49 to 1.5.0 (range `>=1.1.49,<1.6`), and `@langchain/langgraph`
1.2.9 to 1.7.5 (`>=1.2.9,<1.8`) and `langchain` 1.3.5 to 1.6.7 (`>=1.3.5,<1.7`) when
installed, on Node 22.13. The SDK needs Node 22 or later (so do `@langchain/openai` 1.8.5
and `openai` 7).

`runnomi-sdk` 1.0.0 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.0/runnomi-sdk-1.0.0.tgz`).

## What is recorded

- Model calls: requested and returned model, tokens, stop reason, the output cap, the
  provider's response ID (streamed replies too), and the prompt and reply.
- Tool calls: name, arguments, result, errors with their type, and the provider's
  tool-call ID.
- Structure: graph, node, chain, model and tool runs; each LangGraph node as a step;
  retries LangChain runs as separate runs, interrupts and cancellations.
- What your code declares: decisions, issues and side effects.

Not recorded: a tool's code location (the callback carries the tool's name, not its
function), retries inside one model call, graph state passed between nodes, and the
returned model of a streamed `ChatAnthropic` reply with `@langchain/anthropic` 1.6.6.
A nomi call made inside a LangChain tool joins the scope around the run, not the tool's
step.

## Add it

```ts
import * as context from "@langchain/core/context";
import { Observer } from "runnomi-sdk";
import { instrument } from "runnomi-sdk/integrations/langchain";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });
instrument(observer, context);           // once, at startup, before anything that starts runs

await observer.observe("support_turn", { workflow: "support", group: conversation.id }, () =>
  graph.invoke(inputs));
```

Pass your own `@langchain/core/context` module: the adapter never loads the framework.
`@langchain/core` keeps its hooks in its asynchronous context, so a run started from a
timer, server or listener set up before `instrument` is not reached: call `instrument`
first, next to `Observer.fromEnv`. Outside the tested versions it turns itself off with
one line (`langchainSupport()` says why).

Events are held in memory only (durable delivery is not in this version). Nothing was
run against a real provider API.

Example: [examples/typescript/langchain](../../examples/typescript/langchain/).
