# OpenAI Agents SDK

One call at startup records model calls, tool calls and handoffs from every
`Runner.run`. Tested with openai-agents 0.20 to 0.25 and openai 2.45 to 3.57 (`pip install "nomi-sdk[openai-agents] @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.0/nomi_sdk-1.0.0-py3-none-any.whl"`).

## What is recorded

- Model calls: the model, tokens, stop status (Responses API), the output cap, and the
  prompt and reply. An input list over a size bound (a later turn passes the whole
  conversation) is kept as its JSON text, start and end, and named in `field_limits`,
  as in TypeScript ([what nomi stores](../what-is-stored.md#what-can-be-in-it)).
- Tool calls: name, arguments, result, duration and errors. With `run_hooks`, exact
  tool-call IDs and each tool's file, function and line.
- Structure: agent, turn, model, tool and handoff steps, and Runner-managed model retries.
- What your code declares: decisions, issues and side effects.

Not recorded: the stop reason on Chat Completions, retries inside the `openai` client,
and a tool's error message under the default failure handler, which redacts it.

## Add it

```python
from nomi import Observer
from nomi.integrations.openai_agents import instrument, run_hooks

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)                     # once, at startup

with observer.observe("support_turn", workflow="support", group=conversation.id):
    result = await Runner.run(agent, items, hooks=run_hooks(observer))
```

`instrument` adds to the framework's own tracing; it replaces nothing. Outside the
tested versions it turns itself off with one warning, and your agent runs as usual.

Example: [examples/openai-agents](../../examples/openai-agents/).
Full guide: https://runnomi.com/guides/openai-agents/
