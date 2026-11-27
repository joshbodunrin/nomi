# Claude Agent SDK

The SDK starts the Claude Code program as a separate process. Model calls, the turn's
prompt and the replies are read from that program's own log events, and its traces add
detail when they arrive; nomi's adapter records the tool calls in your process. All of
it lands in one run, joined by IDs. Tested with claude-agent-sdk 0.2.140 to 0.2.187 and mcp 2.0 to 2.3
(`pip install "nomi-sdk[claude-agent-sdk] @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"`). This page is the Python SDK; for
TypeScript see [Claude Agent SDK for TypeScript](claude-agent-sdk-typescript.md).

## What is recorded

- Model calls: the model Claude Code reports, tokens (with cache reads and writes),
  duration, Claude Code's own cost estimate (kept apart from nomi's) and the provider's
  request ID; when the call's trace span arrives, also the requested model, the stop
  reason and the program's own retries.
- Prompts and replies, with content capture on (the `dev` profile, the default): the
  prompt of each turn, and the reply text of each model call that answered in text,
  matched to its call by the request ID. `instrument` switches Claude Code's export of
  them on; a value you set yourself is kept.
- Tool calls: name, arguments, result, errors and the exact tool-use ID; subagent IDs;
  file, function and line for in-process SDK MCP tools.
- What your code declares: decisions, issues and side effects.

Not recorded: each model call's own input, the system prompt and thinking (Claude Code
exports only the turn's prompt), a reply for a call that only asked for tools, and
replies when no request ID comes back. Claude Code labels its telemetry beta.

Claude Code's tracing can lose the start of a turn: when its config folder holds
settings an earlier run left, it starts the turn before its tracing is on, so the
turn's first model call has no trace span. nomi still records that call from its log
event; its stop reason, requested model and output cap show as not recorded, and its
start time is the event's time minus its duration.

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

```python
from nomi import Observer
from nomi.integrations.claude_agent_sdk import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
options = instrument(observer, ClaudeAgentOptions(...))   # wherever you build options

with observer.observe("support_turn", workflow="support", group=conversation.id):
    async for message in query(prompt=text, options=options):
        ...
```

That is all: `instrument` also switches on Claude Code's own telemetry and points it at
this nomi, with the endpoint and the token the observer already holds, so nothing is
set where you launch the agent. A setting you made yourself is kept; if your app sends
Claude Code's telemetry to another collector, `instrument` leaves it there and model
calls are not recorded in nomi. Needs nomi-sdk 1.0.1 or later.

An `ANTHROPIC_API_KEY` already set in your shell wins over the one in `.env`
(`load_dotenv()` does not override variables that are set), so a stale key there shows
up as "Invalid API key".

Example: [examples/claude-agent-sdk](../../examples/claude-agent-sdk/).
Full guide: https://runnomi.com/guides/claude-agent-sdk/
