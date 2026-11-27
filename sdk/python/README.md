# nomi Python SDK

`import nomi`, installed from the release's wheel (below; it is not on the Python
package index). Records what your agent does and sends it to a
nomi home. Python 3.10 or later; tested on CPython 3.13.1, macOS Intel. Delivery is
asynchronous by default, durable on request. What each framework adapter records is
below; what goes over the wire is in [wire format](../../docs/wire-format.md). Start
with [Get started](../../docs/getting-started.md).

To run the SDK's tests, from `sdk/python`:

```sh
python3.13 -m venv .venv
.venv/bin/pip install -r requirements-tested.txt
.venv/bin/pip install '.[openai-agents,langchain,claude-agent-sdk,test]'
export NOMI_RECEIVER=/absolute/path/to/nomi-receiver   # from the nomi download
.venv/bin/python -m pytest -q tests
```

The tests are offline: they make their own private directories, test token and
deterministic agents, and call no model endpoint. The tests that send to a real
receiver start the `nomi-receiver` program from the download; without
`NOMI_RECEIVER` (or `nomi-receiver` on your PATH) they are skipped.

```python
from nomi import Client
from nomi.integrations.openai_agents import instrument

# Token is read by the application from its private configuration, never a URL.
async with Client("http://127.0.0.1:4320", write_token, "my-service") as client:
    instrument(client)  # additive and idempotent for this client
    # Keep your existing Agent definitions and Runner calls.
    result = await Runner.run(my_agent, my_input)
    await client.aflush(timeout=5)
    health = client.diagnostics()
```

For applications, prefer an `Observer` (see "What the OpenAI Agents adapter records").

Core installation requires protobuf bindings but not OpenAI Agents. Use
`with client.operation("custom-step"):` inside normal synchronous/async code
for custom observations; it never retries or changes your code's result. Exceptions
and cancellation propagate. Concurrent async tasks use ContextVar parentage.

No network I/O occurs in native callbacks. In default async mode, one daemon worker sends a bounded queue;
queue overflow drops telemetry and increments local counters. Check delivery_failed,
dropped, partial_rejected and callback_errors even after a successful flush.
An abrupt process kill can erase any queued start or result. A receiver's durable
acknowledgment protects only the received evidence, not the rest of a session. It
means the receiver stored the request: a nomi crash keeps it. With the receiver's
default durability (`batched`), it is synced to disk in the background within about
100 ms, so a power loss or OS crash can lose up to that last interval of acknowledged
events; `nomi configure -durability sync_each_request` syncs before each
acknowledgment. A durable-delivery client is not exposed to this: it asks the receiver
to sync before answering (`Nomi-Sync: required`) and reclaims an event from its spool
only when the answer says it is on disk.

Content capture defaults off; opt in with `capture_content=True` only when inputs,
outputs and detailed errors are appropriate for local persistence. Upstream disabled
content stays absent. nomi policy does not govern other exporters. Names and
identifiers still count as metadata and may be sensitive. Captured text is masked for
common credential shapes (`sk-`/GitHub/Slack/AWS keys, bearer tokens, JWTs, private
keys, `password=`-style pairs); this is best effort, not a secret detector. Long text
keeps its start and its end with `[... N characters not captured ...]` between them
(`state: "truncated"`, `original_characters`). A framework model call's input that is
a list and over a bound (a later OpenAI Agents turn passes the whole conversation) is
kept the same way as its JSON text and named in `field_limits`, as the TypeScript SDK
does; see [what nomi stores](../../docs/what-is-stored.md#what-can-be-in-it).

Create clients **after** process spawning. Never pass a live client to a spawned
worker. After Unix fork, inherited clients refuse enqueue/flush/close and report
`fork_invalid`; create a new client in the child. Forking a multithreaded Python
process remains generally discouraged; tests verify this client's guard, not
framework-wide fork safety. No process-wide provider is replaced. Closing disables
this client's native processor; see the documented native removal limitation.

Configurable client bounds: queue_size, max_event_bytes, batch_size, retries and
request_timeout. Defaults: 4096 entries (at most 16 MiB queued)/32 KiB/256
entries per request/2 retries/0.5 seconds (2.0 seconds for a remote endpoint: https,
plain http off loopback, or `remote=True`). The worker packs queued
events into requests of up to about 1 MB (spans in one OTLP request, lifecycle
events through the batch endpoint), because each receiver request costs a disk
sync; durable mode sends and reclaims stored records the same way. Filtering/serialization still
cost callback time; no hard latency or process RSS guarantee is offered.

## Explanations and application decisions

With `capture_content=True`, native exposed summary_text and explicitly phased
commentary are exported distinctly; unlabelled assistant output stays ordinary
output. Capture depends on upstream content policy. Synthetic provider-shaped
fixtures qualify the parser, not live provider behavior.

```python
# client was created with capture_content=True
with client.operation("choose-source"):
    client.explain("developer_plan", "Read the supplied local fixture.")
    client.explain(
        "developer_decision",
        "Use the local fixture selected by the caller.",
        action_ids=["read-fixture-1"],  # explicit application assertion
        source_time="2026-11-01T12:00:00Z",  # optional; never filled in as source time
        content_allowed=True,  # set False when application policy forbids content
    )
```

These are application-provided explanations, never provider reasoning. Outside a
manual operation, pass explicit mapped wire `trace_id`/`span_id`; Runner context
is not implicitly read. Return value is an explanation ID, not a delivery receipt.
Inspect diagnostics and stop the receiver before running its `-inspect` command.
Inspection view v2 retains content, omission/truncation, source and receipt times,
representations and receipt references. See [wire format](../../docs/wire-format.md).

## Version support and safe installation

The OpenAI Agents adapter supports a tested range, `openai-agents >=0.20,<0.26` with
`openai >=2.45,<4` (0.20 takes openai 2.x; 0.21 and later 3.x). The combinations
executed are listed under [Tested combinations](#tested-combinations). Older releases
are not supported: before 0.20 a tool error that ends the run is not on the agent's
span (the agent step reads as successful), 0.19.0 and earlier do not expose a function
tool's own function (code locations are lost), and 0.18.0 fails inside the framework
with openai 2.45 and 2.54 (0.4.2 to 0.17.8 too, with 2.54). Outside the range, every adapter's `instrument`
records nothing for that framework, logs one `nomi: ... adapter off`
warning and adds a setup note; the agent runs as usual. `instrument(...,
strict=True)` raises instead, at startup, never during a run.

The range covers `openai` as well as `openai-agents`: a framework's own declared
constraints are not taken on trust.

New framework releases are qualified, not pinned one by one: each is installed in a
throwaway environment and run through the real-framework tests offline before the
range in `nomi/compatibility.py` is widened.

The LangChain adapter supports `langchain-core >=1.1.2,<1.9`, and when
installed `langgraph >=1.0.2,<1.3` and `langchain >=1.1.0,<1.6` (both optional: a
plain LangChain app needs neither). Before langchain-core 1.1.2 a tool's callbacks carry
no tool-call ID when it starts, so a tool that raises is recorded without one. The
combinations executed are listed under [Tested combinations](#tested-combinations).
Provider packages are not gated: a field one doesn't give is recorded as unknown.
`langchain_support()` is the preflight; outside the range `instrument` turns itself
off and warns (or raises with `strict=True`). New releases are qualified the same way.

The Claude Agent SDK adapter supports `claude-agent-sdk >=0.2.140,<0.2.188`
with `mcp >=2.0,<2.4`, ranged by patch release because the SDK releases often and the
Claude Code program it includes labels its tracing beta. 0.2.140 is the first release
that takes mcp 2.x; earlier ones build the MCP tool call without its `_meta`, which
carries the tool-use ID, so a tool's code location and the calls made inside it could
not be tied to its step. The combinations executed are listed under
[Tested combinations](#tested-combinations). The opt-in real-API check (two
claude-haiku-5-5 turns, the second on a warm config folder) passed on 0.2.140 and
0.2.187: both turns whole runs, with the prompt, each model call, the reply and the
tool call (2026-11-22). On 0.2.187 two of the program's traces arrived outside the
turn's trace; the turns were still whole. `claude_agent_sdk_support()` is the preflight.

Installing the integration extra can change an application's Agents/OpenAI packages.
For an existing application, first review
`python -m pip install --dry-run "nomi-sdk[openai-agents] @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"` and use its own lockfile.
Core installation does not require Agents. Read-only preflight imports no
framework/provider client:

```python
from nomi.compatibility import openai_agents_support

print(openai_agents_support())
```

Reproduction manifest: `requirements-tested.txt`. Tests execute on CPython
3.13.1/macOS Intel; Python >=3.10 is a syntax/package baseline. No real credentials
or paid provider calls are required or authorized by these tests.

### Tested combinations

Every combination the offline suite has run against, from `nomi/compatibility.py`
(`*_TESTED_COMBINATIONS`). A range also accepts releases between these.

OpenAI Agents:

<!-- tested: openai-agents (generated from nomi/compatibility.py; test_readme_versions checks it) -->
| openai-agents | openai | pydantic |
|---|---|---|
| 0.20.0 | 2.45.0 | 2.14.4 |
| 0.20.0 | 2.54.0 | 2.14.4 |
| 0.21.0 | 3.0.0 | 2.14.4 |
| 0.21.1 | 3.57.0 | 2.14.4 |
| 0.22.0 | 3.0.0 | 2.14.4 |
| 0.22.1 | 3.57.0 | 2.14.4 |
| 0.22.2 | 3.57.0 | 2.14.4 |
| 0.22.3 | 3.20.0 | 2.14.4 |
| 0.23.1 | 3.30.0 | 2.14.4 |
| 0.24.0 | 3.51.0 | 2.14.3 |
| 0.24.0 | 3.51.0 | 2.12.3 |
| 0.24.0 | 3.57.0 | 2.14.4 |
| 0.25.0 | 3.0.0 | 2.14.4 |
| 0.25.0 | 3.57.0 | 2.14.4 |
<!-- /tested -->

LangChain (langgraph and langchain are optional at run time):

<!-- tested: langchain (generated from nomi/compatibility.py; test_readme_versions checks it) -->
| langchain-core | langgraph | langchain | langchain-anthropic | langchain-openai |
|---|---|---|---|---|
| 1.1.2 | 1.0.4 | 1.1.0 | 1.2.0 | 1.1.0 |
| 1.1.3 | 1.0.2 | 1.1.3 | 1.2.0 | 1.1.3 |
| 1.1.3 | 1.0.4 | 1.1.3 | 1.2.0 | 1.1.3 |
| 1.2.31 | 1.0.10 | 1.2.0 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.0 | 1.2.11 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.1 | 1.2.12 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.2 | 1.2.13 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.3 | 1.2.14 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.4 | 1.2.14 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.5 | 1.2.15 | 1.4.1 | 1.1.14 |
| 1.2.31 | 1.1.6 | 1.2.15 | 1.4.1 | 1.1.14 |
| 1.3.0 | 1.1.7 | 1.2.15 | 1.4.1 | 1.2.0 |
| 1.3.0 | 1.1.8 | 1.2.15 | 1.4.1 | 1.2.0 |
| 1.3.0 | 1.1.9 | 1.2.15 | 1.4.1 | 1.2.0 |
| 1.3.3 | 1.1.10 | 1.2.18 | 1.4.3 | 1.2.1 |
| 1.4.0 | 1.2.0 | 1.3.0 | 1.4.4 | 1.2.2 |
| 1.4.1 | 1.2.1 | 1.3.1 | 1.4.4 | 1.2.2 |
| 1.4.1 | 1.2.2 | 1.3.2 | 1.4.4 | 1.2.2 |
| 1.6.0 | 1.2.11 | 1.4.0 | 1.6.0 | 1.6.0 |
| 1.7.7 | 1.2.20 | 1.4.10 | 1.7.9 | 1.7.4 |
| 1.8.1 | 1.2.22 | 1.5.0 | 1.7.10 | 1.8.0 |
| 1.8.4 | 1.2.24 | 1.5.2 | 1.7.12 | 1.8.5 |
<!-- /tested -->

Claude Agent SDK (with the Claude Code program it includes):

<!-- tested: claude-agent-sdk (generated from nomi/compatibility.py; test_readme_versions checks it) -->
| claude-agent-sdk | claude-code | mcp |
|---|---|---|
| 0.2.140 | 2.1.235 | 2.0.0 |
| 0.2.140 | 2.1.235 | 2.3.0 |
| 0.2.141 | 2.1.236 | 2.3.0 |
| 0.2.144 | 2.1.239 | 2.3.0 |
| 0.2.145 | 2.1.247 | 2.3.0 |
| 0.2.146 | 2.1.248 | 2.3.0 |
| 0.2.148 | 2.1.251 | 2.3.0 |
| 0.2.150 | 2.1.257 | 2.3.0 |
| 0.2.152 | 2.1.259 | 2.3.0 |
| 0.2.153 | 2.1.273 | 2.3.0 |
| 0.2.154 | 2.1.274 | 2.3.0 |
| 0.2.155 | 2.1.275 | 2.2.0 |
| 0.2.158 | 2.1.280 | 2.3.0 |
| 0.2.159 | 2.1.281 | 2.3.0 |
| 0.2.160 | 2.1.283 | 2.3.0 |
| 0.2.161 | 2.1.284 | 2.3.0 |
| 0.2.162 | 2.1.285 | 2.3.0 |
| 0.2.164 | 2.1.292 | 2.3.0 |
| 0.2.165 | 2.1.294 | 2.3.0 |
| 0.2.166 | 2.1.299 | 2.3.0 |
| 0.2.167 | 2.1.300 | 2.3.0 |
| 0.2.168 | 2.1.301 | 2.3.0 |
| 0.2.169 | 2.1.305 | 2.3.0 |
| 0.2.170 | 2.1.306 | 2.3.0 |
| 0.2.171 | 2.1.307 | 2.3.0 |
| 0.2.173 | 2.1.309 | 2.3.0 |
| 0.2.174 | 2.1.310 | 2.3.0 |
| 0.2.175 | 2.1.314 | 2.3.0 |
| 0.2.177 | 2.1.317 | 2.3.0 |
| 0.2.178 | 2.1.318 | 2.3.0 |
| 0.2.180 | 2.1.321 | 2.3.0 |
| 0.2.184 | 2.1.327 | 2.0.0 |
| 0.2.184 | 2.1.327 | 2.0.1 |
| 0.2.184 | 2.1.327 | 2.1.1 |
| 0.2.184 | 2.1.327 | 2.3.0 |
| 0.2.185 | 2.1.328 | 2.3.0 |
| 0.2.187 | 2.1.330 | 2.3.0 |
<!-- /tested -->

### What the OpenAI Agents adapter records

```python
from nomi import Observer
from nomi.integrations.openai_agents import instrument, run_hooks

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)                     # once, at startup; beside the default exporter
...
with observer.observe("support_turn", workflow="support", group=conversation.id, step="reply"):
    result = await Runner.run(agent, items, hooks=run_hooks(observer, inner=app_hooks))
```

A `Runner.run` inside an `observe` scope joins that scope's run, so declared
decisions and the framework's model and tool calls read as one run. While a function tool
runs, manual observations made inside it (an `observer.tool(...)` around each HTTP
attempt, say) nest under that tool's span. `run_hooks` is
optional; `inner` keeps the application's own hooks. A disabled observer makes both
calls no-ops (`run_hooks` returns `inner`).

| Fact | Responses API | Chat Completions | Source |
| --- | --- | --- | --- |
| Model | returned (`response.model`) | requested only | response / generation span |
| Tokens | input, output, cached, reasoning | input, output, total | span usage |
| Stop reason | `status` (`completed`); an incomplete reply raises `ModelBehaviorError` in 0.24 (other releases not checked) and its usage is lost | unavailable (`finish_reason` is not on the span) | |
| Requested output cap | the provider's echo (`requested_max_output_tokens_source: provider_response_echo`) | the request (`source: request`) | |
| Prompt and reply | input, instructions echo, output items; an input list over a bound is kept as its JSON text, start and end, and named in `field_limits` | messages in and out; the same for the messages list | with content capture |
| Tool name, arguments, result | yes | yes | function span |
| Tool error | message when the tool has its own `failure_error_function`; the default handler redacts it ("Error details are redacted.") | same | function span |
| Model call error | the exception's type, HTTP status code and message (with content capture) and the client's attempts, read while the span ends; the span's own error says only "Error getting response" | same | the exception |
| Tool-call ID | `run_hook` (exact), else `matched_model_response` (name and arguments in the same turn), else `ambiguous_model_response` with candidates, or `unknown` | same | |
| Tool code location | file, function, line with `run_hooks`; otherwise `code_location_unavailable` says why | same | |
| Parent and child | task, agent, turn, model, tool, handoff spans | same | span parent IDs |
| Model retry | Runner-managed retry (`ModelSettings.retry`): a failed model span beside the successful one in the same turn. The `openai` client's own retries are not on the spans: each model call says "retries by the provider client are not reported on this route" (one longer span). | same | |
| Tool retry | not a framework concept; retries inside a tool are not seen | same | |
| Span status | error when the framework says so; otherwise unspecified, never assumed successful (a cancelled tool's span ends without error) | same | |

Decisions, issues, results, effects and logical actions are still declared by the
application (`observer.decision`, `observer.tool(..., action_id=...)`); no hook provides them.

### What the LangChain and LangGraph adapter records

```python
from nomi import Observer
from nomi.integrations.langchain import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)                     # once, at startup; nothing changes at invoke calls
...
with observer.observe("support_turn", workflow="support", group=conversation.id, step="reply"):
    state = graph.invoke(inputs, context=context)
```

`instrument` adds one callback handler through langchain-core's configure hook. It
reaches every LangChain and LangGraph run in the process, sync or async, streamed or
not, from any thread, beside the callbacks the app passes in `config` and beside
LangSmith; it replaces nothing. A run started inside an `observe` scope joins that
scope's run; outside one, each top-level run is its own run. Manual observations made
inside a tool (an `observer.tool(...)` around each HTTP attempt, say) nest under that
tool. A disabled observer makes `instrument` a no-op.

| Fact | `ChatAnthropic` | `ChatOpenAI` (Chat Completions) | Source |
| --- | --- | --- | --- |
| Model | requested (invocation params) and returned (`model_name`) | same | callbacks |
| Tokens | input, output, total (cache reads as cached) | same; streamed: none unless the app sets `stream_usage=True` | `usage_metadata` |
| Stop reason | `stop_reason` (`end_turn`, `tool_use`, `max_tokens`) | `finish_reason` (`stop`, `tool_calls`, `length`) | response metadata |
| Requested output cap | `max_tokens` from the request (`source: request`) | `max_tokens` / `max_completion_tokens` | invocation params |
| Provider response ID | yes; streamed: unavailable | yes; streamed: unavailable | response metadata |
| Prompt and reply | messages in, message out with tool calls | same | with content capture |
| Tool name, arguments, result | yes | yes | tool callbacks |
| Tool error | an unhandled exception: errored, with type and message; a tool's handled error (`handle_tool_error`): errored, the message as its result | same | |
| Tool-call ID | the provider's ID, exact (basis `callback`) | same | `tool_call_id` |
| Tool code location | file, function, line of the tool's function when it runs through `BaseTool.run`/`arun`; otherwise `code_location_unavailable` | same | the running tool |
| Parent and child | graph, node, chain, model and tool runs | same | `run_id` / `parent_run_id` |
| Graph steps | each LangGraph node as a step (`step`, `graph_step`, `graph_task`) | same | node metadata |
| Model retry | `.with_retry()`: each attempt is its own model call (failed ones errored) under one retry run; no retry event. Retries inside the provider client (`max_retries`) are one longer call: a failed call shows its attempts (`provider_attempts`, from the anthropic or openai client's `x-stainless-retry-count` on its last request); a successful one says they are not reported, since a reply keeps no request. | same | |
| Rejected tool call | a call naming no tool the agent has (LangGraph's ToolNode answers it with an error and runs nothing): a failed tool step, `rejected_by_framework`, type `tool_call_rejected`, with the framework's message | same | the node's output |
| Node retry (`RetryPolicy`) | an errored node run, then a new one with the same `graph_task`; no attempt number | same | |
| Interrupt and resume | the paused node ends with `deferred: GraphInterrupt`, not an error; the resume is a new run that re-runs the node, same `graph_task` (join them with `observe(group=thread_id)`) | same | |
| Span status | success or error as the framework reports it; cancelled runs as cancelled | same | |

Not recorded: graph state passed between nodes (it can be large and is often not
JSON; model and tool content are recorded), anything below a tool's boundary (HTTP
retries in the app's own client) unless declared, and hidden reasoning.

Decisions, issues, results, effects and logical actions are still declared by the
application; no callback provides them.

### What the Claude Agent SDK route records

The SDK starts the Claude Code program as a separate process: model calls happen there
and are read from that program's own OpenTelemetry export (collector mapping
`claude-code/1`). Each model call and the turn's prompt come from Claude Code's log
events (`api_request`, `user_prompt`, `assistant_response`); its spans, when they
arrive, are joined to the same call by request ID and add detail. Claude Code's
tracing is beta and can lose the start of a turn: on a warm config folder it begins
the turn before its tracing is on, so the interaction span and first model call are
never created and later spans arrive with no parent. The log events still arrive, so
every call is recorded; one known only from its event has less detail (below). The
adapter records what only the app's process sees, the tool calls:

```python
from nomi import Observer
from nomi.integrations.claude_agent_sdk import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
...
options = instrument(observer, ClaudeAgentOptions(...))   # wherever options are built
with observer.observe("support_turn", workflow="support", group=conversation.id, step="reply"):
    async for message in query(prompt=message, options=options):
        ...
```

`instrument` returns a copy of the options with nomi's hooks after the app's own
(`PreToolUse`, `PostToolUse`, `PostToolUseFailure`) and the in-process SDK MCP servers'
tool calls wrapped (once). With `CLAUDE_CODE_MAX_OUTPUT_TOKENS` set, it adds the cap to
Claude Code's resource attributes (`OTEL_RESOURCE_ATTRIBUTES`, beside the app's own).
A disabled observer returns the options unchanged.

That one call also switches on Claude Code's own export to this nomi (1.0.1 or later),
so nothing is set where the agent is launched: in the `env` it gives the program it
sets `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`,
`OTEL_TRACES_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
`OTEL_EXPORTER_OTLP_ENDPOINT` (the observer's endpoint) and
`OTEL_EXPORTER_OTLP_HEADERS` (`Authorization=Bearer <token>` with the token the observer
read from its token file, and a literal space, because Claude Code does not decode
`%20`). The token is in the program's environment only: it is not written to a file
or a log, and printing the options shows a placeholder in its place. A value the app
set, in `env` or the process environment, is kept. Nothing is switched on, and the
token goes nowhere, when the app's own settings would not export to this nomi:
telemetry it turned off, an OTLP endpoint that is another collector, another protocol
or traces exporter, or its own `OTEL_EXPORTER_OTLP_HEADERS` with no endpoint. A
`query()` inside an `observe` scope passes the scope's trace into the program
(`TRACEPARENT`), so its events and spans join the scope's run. A span that arrives
with no parent, in a trace of its own, joins the run whose events or tool steps name
its request ID or tool-use ID; nothing is joined by time or order.

With the program exporting to this nomi, `instrument` switches on
`OTEL_LOGS_EXPORTER=otlp` in the options' env (model calls are read from the log
events), and with content capture on (the `dev` profile) also Claude Code's prompt
and reply settings: `OTEL_LOG_USER_PROMPTS=1` (the turn prompt) and
`OTEL_LOG_ASSISTANT_RESPONSES=1` (each model call's reply text, as a log event the
receiver puts on that call by its request ID). It also sets
`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=500`: Claude Code waits for its exporters at the end
of every `query()` (2 s by default), so a receiver that accepted and never answered
added 3.1 s a turn. A value the app set itself is kept.
Nothing is switched on with telemetry off or sent elsewhere, or when the app's own
logs exporter points at another endpoint (the events would go there too). Claude Code cuts text at
`CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH` (about 60 KB); a cut reply is shown as truncated
with its original length.

With nomi up, Claude Code waits at most 500 ms for its own exporters at the end of each
`query()` (`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`, which `instrument` sets when the app
has not; Claude Code's default is 2 s), and when other processes sync to disk heavily it
can drop its last export, so the last reply, or, with Claude Code's span export off, the
model calls, may not reach nomi. The model call then keeps what its span recorded
(status, stop reason, tokens, request ID) and says
`output_not_recorded: "no_reply_event"`; a run whose model calls were lost has no model
steps and says `model_calls: "unknown"`, with the reason in `model_calls_unknown` and in
`unknowns` (no model call from Claude Code reached this home), and `tokens: "unknown"`
("token usage was not reported"). When only some of a run's model calls are lost,
nothing stored shows it: the run shows the calls that arrived, and a lost reply still
says `output_not_recorded: "no_reply_event"`.
An app can set `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`
higher itself, and its value is kept, at the cost of up to that long at the end of each
`query()` when nomi hangs.

| Fact | Value | Source |
| --- | --- | --- |
| Model call | one per `api_request` (`api_error` when it failed, `api_refusal` when refused) | Claude Code log event; the `llm_request` span joins it by request ID |
| Model | the model Claude Code reports ("Model used"); on `api_error`, the model requested (the request was rejected, so none answered); the requested model from the span when it arrived | event; span |
| Failed call | `api_error`: type `api_error`, the HTTP status code and Claude Code's error text; its reply is "none: the call failed" | event; span |
| Tokens | input, output; cache reads and writes beside them | event, or span |
| Duration | the event's `duration_ms`; the span's start and end when it arrived. Event only: start is the event's time minus its duration, labelled derived | event; span |
| Cost | Claude Code's own estimate (`claude_code_cost_usd`), kept apart from nomi's estimate | event |
| Stop reason | `stop_reason` (`tool_use`, `end_turn`, ...); unknown for a call whose span never arrived (`refusal` from `api_refusal`) | span |
| Requested output cap | the app's `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (source `claude_code_env_setting`); unknown when unset. Claude Code lowers a setting above the model's limit | the adapter passes it as a resource attribute |
| Provider ID | the request ID (`req_...`, `response_id_kind: provider_request_id`), not the message ID; shown on the step as `provider_request_id`, never as `response_id` | event and span |
| Prompt | the turn's prompt, on the interaction step, or on a turn step built from the event when that span was never created; dev profile | `claude_code.user_prompt` event |
| Reply | the reply text of each call that answered in text (`output_source: claude_code.assistant_response`); a call that only asked for tools has none (its tool calls are the tool steps); dev profile | `claude_code.assistant_response` log event, matched by request ID |
| Model retry | the program's own retries: `provider_attempts` on the one model call | span |
| Per-call input, system prompt, thinking | unavailable (only the turn prompt is exported; the raw request bodies Claude Code can export are not read) | |
| Tool name, arguments, result | yes | hooks |
| Tool error | errored, with the message (a raised exception or an `is_error` result) | `PostToolUseFailure` |
| Tool-call ID | exact (basis `hook`); the same ID is on the program's tool span | hooks |
| Subagent | `subagent_id` and `subagent_type` on a subagent's tool calls | hooks |
| Tool code location | file, function, line for in-process SDK MCP tools; otherwise `code_location_unavailable` | the wrapped server |
| Manual calls in a tool | nest under the tool (`observer.tool(...)` around an HTTP attempt) | the wrapped server |
| Parent and child | scope > the program's interaction (or the turn step from the prompt event) > model calls; the app's tool steps under the scope, with the program's tool children under them | events, spans and hooks |
| Tool retry | not a concept; a repeated call is a new tool-use ID | |

Each model call and its tokens are counted once (the adapter reports none), and a tool
call both sides report is one step, the adapter's. Supported: `claude-agent-sdk
>=0.2.140,<0.2.188` with `mcp >=2.0,<2.4` (`claude_agent_sdk_support()`, which also names
the Claude Code version the SDK includes). `opentelemetry-api` must be importable for the trace to pass
into the program (mcp 2.x installs it). Decisions, issues, results, effects and logical
actions are still declared by the application.

## Frameworks that write OpenTelemetry GenAI spans

Pydantic AI, Google ADK and the Vercel AI SDK write their own OpenTelemetry GenAI spans.
Their OTLP export to the home's receiver records model and tool calls; the collector
reads them. For Pydantic AI and Google ADK one call sets that export up for the
observer's nomi (1.0.1 or later), and the usual `observe` scope adds what the spans
don't carry (decisions, issues, effects, attempts):

```python
from nomi import Observer
from nomi.integrations.pydantic_ai import instrument      # or: nomi.integrations.google_adk

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)                                      # once, at startup

with observer.observe("support_turn", workflow="support", group=conversation.id, step="reply"):
    result = agent.run_sync(message, deps=deps)      # Pydantic AI's spans join this run
    observer.decision("refund_approved", "order A-2001")
```

`instrument(observer)` needs `opentelemetry-sdk` and
`opentelemetry-exporter-otlp-proto-http` beside the framework (1.38 to 1.45). It

- gives the framework's OTLP span exporter this nomi's traces address (`/v1/traces`
  only, so ADK starts no metrics or logs exporter), the write token the observer read
  from its token file, the observer's request timeout as the export timeout (0.5 s on
  this machine: a down or hanging nomi adds under a second, where the exporter's
  defaults add 12 to 20 seconds) and no compression. The token goes to the exporter
  object only: not into the process environment, a file or a log;
- puts the commit (`vcs.ref.head.revision`) and the run identity (`nomi.project`,
  `nomi.agent`, `nomi.root_commits`) on the tracer provider it creates, beside what
  `OTEL_RESOURCE_ATTRIBUTES` says, which wins;
- for Pydantic AI, switches on its instrumentation for every agent
  (`Agent.instrument_all`), with prompts and replies under the `dev` profile and
  without them under `metadata`; for ADK, under the `dev` profile, sets
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY` for the process when
  the app has not set it (ADK records no content without it).

What the app set is kept: its own tracer provider (nomi's exporter is added to it, and
its resource stays as it is), its own `Agent.instrument_all(...)` settings, its own ADK
content setting, and an exporter that already sends to this nomi (the `OTEL_*`
variables below), which gets no second one. `nomi.integrations.genai_spans.export_spans(observer)`
is the same export setup alone, for another framework that writes GenAI spans through
the global tracer provider.

The tracer provider is set up whether nomi is on or off. Once a framework's spans are
recorded, provider clients (anthropic, openai) send a `traceparent` header with their
requests; with the provider there in both states, the agent's requests to its model
provider are the same with nomi on, off, down or hanging. With nomi off the spans are
created and dropped: no exporter is added and nothing is sent.

Without this SDK in the process (spans only), point the framework's own exporter at the
receiver with the standard variables, set where the process is launched (that exporter
cannot read a token file):
`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<token>`,
`OTEL_RESOURCE_ATTRIBUTES=vcs.ref.head.revision=<commit>` and
`OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5` (seconds, in the Python exporter). Leave
compression off.

With `opentelemetry-api` importable and a tracer provider that records installed (the
framework's), a root scope becomes the current OpenTelemetry span while it is open, so
spans the framework starts inside it share its trace (one run), and an `observer.tool(...)` inside a framework tool nests under that tool. An
application's spans from another trace, such as an HTTP request span, are left alone.
Without such a provider no scope is made current: nothing could be linked, and provider
clients (anthropic, openai) send the current span to the model provider as a
`traceparent` header, so nomi would change what the app sends.
When every OTLP span exporter in the process sends to
this nomi, the SDK keeps the exporter's per-attempt failure lines (`Transient error ...`,
`Failed to export spans batch ...`) off stderr and counts them into its one closing
`not delivered` line. An exporter that sends anywhere else keeps its lines.
What is read, and what is unavailable per framework, is in
`skills/attach-nomi/references/routes.md`.

## Checking the connection

`python -m nomi.check` checks, in the agent's own environment, that an event would
reach nomi and be accepted: it reads the same settings as `Observer.from_env`
(`{prefix}_ENDPOINT`, `{prefix}_TOKEN_FILE`, `{prefix}_ALLOW_INSECURE_HTTP`,
`{prefix}_REMOTE`, `{prefix}_SPOOL_DIR`, `{prefix}_SOURCE`), builds the same client and sends up to five empty
requests to the receiver's `POST /inspector/v1/check` over it (the same TLS checks
with `SSL_CERT_FILE`, timeouts and connection reuse). It prints one `key: value`
line per fact (whether nomi was reached, the token accepted and the certificate
trusted, round-trip times, the endpoint's timing values, the durable folder, insecure
http), or one JSON object with `--json`; `--prefix` for another prefix. It stores no
run and no event and never prints the token. Exit code 0 only when an event would be
accepted. The TypeScript SDK's `npx nomi-check` prints the same keys.
[Where nomi runs](../../docs/where-nomi-runs.md#check-the-connection) shows its
output.

## When nomi is down, hangs or refuses the token

The agent never waits on nomi while it runs; only the export thread does. At
`close()` (and at exit) async delivery stops waiting as soon as one attempt made during
close finds nomi unreachable, so a down nomi costs one refused attempt at exit, not
the whole close timeout. When nomi accepts and never answers, close waits for the
attempt in flight about 0.25 s plus 1 s per MB it sent (a healthy local nomi answers
the largest batches in well under that), never past its request timeout, and makes no
further attempt; after an attempt that already timed out it adds no time. nomi
answers once a request is written to its journal and syncs to disk in the background
(its default durability, `batched`), so heavy disk syncing by other processes does not
delay the answer past the 0.25 s. The exception is a nomi configured to sync each
request before it answers (`nomi configure -durability sync_each_request`), or a disk
too slow for even the write: a healthy nomi can then answer later than the 0.25 s, and
close gives up waiting and logs the one line below with `last failure: no answer within
close's wait`. Those events are counted, never lost silently. What was not delivered is lost
(use durable delivery to keep it) and is reported once on the `nomi` logger:

A remote endpoint (https, or plain http off loopback with `allow_insecure_http`) gets
its own timing, from the endpoint: close waits 1.0 s plus 1 s per MB in flight,
counted from close for every attempt (so at most 2.0 s, about 1.0 s for small batches),
the request timeout is 2.0 s when not set, and one connection is kept and reused while
it has been idle under 5 s; during close, an answer with any 5xx stops the wait, as a
refused connection does. Loopback keeps the values above. When nomi is on another
machine behind a loopback address, as through an SSH tunnel (`ssh -L`), say so with
`remote=True` (or `{prefix}_REMOTE=1` for `from_env`; only `1` turns it on): the
endpoint then gets the remote timing too. It changes the timing only: it prints
nothing, needs no insecure setting and allows no other endpoint, and sends the same
requests, headers and event fields. `nomi.endpoint.delivery_kind(endpoint, remote=...,
allow_insecure_http=...)` returns `"loopback"` or `"remote"`, the timing an endpoint
gets. The timing was measured through a delay proxy on one machine, not a real network.

If nomi answers `429` during close (its two request slots are busy, as when several
processes close at once), close sends that batch again inside the wait it already had
for that attempt, never past it: after `Retry-After` when that fits, else after a
50 ms backoff, else not at all. Close never holds longer than its wait above. A batch
still refused, or a resend still unanswered when the wait ends, is lost and said as
below. With five processes closing together, 30 rounds per endpoint kind, no Python
process on loopback lost a batch and 5 of 150 on a remote endpoint did (their resend
was still in flight when the 1.0 s wait ended), against 66 and 31 of 150 before;
nothing was lost unsaid.

- `nomi: N events from this process were not delivered (last failure: ...)`; when close
  stopped waiting for nomi's answer, the events of that attempt are said to be possibly
  stored (nomi may have stored them without answering). All N count in
  `diagnostics()["lost_since_boot"]`.
- `nomi: the receiver rejected the write token (HTTP 401) ...` (once per boot)
- `nomi: not recording (...)` when `from_env` setup fails, for example a
  missing token file

Counts and categories only; never payloads or the token. See
[what nomi stores](../../docs/what-is-stored.md) for what is recorded and how to
limit it.

## Durable delivery and stopped recovery

Durable mode adds synchronous local file and directory synchronization
to callbacks. It preserves all successfully admitted bounded wire records: starts,
completed spans, explicit cancellation and explanations. Large original payloads
are truncated/omitted before persistence; absent callbacks remain absent.

```python
client = Client(
    "http://127.0.0.1:4320",
    write_token,
    "my-service",
    delivery="durable",
    spool_directory="/absolute/private/client-spool",
    source="local-sdk",  # must match the receiver's -source
    capture_content=False,
    journal_bytes=16 * 1024 * 1024,
    journal_records=1024,
    recovery_batch=128,
)
instrument(client)
# Run the application normally. No receiver access occurs in callbacks.
finished = client.close(timeout=5)  # async equivalent: await client.aclose(5)
health = client.diagnostics()
```

Create the spool's parent yourself; the client creates a mode-0700 spool, or requires
an existing mode-0700 directory owned by you. POSIX flock/directory fsync are required;
executed qualification is macOS Intel. A second owner fails explicitly. Reopen the
same spool only after the first worker releases ownership. Do not copy live spools.
After a close timeout, the daemon may finish its bounded request; check
`worker_alive`/`journal.ownership`. Retained records remain recoverable after exit.

Recovery runs no agent task and discovers no directories. With the receiver running
at the SAME fixed endpoint/source, use the same producer and private write-token file:

```sh
python -m nomi.recovery status \
  --spool /absolute/private/client-spool --endpoint http://127.0.0.1:4320 \
  --source local-sdk --producer my-service --token-file /absolute/private/write-token
python -m nomi.recovery resume \
  --spool /absolute/private/client-spool --endpoint http://127.0.0.1:4320 \
  --source local-sdk --producer my-service --token-file /absolute/private/write-token \
  --timeout 30
```

Status validates the bounded stopped spool and reclaims already-acknowledged
transport tombstones; it performs no HTTP requests or private-content dump. Resume
returns exit 0 only on complete delivery, exit 2 on retained work/degraded coverage.
Use original `--max-event-bytes`, `--journal-bytes`, `--journal-records` if changed.
Timeout is 0–300 seconds; OS calls remain cooperative. `--recovery-batch` is 1–128.
Live status is `diagnostics()`: pending, acknowledged, rejected, uncertain, partial,
poisoned, bytes/count, recovered initial backlog and current boot remain separate.

A startup refusal for an unpublished `.tmp` requires explicit `--recover-tail`.
Complete validated frames are synchronized and published; incomplete frames become
retained `.partial` evidence. Checksummed corruption fails closed. Never delete
unknown files to make startup pass; preserve a stopped copy for operator review.
`.rejected` means permanent HTTP rejection; `.uncertain` means OTLP partial-success
or warning uncertainty. Neither is automatically retried or reclaimed. There is no
CLI for silently discarding or resubmitting these records. Correct configuration,
retain the evidence, and use a new spool for new activity if necessary.

Credential rotation at the SAME receiver/source requires `--rotate-token` (API:
`rotate_token=True`). Endpoint/source/producer changes always require a new spool.
Changing a receiver's source behind unchanged credentials/URL cannot be detected by
this binding. An interrupted manifest initialization/rotation requires operator
review of the retained manifest files; `--recover-tail` never guesses identity.

Changing `capture_content` affects only new records. Recovery replays immutable
previously filtered bytes, including old opt-in content, and keeps old boot IDs.
A new application client has a new boot. `explain` returns an invocation ID, not a
persistence receipt. Low-level `lifecycle`/`completed` methods expect already
policy-filtered metadata; applications should use `operation`/`explain`.

Durable `flush`/`close` true means no pending/rejected/uncertain/partial work and no
admission/callback/journal failures observed by this client. Async flush retains
its queue-drained meaning. Always read diagnostics. Storage pressure refuses new
events without evicting pending evidence; prior records remain. Write/sync failure
poisons the writer until recovery. Best-effort loss summaries persist when a later
start/explanation/cancellation can be admitted; no perfect crash-durable loss count.

The receiver acknowledging a record, and the client reclaiming it from the spool, are
independent of the database importing it. Your app uses the write credential; reading
runs back uses the separate read credential.

## Configuration from a nomi home

The release archive contains the wheel, and the release page has it on its own
(`https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl`). Install it into your application's Python
3.10+ environment (tested on 3.13.1):

```sh
python3.13 -m venv /absolute/application-venv
/absolute/application-venv/bin/python -m pip install /absolute/nomi_sdk-<version>-py3-none-any.whl
```

No framework is required for core/manual instrumentation; the optional framework
extra and its tested-range compatibility preflight apply as described above. Inspect
the resolver dry run before modifying an application's dependency environment.

Explicit managed home configuration avoids secrets in source, URLs or arguments:

```python
client = Client.from_home(
    "/absolute/private/nomi-home",
    "application",
    delivery="durable",
    spool_directory="/absolute/private/application-spool",
)
```

This reads enabled config v2 plus the private write-token file and validates the
home's loopback endpoint/source. Omit delivery/spool for async mode. No session discovery
or viewer dependency. Setting up and running the home is in
[operating nomi](../../docs/operating.md).
Stopped `rotate-token -kind write` changes only the receiver credential. Reopen the
same durable client with `rotate_token=True` only after explicitly asserting the
same destination/source; otherwise binding validation refuses. Existing pending
payloads are plaintext policy-filtered bytes, not encrypted with either secret.
The separate recovery module's `--token-file` and `--rotate-token` work with installed
wheels. Old .rejected/.uncertain records still require operator review; rotation
does not silently replay permanently rejected work or change evidence.

The synthetic `examples/interop.py` exercises the explicit profile;
it uses low-level lifecycle/completed APIs with already-filtered metadata. Ordinary
applications should keep using operation/explain or the supported native integration
so content policy runs before transport. Never label synthetic reasoning as live
provider evidence.

### Explicit ledger metadata

```python
from nomi import declared_session, declared_trigger, declared_link

# Existing nomi client; no automatic session discovery or SDK group_id mapping.
with client.operation(
    "process ticket",
    workflow_name="triage",
    session=declared_session(
        "support-app", "ticket-42", turn_id="turn-a", turn_order=3
    ),
    trigger=declared_trigger("webhook", "ticket.created", excerpt="Synthetic ticket"),
):
    with client.operation(
        "retry lookup",
        action_relationships=[
            declared_link(
                "0123456789abcdef", type="retry_of", label="application retry"
            )
        ],
    ):
        pass
```

Only explicit application declarations establish session/turn membership or retry
relationships. Targets resolve within the same source and trace; unresolved targets
remain visible. Trigger excerpts are removed unless capture_content is enabled.
Names, labels and session IDs are metadata and may still be sensitive. Missing turn
order stays missing; multiple runs can share a turn. Sessions are listed by the
[HTTP API](../../docs/http-api.md)'s `sessions` routes.

## Codex CLI stdout events

`nomi.integrations.codex.CodexEventObserver` accepts already-decoded events from your existing consumer; it never launches Codex. See [Codex](../../docs/codex.md). No OpenAI Agents extra is needed.

## Bounded manual observations

`max_queue_bytes` additionally caps retained asynchronous payload bytes, including
an in-flight batch. Its default is `queue_size * max_event_bytes`, at most 16 MiB. Diagnostics
include `queued_bytes` and `max_queue_bytes`. Queue objects, encoded batch copies,
interpreter/library memory and network buffers are additional, bounded separately
by record/event/batch limits; this is not a process RSS guarantee.

`Client.observe(name, metadata)` is a reusable metadata-only context manager
built on the existing lifecycle/completed primitives. It yields a dictionary for
terminal metadata, preserves ContextVar parentage, records monotonic duration, and
uses `manual/1` even for explicitly declared response/function types. Cancellation
is explicit for asyncio/keyboard cancellation or caller-declared `status=cancelled`
on an escaping exception. Ordinary exceptions propagate unchanged. Oversize or
invalid metadata and delivery errors lose telemetry rather than retry application
work. This low-level API requires the application to allowlist metadata **before**
calling it; it is not a secret detector. Do not pass prompts, results, exception
text, headers or arbitrary objects. Do not report cumulative usage as incremental.
The existing `operation()` API remains unchanged.

## Run context and logical actions

`run_context` (the task a run works on: its title and related facts) and
`logical_action` (an `action_id` and `attempt_id`, so the attempts of one action line
up) are optional declarations. Python exports `declared_context` and `declared_action` and accepts
`run_context=` / `logical_action=` on `Client.operation`. The generic example is
`sdk/python/examples/generic_context.py`. Existing producers require no changes;
new task/outcome/action facts require explicit producer declarations. After a safe
stopped backup, `db-rebuild` republishes summaries from retained evidence without
backfilling absent application facts. No schema change or credential rotation.

### Scoped application context

Use `declared_external_id("my-service", "assignment", "task-42")` in an operation's
`external_ids` and `declared_run_link("recovery_of", identity)` in its
`run_relationships`. Source scope comes from the receiver. `declared_action` accepts
an authoritative `effect` or `result="reused", reuse_of=identity`; reused results
cannot report new effects. See `examples/generic_context.py` for coding retries,
retained reuse and a support escalation with partial recovery history.

`explain("developer_decision", approved_summary, capture_sensitive=True)` opts into
that bounded application explanation independently of full content capture. Approve
and redact content first. This does not expose hidden reasoning or enable prompts.

## Onboarding a custom agent

Works with any agent loop and any model provider. Three shapes, same calls:

```python
from nomi import Observer

observer = Observer.from_env("support-bot", prefix="SUPPORT_INSPECTOR", expected=(RateLimitWait,))

# A support agent: one ticket, several steps, Anthropic, a tool with a side effect.
with observer.observe("handle_ticket", workflow="support", group=ticket.id, step="resolve"):
    reply = observer.anthropic(client.messages.create, dict(model=MODEL, system=SYSTEM, messages=msgs, max_tokens=800))
    with observer.tool("issue_refund", {"order": order_id, "amount": 20},
                       action_id=f"refund:{order_id}", attempt=str(try_number)) as call:
        refund = payments.refund(order_id, 20)
        call.result(refund)
        call.effect("committed", f"payments:{refund.id}")
    observer.decision("refund_issued", f"order {order_id}")

# A code-review agent: one pull request, any OpenAI-compatible endpoint.
with observer.observe("review_pr", workflow="code-review", group=pr.number, step="review"):
    observer.chat_completions(client.chat.completions.create, dict(model=MODEL, messages=msgs), provider="openrouter")
    if not tests_pass:
        observer.decision("tests_failed_after_patch", test_output, kind="issue")

# Anything else (local models, streaming, async): record the call yourself.
with observer.model_call("llama-3-8b", provider="ollama", input=prompt) as call:
    text, usage = await stream_and_collect(prompt)
    call.finish(text, usage=usage)
```

`Observer.from_env(producer, project=None, agent=None, prefix="NOMI", profile="dev", expected=())`
is the one-call setup. `{prefix}_ENABLED=1` turns it on; `{prefix}_ENDPOINT` is the
receiver (see [the receiver endpoint](#the-receiver-endpoint)); the write token comes from `{prefix}_TOKEN_FILE` or the systemd credential
`nomi-write-token` in `$CREDENTIALS_DIRECTORY`; `{prefix}_PROFILE` overrides the
profile; `{prefix}_SPOOL_DIR` (absolute, private 0700) plus `{prefix}_SOURCE` switch
to durable delivery, which survives nomi outages. `dev` records prompts and
replies (32 KiB events, 16 MiB queue); `metadata` records none (8 KiB events, 4 MiB queue). Explicit client options
override the profile; `max_event_bytes` is clamped to the supported range with a note.
It always returns a usable observer: when disabled or misconfigured every call is a
no-op and `setup`/`notes` say why.

### The receiver endpoint

`Client(endpoint, ...)` and `{prefix}_ENDPOINT` accept `https://HOST[:PORT]` for any
host name or IP address (port 443 by default), and plain `http://127.x.x.x:PORT` or
`http://[::1]:PORT` on this machine, as before. Plain `http://` to any other host,
`localhost` and container or LAN names included, is refused unless you allow it by
name with `allow_insecure_http=True` (or `{prefix}_ALLOW_INSECURE_HTTP=1`): the write
token then crosses the network unencrypted, and the client says so in one stderr line
when it is made. No user name, query or fragment; the path is empty or `/`.

Over https the receiver's certificate and host name are always checked
(`ssl.create_default_context()`: the system's CA store, or `SSL_CERT_FILE` /
`SSL_CERT_DIR`); there is no option to switch that off. Proxy settings
(`HTTPS_PROXY`) are not used. A refused certificate is counted like an unreachable
nomi (`last_delivery_failure_category` `tls_error`). If a framework's OTLP exporter
sends to the same nomi (Pydantic AI, Google ADK), give it the CA with
`OTEL_EXPORTER_OTLP_CERTIFICATE`: that exporter does not read `SSL_CERT_FILE`. A
durable spool is bound to its endpoint; for loopback http the binding is unchanged,
for https it includes the scheme, so an existing spool is not reused for an https
endpoint. The recovery module takes `--allow-insecure-http` for the same setting, and
`--remote` for `remote=True`.
[The wire format](../../docs/wire-format.md#the-endpoint-the-sdks-send-to) has the
whole rule.

Every event also says whose run it is: `project` names the codebase, `agent`
the agent in it (`{prefix}_PROJECT` / `{prefix}_AGENT` override them), and the
repository is recorded as its root commit (`git rev-list --max-parents=0 HEAD`; or
`{prefix}_ROOT_COMMIT`, or `root_commit` in the release file; unknown in a shallow clone
or without git). Without a project the runs' project is unknown; without an agent the
producer name is used and recorded as such. `unknown` and `conflicting` are reserved.
One home can then hold many agents, and nomi's tools never mix them. The Claude
Agent SDK adapter passes the identity to the Claude Code program as
resource attributes; for spans another exporter sends, set `nomi.project`,
`nomi.agent` and `nomi.root_commits` yourself (see the attach skill's routes).

Every trace records which code ran and where. The root scope carries the code version
(the git commit and whether there were uncommitted changes, found from the working
directory; or `{prefix}_CODE_VERSION`; or `{prefix}_CODE_VERSION_FILE`, a release file
with a `commit`), and every scope records the file, function and line that opened it,
relative to the code root (`{prefix}_CODE_ROOT` to override). Code outside the root,
such as installed libraries, is named by module, never by absolute path. Deployments
without a `.git` folder should set one of the two version settings.

What only the application declares:

- `observe(name, metadata, workflow=, group=, step=)`: `workflow` names the kind of
  work; `group` joins scopes from separate runs of one item (a ticket, a pull request,
  a conversation) into a session; `step` names the stage and titles the run. All three
  bypass the metadata filter.
- Model calls: `responses()` (OpenAI Responses), `anthropic()` (Anthropic Messages),
  `chat_completions()` (any OpenAI-compatible endpoint), or `model_call()` for any
  other client, streaming or async code; call `finish(output, usage=...)` on its
  handle. The three provider helpers also take `with_raw_response.create`: the
  raw response is returned unchanged, so the application still reads its headers, and
  its parsed body is recorded. The client's own retries are read, never counted by
  wrapping: a failed call, or a `with_raw_response` one, records `provider_attempts`
  from the client's `x-stainless-retry-count` header on its last request; a parsed
  reply keeps no request, so its call says the retries are not reported.
  `responses()` and `chat_completions()` record the provider as `openai` only when the
  client sends to api.openai.com; for any other base URL the provider is unknown and
  `provider_endpoint` (host:port) says where the request went. A `provider=` passed to
  `chat_completions()` is kept.
  Usage accepts OpenAI, Anthropic or plain counter names. The output-token
  cap the application requested is recorded as `requested_max_output_tokens`:
  from `max_output_tokens` (Responses), `max_tokens` (Anthropic),
  `max_completion_tokens` or `max_tokens` (Chat Completions), or
  `model_call(max_output_tokens=)`. With no cap passed, none is recorded: the limit is
  unknown, not zero.
- `tool(name, arguments, action_id=, attempt=)`: one tool call. The same `action_id`
  with a new `attempt` is a retry, not a new action. On the handle, `result(value)`,
  `effect(state, reference)` (`committed`, `completed`, `not_applied`, `unknown`) and
  `reused(namespace, kind, value)` record what the call did. An exception ends the
  attempt as `execution_failed`, or `effect_unknown` if the effect was unknown.
- `idle(reason, until=None)`: declare that the agent is waiting on purpose
  (`"rate_limited"`, `"daily_quota"`, `"no_work"`; at most 64 characters), with an
  optional `datetime` when it expects to resume. Each call sends one event outside any
  run; call it when the wait begins, and again while waiting to keep nomi's "last
  heard from" current (each call is one event, so not in a tight loop). nomi's
  `list_producers` shows the latest declaration beside when it last heard from the
  agent; without one the state is unknown. Never blocks or raises.

Every event also carries the SDK's own version (`nomi.__version__`), which
`list_producers` shows for each process.
- `decision(outcome, reason=None, kind="result")`: a short outcome label on the
  current scope (at most 64 characters, 16 per scope) plus a `developer_decision`
  explanation with the redacted reason when content capture is on. `kind="issue"` marks
  a problem the agent's own process caught (a validator rejecting output, tests failing
  after a patch); `"result"` is a domain outcome. Neither ever marks a run failed;
  issues are counted per run.
- `expected=(SomeException,)`: those exceptions end scopes as `deferred` (status OK,
  with the exception type) instead of failed, and are re-raised unchanged.

With the `dev` profile, `from_env` logs one line at startup saying prompts and replies
are recorded. In async delivery, while nomi is unreachable (connection refused,
timed out, or HTTP 429/502/503/504) the export worker holds the batch it is sending
and retries it, backing off from 0.5 to 5 seconds and honouring `Retry-After`; new
events keep queuing meanwhile. The queue's bounds (`queue_size`, default 4096
events, and `max_queue_bytes`, default `queue_size * max_event_bytes` up to 16 MiB) are unchanged,
so memory never grows past them; only the worker waits, never the application. Events
that do not fit, that nomi rejects, or that are still unsent when `close()`
gives up are counted as `lost_since_boot` in diagnostics and reported to nomi
with the next delivered event, so runs can show "N events lost". With nomi down,
`flush()` and `close()` wait up to their timeout and return False. Durable delivery
keeps events on disk instead, across longer outages and restarts.

A `metadata_filter` still governs application metadata; keys it drops are listed on
the scope as `filtered_metadata_keys` and counted in `diagnostics()["filtered_metadata"]`.

## Optional observers for custom integrations

`Observer.optional(factory, enabled=...)` creates an explicitly owned fail-open
observer, or a disabled instance. Initialize after spawning and inject it through
existing owners; there is no default client. Optional `build_modules` names add already-loaded
application modules to initialization-time path/hash diagnostics. Guard the optional package import at
application startup, and use `nullcontext` at boundaries when it is absent.

Use `observer.observe(name, lambda: metadata)` to guard construction **before**
entering the body. `declarations(data)` adds approved generic declarations after a
configured `metadata_filter`; `on_error(data, exception)` and `on_finish(data)` may
update facts. These callbacks must never execute application work. The body runs
once; application exceptions cannot be suppressed by observer teardown.
`update(lambda: facts, scope=...)` filters and updates an explicit/current scope;
`declare(callback, scope=...)` guards in-place application declarations. An explicit
None scope is a no-op. `find(scope_key)` resolves only this instance's task-local
ancestors. `elapsed_ns` reports monotonic elapsed time of the current scope.

`responses(call, arguments, ...)` wraps one physical synchronous non-streaming
Responses call, preserves kwargs/result identity, and maps reported model/usage
with cached/reasoning subsets. It adds no retry and reads no output artifacts.
Streaming and async operation are not qualified; results are never iterated.
When the client has `capture_content=True`, the request's `instructions` and `input`
and the reply text are attached to that span, redacted and bounded to fit the event
(each reports `captured`, `truncated` with original length, or `omitted`). This
content bypasses the application `metadata_filter`, which still governs its own facts.

Every failed `observe` scope records the exception type. With content capture on it
also records the message (at most 512 characters, redacted); otherwise the message is
marked omitted. The ledger's first failed operation is the earliest failure with no
failed descendant, so it points at the operation that failed, not its enclosing root.
`allowlisted_metadata` supports explicit bounded scalar/usage policies, not secret
redaction. Existing capture/delivery settings remain the factory's responsibility.

`CodexObservation.optional(configuration_callback)` safely constructs the existing
CodexEventObserver. `observe_event` and `finish` guard telemetry failures; finish
never joins. Durable mode requires an explicit absolute spool root and creates an
isolated invocation directory. Pending spool recovery stays explicit and destination
bound. Existing queue limits, cumulative usage, and loss behavior are unchanged.

Run `python examples/owned_runtime.py` for an unrelated deterministic
custom runtime without credentials. Its fake provider does not stand in for a live
OpenAI or paid call.

## Licence

Apache License 2.0 ([LICENSE](LICENSE)). Copyright 2026 Joshua Bodunrin. The nomi binary
is under a different licence; see [LICENSING.md](../../LICENSING.md).
