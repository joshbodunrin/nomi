# Integration selection

Recheck installed code and current capability documents; this is an initial routing
map, not a promise that every language/framework combination is supported.

The TypeScript SDK (`runnomi-sdk` 1.0.1, in `sdk/typescript`) is not on npm: it is installed
from the release's packed file (SKILL.md, "TypeScript and JavaScript applications").
Its adapters are imported as `runnomi-sdk/integrations/<name>`. Everything said about a
TypeScript route below was tested on 2026-11-23 on one machine (Intel macOS, Node
22.13.0) against local fixture endpoints: no real provider API, no other Node release, no other
operating system. Say so when you report.

| Observed application | Initial route | Qualification |
| --- | --- | --- |
| Python custom runtime / direct provider API | Core Python SDK manual observations at shared boundaries | No automatic understanding of every provider response; explicitly map supported fields |
| Python OpenAI Agents SDK Runner | `integrations.openai_agents.instrument(observer)` plus optional `run_hooks(observer, inner=...)` | Run `openai_agents_support()`; supported range openai-agents >=0.20,<0.26 with openai >=2.45,<4 |
| Python LangChain / LangGraph (`create_agent`, `StateGraph`, LCEL chains, chat models, tools) | `integrations.langchain.instrument(observer)`, once | Run `langchain_support()`; supported range langchain-core >=1.1.2,<1.9, plus langgraph >=1.0.2,<1.3 and langchain >=1.1.0,<1.6 when installed |
| Framework that writes OpenTelemetry GenAI spans (Pydantic AI, Google ADK, Vercel AI SDK) | The framework's own OTLP export to the home's receiver. Pydantic AI and ADK: the core SDK plus one call, `integrations.pydantic_ai.instrument(observer)` or `integrations.google_adk.instrument(observer)`, which sets the export up (nothing set at launch). Spans only, with no nomi code, when the user wants that (for Vercel with the TypeScript SDK, see its own row) | Each tested with a test app: pydantic-ai-slim 2.69.0, google-adk 2.15.0 (Gemini), ai 7.0.179 (Anthropic provider). GenAI conventions are still marked Development upstream |
| Codex subprocess consuming JSON events | Existing Codex JSON observer | Check version mapping and ephemeral execution guidance in `docs/codex.md` |
| Persisted local Codex sessions | Project attachment | Check `docs/codex.md`; not a solution for ephemeral/deleted histories |
| Python Claude Agent SDK (`query`, `ClaudeSDKClient`, in-process SDK MCP tools) | `integrations.claude_agent_sdk.instrument(observer, options)`: it records tool calls and switches on Claude Code's own OTLP export to this nomi (nothing set at launch): the program's log events for model calls and the prompt, its spans for detail | Run `claude_agent_sdk_support()`; supported range claude-agent-sdk >=0.2.140,<0.2.188 with mcp >=2.0,<2.4. Claude Code's tracing is labelled beta. The TypeScript Agent SDK has its own row below |
| TypeScript or JavaScript custom loop / direct provider client (`@anthropic-ai/sdk`, `openai`, any other) | Core TypeScript SDK (`runnomi-sdk`) manual observations at shared boundaries; see [custom TypeScript runtimes](custom-typescript.md) | No version gate. The package declares Node 22 or later; its tests ran on Node 22.13.0 only. Provider helpers tested with `@anthropic-ai/sdk` 1.12.0 and `openai` 6.49.0 and 7.62.0 |
| TypeScript Vercel AI SDK (`ai` 7: `generateText`, `streamText`) | `integrations/vercel`: `instrument(observer)` and its `exporter(...)` on the app's OpenTelemetry `NodeSDK`, beside the AI SDK's own spans (what this skill attaches; nothing set at launch). Spans only, with no nomi code, when the user wants that | Run `vercelSupport()`; supported range ai >=7.0.0,<7.0.182 with @ai-sdk/otel >=1.0.0,<1.0.182. Node 22 or later (`ai` 7's own minimum) |
| TypeScript OpenAI Agents SDK (`@openai/agents` Runner, or top-level `run`) | `integrations/openai-agents`: `instrument(observer, agents)` plus optional `runHooks(observer, runner)` | Run `openaiAgentsSupport()`; supported range @openai/agents >=0.20,<0.23 with openai >=7.2,<8. Node 22 or later (`openai` 7's own minimum) |
| TypeScript LangChain.js / LangGraph.js (`createAgent`, `StateGraph`, chains, chat models, tools) | `integrations/langchain`: `instrument(observer, context)`, once, before anything that starts runs | Run `langchainSupport()`; supported range @langchain/core >=1.1.49,<1.6, plus @langchain/langgraph >=1.2.9,<1.8 and langchain >=1.3.5,<1.7 when installed |
| TypeScript Claude Agent SDK (`query`, in-process SDK MCP tools) | `integrations/claude-agent-sdk`: `instrument(observer, options)` records tool calls and switches on Claude Code's own OTLP export to this nomi (nothing set at launch) for model calls and the prompt; `observeTool(observer, definition)` per in-process tool | Run `claudeAgentSdkSupport()`; supported range @anthropic-ai/claude-agent-sdk >=0.3.327,<0.3.332. Claude Code's tracing is labelled beta |
| TypeScript Mastra (`Agent.generate`, `Agent.stream`) | Mastra's own `OtelExporter` set up by `integrations/mastra`: `exporterConfig(observer)` (it puts nomi's own span exporter in `OtelExporter`), with `runOptions()` around each run's options and `within(context, fn)` inside tools | Run `mastraSupport()`; supported range @mastra/core >=1.85,<1.86 with @mastra/otel-exporter >=1.6,<1.7: one minor release of each. Node 22.13 or later (Mastra's own minimum) |
| Other TypeScript framework | The TypeScript manual route at the boundaries the application owns, if it owns any; a framework that writes OpenTelemetry GenAI spans can export them (spans only) | No adapter: report the gap. Do not present a hand-written producer as a supported SDK or framework adapter |
| Java, .NET, other language | Inspect for an actual client and qualified integration | Unsupported until implemented/qualified; a common wire protocol alone is insufficient |

## Identity on every route

Every run names its project (one codebase, told apart by the repository's root commit)
and its agent, so one home can hold many agents. Runs that name none are the unknown
group, never part of a named one.

| Route | Where the identity comes from | What the developer sets |
| --- | --- | --- |
| Manual SDK, OpenAI Agents, LangChain / LangGraph | `Observer.from_env(..., project=, agent=)`; every event the client sends carries it, with the root commit from git | the two arguments, once, in committed code |
| Claude Agent SDK | as above for tool calls and scopes; `instrument(observer, options)` also adds it to the Claude Code program's `OTEL_RESOURCE_ATTRIBUTES` | nothing more |
| TypeScript: manual SDK, OpenAI Agents, LangChain.js | `Observer.fromEnv(producer, { project, agent })`; every event the client sends carries it, with the root commit from git | the two options, once, in committed code |
| TypeScript: Claude Agent SDK | as above for tool calls and scopes; `instrument(observer, options)` also adds it to `OTEL_RESOURCE_ATTRIBUTES` in the `env` it gives the Claude Code program | nothing more |
| TypeScript: Vercel AI SDK with the SDK | the SDK scope's events; the AI SDK's spans inside the scope join that run | the two options; for AI SDK calls outside any scope, `resource: resourceFromAttributes(tracing.resourceAttributes())` on the `NodeSDK` |
| TypeScript: Mastra | the SDK scope's events; a Mastra run whose options went through `runOptions()` inside the scope joins that run. `exporterConfig(observer)` also puts the identity in the exporter's resource attributes, for Mastra runs outside any scope | the two options |
| GenAI spans plus the Python SDK (Pydantic AI, ADK) | the SDK scope's events; the framework's spans inside the scope join that run. The route's `instrument(observer)` also puts the identity on the tracer provider it creates, for framework spans outside any scope | the two arguments; nothing more, unless the app has its own tracer provider: then spans outside any scope need the resource attributes below |
| GenAI spans only, any other exporter | resource attributes `nomi.project`, `nomi.agent` and `nomi.root_commits` (`;` between several roots) | `OTEL_RESOURCE_ATTRIBUTES=nomi.project=<project>,nomi.agent=<agent>,nomi.root_commits=<git rev-list --max-parents=0 HEAD>` at launch, beside `vcs.ref.head.revision`; given to the user with the other launch lines |

nomi also reads the same fields under the names `agent_inspector.project`,
`agent_inspector.agent` and `agent_inspector.root_commits`, which the Claude Agent SDK
adapters (Python and TypeScript) write; where a field is given under both names it uses the `nomi.*` one.

`service.name` is never read as the identity: Claude Code sets it to `claude-code` and
OpenTelemetry defaults it to `unknown_service`. A run whose observations name two
different projects, repositories or agents is in the conflicting group. Runs that report no
identity stay in the unknown group.

## Python OpenAI Agents SDK

First call `openai_agents_support()` in the application's environment. Outside the
range, `instrument` registers nothing, returns None and logs one
`nomi: OpenAI Agents adapter off` warning; the agent runs as usual, and
scopes and declarations are still recorded. `instrument(observer, strict=True)` raises
instead. Either way, report it as a gap, review a dry-run
install and the lockfile, and never downgrade the application's packages to fit.

Attach, without replacing the framework's own tracing:

1. `instrument(observer)` once, where the `Observer` is created. Additive: the default
   OpenAI exporter and any processors the app registered keep running.
2. Wrap each unit of work in `observer.observe(..., workflow=, group=, step=)` as for
   any app. A `Runner.run` inside that scope joins its run; outside one, each
   `Runner.run` is its own run with no group.
3. Pass `hooks=run_hooks(observer, inner=<the app's existing hooks or None>)` to each
   `Runner.run`, in the one place the app calls it. Optional, but without it tool-call
   IDs are matched (not exact) and tool code locations are unavailable.

Automatic (observed, recorded by the adapter):
- Model calls: returned model (Responses) or requested model (Chat Completions),
  tokens, `status` (Responses), the output cap (provider echo for Responses, the
  request for Chat Completions), prompts and replies under the dev profile.
- Tool calls: name, arguments, result, duration, error status; the call ID (basis
  `run_hook`, `matched_model_response`, `ambiguous_model_response` or `unknown`);
  file, function and line of the tool function with `run_hooks`.
- Parent and child structure: task, agent, turn, model, tool and handoff spans.
- Runner-managed model retries (`ModelSettings.retry`): the failed model call is a
  separate errored span in the same turn.

Declared by the developer, as for any app: decisions (results and issues), effects
and logical actions (`observer.tool(..., action_id=..., attempt=...)` around a side
effect's own attempts), expected exceptions, idle. No hook provides them. An
`observer.tool(...)` made inside a function tool nests under that tool's span.

Unavailable, so say so rather than fill in:
- Stop reason for Chat Completions; a Responses reply cut off at its cap raises
  `ModelBehaviorError` in 0.24 (other releases not checked) and its usage is not recorded.
- The requested cap on the Responses path (only the provider's echo).
- A tool's exception message under the default failure handler (the framework
  redacts it); it is recorded when the tool has its own `failure_error_function`.
- Retries inside the `openai` client (one longer model span) and anything below a
  tool's boundary, such as HTTP retries in the app's own client.
- Span success: framework spans are errored or unspecified; a cancelled tool's span
  also ends without an error, so unspecified is never read as success.

Use `sdk/python/tests/test_openai_agents.py` (real Runner and real OpenAI models
against a local fixture endpoint) as the reference for what is recorded. Manually
constructing framework-shaped JSON tests a mapper, not hooks.

## Python LangChain and LangGraph

First call `langchain_support()` in the application's environment. Outside the
range, `instrument` attaches nothing, returns None and logs one
`adapter off` warning; `strict=True` raises instead. Report it as a gap, review a
dry-run install and the lockfile, and never downgrade the application's packages to
fit. The provider
packages (`langchain-anthropic`, `langchain-openai`, ...) are not gated; a field one
doesn't give is recorded as unknown.

Attach, without replacing the app's callbacks or LangSmith:

1. `instrument(observer)` once, where the `Observer` is created. It reaches every
   LangChain and LangGraph run in the process (sync, async, streamed, any thread)
   through langchain-core's configure hook. Nothing changes at `invoke`/`stream`
   calls, and the app's `config={"callbacks": [...]}` and LangSmith keep working. Do
   not also pass a handler in `config`.
2. Wrap each unit of work in `observer.observe(..., workflow=, group=, step=)` as for
   any app. A graph or chain invoked inside that scope joins its run; outside one,
   each top-level invoke is its own run with no group. For an interrupted graph, use
   the LangGraph `thread_id` (or the app's own conversation ID) as `group`, so the
   paused run and the resumed run are one session.

Automatic (observed, recorded by the adapter):
- Model calls: requested model and returned model, tokens, stop reason
  (`stop_reason` for Anthropic, `finish_reason` for OpenAI), the output cap from the
  request, the provider response ID, prompts and replies under the dev profile.
- Tool calls: name, arguments, result, duration, errors (a tool's handled error, via
  `handle_tool_error`, is errored with its message as the result); the provider's
  tool-call ID (basis `callback`, exact); file, function and line of the tool function.
- Parent and child structure: graph, node, chain, model and tool runs. Each LangGraph
  node is a step (`step`, `graph_step`, `graph_task`).
- Retries LangChain runs (`.with_retry()`): each attempt is its own model call. A node
  `RetryPolicy` retry: an errored node run, then another with the same `graph_task`.
- Interrupts: the paused node ends `deferred` (`GraphInterrupt`), not failed.

Declared by the developer, as for any app: decisions (results and issues), effects
and logical actions (`observer.tool(..., action_id=..., attempt=...)` around a side
effect's own attempts), expected exceptions, idle. No callback provides them. An
`observer.tool(...)` made inside a LangChain tool nests under that tool's run. No
`observer.anthropic`/`chat_completions`/`model_call` or `observer.tool` around what
the adapter already records (that duplicates model or tool steps).

Unavailable, so say so rather than fill in:
- The provider response ID in streamed replies (both providers), and usage in
  streamed OpenAI replies unless the app sets `stream_usage=True`.
- Retries inside the provider client (`max_retries` on `ChatAnthropic`/`ChatOpenAI`:
  one longer model call), and a retry event or attempt number for `.with_retry()` or a
  node `RetryPolicy`.
- Anything below a tool's boundary, such as HTTP retries in the app's own client.
- Graph state passed between nodes (model and tool content are recorded).
- The code location of a tool that does not run through `BaseTool.run`/`arun`
  (`code_location_unavailable` says so).

Use `sdk/python/tests/test_langchain.py` (real LangChain, LangGraph and provider
wrappers against a local fixture endpoint) as the reference for what is recorded.

## Python Claude Agent SDK

The SDK starts the Claude Code program as a separate process. Model calls happen there
and are recorded from that program's own OpenTelemetry export, which the collector
reads (mapping `claude-code/1`): each model call and the turn's prompt come from
Claude Code's log events (`api_request`, `user_prompt`, `assistant_response`), and its
spans add detail when they arrive, joined to the call by request ID. Claude Code's
tracing is beta and can lose the start of a turn: on a warm config folder (one an
earlier run left) it begins the turn before its tracing is on, so the turn's
interaction span and first model call are never created and later spans arrive with
no parent. Its log events are not affected, so the call is still recorded, with less
detail (below). The adapter records tool calls in the app's process. Model calls, the
prompt and tool calls land in one run, joined by IDs only. First call `claude_agent_sdk_support()` in the application's environment. Outside
the range, `instrument` returns the options unchanged (so model calls
from Claude Code's own export still arrive, tool calls from the adapter do not) and logs
one `adapter off` warning; `strict=True` raises instead. Report it
as a gap, review a dry-run install and the lockfile, and never downgrade the
application's packages to fit. It also names the Claude Code version the SDK includes; a `cli_path` pointing at
another Claude Code build is not covered.

Attach, without replacing the app's hooks:

1. `Observer.from_env(..., project=, agent=)` once at the startup owner, as for any app.
2. `options = instrument(observer, ClaudeAgentOptions(...))` where the app builds its
   options (once per options object; building them per turn is fine). It returns a copy
   with nomi's `PreToolUse`, `PostToolUse` and `PostToolUseFailure` hooks after the
   app's own, wraps the in-process SDK MCP servers' tool calls, and
   adds the project, agent and root commit to the program's `OTEL_RESOURCE_ATTRIBUTES`,
   keeping any the app set. Pass the returned
   options to `query()` / `ClaudeSDKClient`.
3. `observer.observe(..., workflow=, group=, step=)` around each unit of work, wrapping
   the `query()` call. The scope's trace is passed into the program when it starts
   (`TRACEPARENT`), so its spans join the scope's run. With `ClaudeSDKClient` the
   program starts at `connect()` and reads the trace only then; a client connected
   outside a scope gives each turn's spans their own run, apart from the turn's scope
   (checked with 0.2.184). Connect inside the scope of the unit of work, or say that
   model calls and the scope's declarations land in separate runs.
4. Set nothing for Claude Code's telemetry: `instrument` switches it on (nomi-sdk
   1.0.1 or later). In the `env` it gives the program it sets
   `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`,
   `OTEL_TRACES_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
   `OTEL_EXPORTER_OTLP_ENDPOINT` (the observer's `{prefix}_ENDPOINT`) and
   `OTEL_EXPORTER_OTLP_HEADERS` with the write token the observer read from
   `{prefix}_TOKEN_FILE` at startup (with a literal space after `Bearer`: Claude Code
   does not decode `%20`; checked with claude-agent-sdk 0.2.184, Claude Code 2.1.327).
   So the three settings every route has (`{prefix}_ENABLED`, `{prefix}_ENDPOINT`,
   `{prefix}_TOKEN_FILE`) are all this route needs: write none of the six into `.env`,
   a launch script or the code, hand the user no launch line, and never read the
   token. After the attach, starting the agent the usual way records its model calls.
   The token is in the program's environment only; printing the options does not
   show it.
   A value the app already set, in `env` or the process environment, is kept. When
   the app's own settings would not export to this nomi (telemetry switched off, an
   OTLP endpoint that is another collector, another protocol or traces exporter, or
   its own `OTEL_EXPORTER_OTLP_HEADERS` with no endpoint), `instrument` switches
   nothing on and the token goes nowhere: model calls are then unknown. Say so and
   leave the app's settings; changing them is the user's call. An app that set the
   six for this nomi itself (an attach made before 1.0.1) keeps working as it is.
   Leave the metrics exporter off (the receiver accepts traces and logs), and leave
   the `console` exporter off (stdout is the SDK's message channel). Don't set
   `OTEL_LOGS_EXPORTER` or the prompt and reply settings: when the endpoint is this nomi
   `instrument` sets `OTEL_LOGS_EXPORTER=otlp` (model calls are read from the log
   events), and with the dev profile also `OTEL_LOG_USER_PROMPTS=1` and
   `OTEL_LOG_ASSISTANT_RESPONSES=1`. A value the app set is kept; with the app's logs
   going elsewhere, nothing is set.
   Claude Code ignores exporter settings in a repository's `.claude/settings.json`,
   so that file is not a place for them.
5. Decisions, effects and logical actions as for any app. An `observer.tool(...)` made
   inside an SDK MCP tool nests under that tool's step. No
   `observer.anthropic`/`model_call` or `observer.tool` around model or agent tool calls
   (duplicate steps).
6. The app's own OpenTelemetry tracer provider, if any, makes the `mcp` package add a
   second `execute_tool` span per call with no tool-use ID; don't add one for nomi.

Automatic (observed):
- Model calls, one per Claude Code `api_request` event (`api_error` for one that
  failed, `api_refusal` for a refusal): the model Claude Code reports ("Model used" in
  its docs), input and output tokens, cache reads and writes beside them, duration, the
  provider request ID, errors with HTTP status and attempts, and Claude Code's own cost
  estimate (`claude_code_cost_usd`, kept apart from nomi's estimate). When the call's
  `claude_code.llm_request` span arrives it is the same step, joined by request ID, and
  adds the requested model, stop reason and the program's own retry attempts
  (`provider_attempts`). Each call counted once.
- A call known only from its event (`step_basis: claude_code_log_event_only`; its span
  was never created) records as unknown: the stop reason, the model asked for (the
  event's one model field is the model used), and the output cap unless the app set
  one. Its start is the event's time minus its duration, labelled derived.
- Prompts and replies (dev profile): the turn's prompt from Claude Code's
  `user_prompt` event, on the interaction step, or on a turn step built from the event
  when that span was never created (the turn's calls join it by prompt ID), and the
  reply text of each model call that answered in text, from Claude Code's
  `claude_code.assistant_response` log event matched to the call by its request ID
  (`output_source: claude_code.assistant_response`). Text Claude Code cut at
  its limit (`CLAUDE_CODE_OTEL_CONTENT_MAX_LENGTH`, about 60 KB) is marked truncated
  (`field_limits`, `basis: claude_code_content_limit`) with the original length. A
  reply that matches no call is left off (`claude_code_reply_unmatched`, shown on the
  run page and in `explain_run`), never guessed onto one.
  The output cap when the app sets `CLAUDE_CODE_MAX_OUTPUT_TOKENS` (source
  `claude_code_env_setting`; the adapter passes it to the spans).
- Tool calls (adapter): name, arguments, result, duration, error text, the tool-use ID
  (basis `hook`, exact), `subagent_id`/`subagent_type` for a subagent's calls, and file,
  function and line for in-process SDK MCP tools. Claude Code's own tool span for the
  same call is folded into this step, by tool-use ID, also when it arrived in a trace
  of its own.
- Structure: the scope, the program's `claude_code.interaction` per `query()` (or the
  turn step built from the prompt event), model calls under it; the app's tool steps
  under the scope with the program's `tool.execution` and `tool.blocked_on_user` under
  them. A Claude Code span that arrived with no parent is placed under the step its
  event was logged under; with no ID linking it to the run it stays a run of its own
  (`claude_code_span_unattached`). Nothing is joined by time, order or session.
- Where the facts came from: profiles `claude-code/<version>` and
  `com.anthropic.claude_code.tracing/1.0.0` beside the adapter's `claude-agent-sdk/1`.

Declared by the developer, as for any app: decisions (results and issues), effects and
logical actions, expected exceptions, idle. No hook or span provides them.

Unavailable, so say so rather than fill in:
- Each model call's own input (only the turn prompt is exported), the system prompt,
  thinking, the returned model, and a per-call message ID (the request ID stands in).
  Claude Code's raw request bodies (`OTEL_LOG_RAW_API_BODIES`) and detailed beta
  tracing (OTLP JSON) are not read.
- A reply for a call that only asked for tools (there is none; its tool calls are the
  tool steps), and any reply when the provider or a gateway returns no `request-id`
  header (no call to match it to).
- A subagent's prompt as a prompt: it is the `Agent` tool's arguments.
- The output cap when the app leaves `CLAUDE_CODE_MAX_OUTPUT_TOKENS` unset (Claude
  Code's default) or runs without the adapter. A setting above the model's own limit
  is lowered by Claude Code (500000 sent as 128000), so the recorded cap can be above
  the real one.
- With telemetry switched off by the app, or its telemetry or logs sent to another
  collector: every model call and its tokens (unknown, not zero).
- With nomi up, Claude Code waits at most 500 ms for its own exporters at the end of
  each `query()` (`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`, which `instrument` sets when
  the app has not; Claude Code's default is 2 s). In the receiver's
  `sync_each_request` mode, or on a disk too slow for even the write, when other
  processes sync to disk heavily it can drop its last export (15 of 18 turns under
  disk load, against 0 of 18 with the default `batched`, measured 2026-11-25), so the last reply, or, with Claude Code's span
  export off, the model calls, may not reach nomi. The model call then keeps what its
  span recorded (status, stop reason, tokens, request ID) and says
  `output_not_recorded: "no_reply_event"`; a run whose model calls were lost has no
  model steps and says `model_calls: "unknown"`, with the reason in
  `model_calls_unknown` and in `unknowns` (no model call from Claude Code reached this
  home), and `tokens: "unknown"` ("token usage was not reported"). When only some of
  a run's model calls are lost, nothing stored shows it: the run shows the calls that
  arrived, and a lost reply still says `output_not_recorded: "no_reply_event"`. An
  app can set
  `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS` higher itself, and its value is kept, at
  the cost of up to that long at the end of each `query()` when nomi hangs.
- A retried tool call: a repeat is a new tool-use ID with the same arguments.
- Code location of built-in tools, the `Agent` tool and external MCP tools.
- Anything below a tool's boundary unless the app declares attempts.
- Spans only (no adapter): tool arguments, results unless `OTEL_LOG_TOOL_CONTENT=1`,
  error text unless `OTEL_LOG_TOOL_DETAILS=1`, code location, decisions, issues, effects;
  each `query()` is its own run, grouped by session ID.

Use nomi's `sdk/python/tests/test_claude_agent_sdk.py` (real SDK and Claude Code
program against a local fixture endpoint) as the reference for what is recorded.

## OpenTelemetry GenAI spans: Pydantic AI, Google ADK, Vercel AI SDK

The framework writes the spans itself (`gen_ai.*` attributes) and exports them over
OTLP; nomi's collector reads them (mapping `otel-genai/1`). Tested, each with a test
app: Pydantic AI (pydantic-ai-slim 2.69.0, `AnthropicModel`), Google ADK (google-adk
2.15.0, `Gemini`; 2.14.1 with `AnthropicLlm` from captured spans) and the Vercel AI SDK
(`ai` 7.0.179, `@ai-sdk/otel` 1.0.179, `@ai-sdk/anthropic`). Two shapes:

- **Spans plus the SDK**: what this skill attaches. One call sets the framework's
  export up for this nomi and nothing is set at launch; the usual `observe` scope and
  declarations; the framework's spans join the scope's run through the OpenTelemetry
  context. Pydantic AI and ADK below; the Vercel AI SDK in its own section:
  [TypeScript Vercel AI SDK, with the SDK](#typescript-vercel-ai-sdk-with-the-sdk).
- **Spans only**: no nomi code in the process. Any of the three. Documented for an
  application whose owner wants no nomi SDK in it; choose it only when the user says
  so (or, for Vercel, when the installed `ai` is outside the adapter's range and the
  user wants model and tool calls recorded anyway). It cannot be set up without the
  user: see [spans only](#spans-only-what-the-user-sets-at-launch).

### Pydantic AI and Google ADK with the SDK: one call

nomi-sdk 1.0.1 or later. Beside the framework the app needs `opentelemetry-sdk` and
`opentelemetry-exporter-otlp-proto-http` (opentelemetry 1.38-1.45; ADK brings them,
Pydantic AI apps often have them): review a dry-run install first and never downgrade
the application's packages to fit.

1. `Observer.from_env(..., project=, agent=)` once at the startup owner, as for any app.
2. Right after it, before the framework runs:
   - Pydantic AI: `from nomi.integrations.pydantic_ai import instrument` and
     `instrument(observer)`. It switches on Pydantic AI's instrumentation for every
     agent (`Agent.instrument_all`; prompts and replies included under the dev profile,
     left out under `metadata`) and sets up the export.
   - Google ADK: `from nomi.integrations.google_adk import instrument` and
     `instrument(observer)`, at startup; with `adk web` or `adk api_server`, at the top
     of the module that defines the agent. Under the dev profile it also sets
     `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY` for the process
     when the app has not set it (ADK records no prompts, replies, tool arguments or
     results without it).
   The call gives the framework's OTLP span exporter this nomi's traces address
   (`/v1/traces` only, so ADK starts no metrics or logs exporter), the write token the
   observer read from `{prefix}_TOKEN_FILE` (handed to the exporter object only:
   not put in the process environment, a file or a log), the observer's request
   timeout as the export timeout (0.5 s on this machine, so nomi down or hanging costs
   under a second), no compression, and, on the tracer provider it creates, the commit
   (`vcs.ref.head.revision`) and the identity (`nomi.project`, `nomi.agent`,
   `nomi.root_commits`) as resource attributes. So the three settings every route has
   (`{prefix}_ENABLED`, `{prefix}_ENDPOINT`, `{prefix}_TOKEN_FILE`) are all this route
   needs: write no `OTEL_*` variable anywhere and hand the user no launch line.
3. `observer.observe(..., workflow=, group=, step=)` around each unit of work. A
   framework run inside the scope joins its run; its work item is the declared group.
4. Decisions, effects and logical actions as for any app. An `observer.tool(...)` made
   inside a framework tool nests under that tool's span.
5. No `observer.model_call`/`anthropic` or `observer.tool` around what the spans
   already record (duplicate model or tool steps).

What the app set is kept. An app with its own tracer provider keeps it, with its
resource and exporters, and nomi's exporter is added to it (the commit and identity
are then on the scope's run, not on the provider's resource). An app that already
called `Agent.instrument_all(...)` keeps its settings, and its own ADK content setting
stays. An app whose exporter already sends to this nomi (the variables under
[spans only](#spans-only-what-the-user-sets-at-launch), from an attach made before
1.0.1) gets no second exporter and keeps working as it is.

The call sets up the tracer provider whether nomi is on or off. Once a framework's
spans are recorded, provider clients (`anthropic`, `openai`) add a `traceparent`
header to their requests; with the provider there in both states the agent's requests
are the same with nomi on, off, down or hanging. With nomi off the spans are created
and dropped: no exporter is added and nothing is sent. Tell the user this once: after
the attach the agent's requests to its model provider carry a `traceparent` header.

Also for both shapes:
- Pydantic AI: pass `conversation_id=` to `run`/`run_sync` to group a conversation's
  runs; otherwise each run gets its own random conversation ID.
- Google ADK: the session ID is the conversation ID.
- For an https nomi with a private CA the exporter reads
  `OTEL_EXPORTER_OTLP_CERTIFICATE`, not `SSL_CERT_FILE`
  ([where it runs](where-it-runs.md)); not tested with the one call.

### Spans only: what the user sets at launch

Only for an application that takes no nomi code. The framework's exporter reads
standard `OTEL_*` variables and cannot read a token file, so the token has to be
filled in where the process is launched: give the user these lines, never run them,
never read the token and never write it into the repository.
- Endpoint: `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:<receiver port>` (the home's
  receiver; binary protobuf over HTTP to `/v1/traces`), or for Google ADK
  `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:<receiver port>/v1/traces` (see
  below). Leave `OTEL_EXPORTER_OTLP_COMPRESSION` unset; the receiver rejects compressed
  bodies.
- Token: `OTEL_EXPORTER_OTLP_HEADERS=Authorization=Bearer%20<token>`, for
  example `"Authorization=Bearer%20$(cat <home>/write-token)"`.
- Timeout: `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5` for Python (Pydantic AI, ADK; the
  Python exporter reads seconds), `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=500` for Vercel (the
  JavaScript exporter reads milliseconds). Always set it: the defaults (10 seconds per
  export, retried with backoff) add 12 to 20 seconds to a run when nomi is down or
  hanging; with it, under a second.
- Commit: `OTEL_RESOURCE_ATTRIBUTES=vcs.ref.head.revision=<commit>`, set at launch
  (CI, a deploy, or `git rev-parse HEAD`). Without it a spans-only run has no code
  version.
- Identity: in the same variable, `nomi.project=<project>`,
  `nomi.agent=<agent>` and `nomi.root_commits=<root commit>`
  (see [identity](#identity-on-every-route)). Without them the runs are unknown.
- Pydantic AI: no environment switch. At startup, `Agent.instrument_all()` and a
  standard tracer provider (`TracerProvider` with `BatchSpanProcessor(OTLPSpanExporter())`
  from `opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`), which reads
  the variables above. Content is on by default
  (`InstrumentationSettings(include_content=False)` turns it off).
- Google ADK: `google.adk.telemetry.setup.maybe_set_otel_providers()` at startup
  (`adk web` and `adk api_server` already call it) reads the variables above. Give it
  the traces endpoint only (`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=…/v1/traces`, with the
  timeout): for the general `OTEL_EXPORTER_OTLP_ENDPOINT` it also starts metrics and logs
  exporters, which the receiver answers with 404 (a `Failed to export metrics batch`
  line every run) and which, with nomi down or hanging, retry past the traces timeout:
  +11 s and +18 s on 5 conversations (google-adk 2.15.0, 2026-11-23). Content
  is off by default: `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY`
  records tool arguments and results, prompts and replies.
- Vercel AI SDK: `registerTelemetry(new OpenTelemetry())` from `@ai-sdk/otel` plus an
  OpenTelemetry `NodeSDK` with `OTLPTraceExporter` from
  `@opentelemetry/exporter-trace-otlp-proto` (the JSON exporter is not accepted). Set
  `OTEL_METRICS_EXPORTER=none` at launch: `NodeSDK` otherwise also exports metrics to
  the endpoint, which the receiver does not take. At exit, catch the shutdown's
  rejection, for example
  `` await sdk.shutdown().catch((e) => console.error(`tracing: spans not exported: ${e.message}`)) ``:
  `shutdown()` rejects when its last export fails (nomi down, hanging or answering 500),
  and uncaught, that rejection ends the process with exit code 1 after the agent's work
  is done (ai 7.0.179, sdk-node 0.301.2, 2026-11-23). Content is on by default; `telemetry: { recordInputs: false, recordOutputs: false }`
  turns it off per call. The AI SDK writes no conversation ID of its own; to group a
  conversation's runs into one work item, pass it on each call and write it onto every
  span as `gen_ai.conversation.id`:
  `generateText({ ..., runtimeContext: { conversationId }, telemetry: { includeRuntimeContext: { conversationId: true } } })`
  and `registerTelemetry(new OpenTelemetry({ enrichSpan: ({ runtimeContext }) => typeof runtimeContext?.conversationId === "string" ? { "gen_ai.conversation.id": runtimeContext.conversationId } : undefined }))`.
  Without it, each `generateText` call is its own run with no work item.
- Provider SDK spans: the `anthropic` Python SDK (2.9.0) adds its own span inside each
  model call whenever a tracer provider exists. nomi shows it nested under the
  framework's model call and doesn't count it twice. `ANTHROPIC_OPEN_TELEMETRY=false`
  turns it off; leave it unless the user asks.

Automatic (observed, from the spans):
- Model calls (`chat`, `generate_content`, `text_completion`): provider, requested and
  returned model, response ID, tokens (and cache reads), finish reasons exactly as the
  framework reports them, the requested output cap, and prompts, replies and system
  instructions when the framework includes content.
- Tool calls (`execute_tool`): name, tool-call ID (basis `span_attribute`), arguments,
  result, duration, and errors (status, exception type and message, stack trace).
- Agent runs (`invoke_agent`, `invoke_workflow`) and the parent and child structure.
- Where the spans came from: the instrumentation scope and version in the run's
  coverage profiles (`pydantic-ai/2.69.0`, `gcp.vertex.agent/2.15.0`; Vercel's is
  `gen_ai/unknown`).
- Spans only: a work item per `gen_ai.conversation.id`, and the commit from
  `vcs.ref.head.revision`.

Declared by the developer, with the SDK only: decisions (results and issues), effects
and logical actions, expected exceptions, idle. No span provides them. Spans only, there
are none: say so instead of reading a caught problem from content.

Unavailable, so say so rather than fill in:
- Code location of any step; an errored step's stack trace is the only pointer.
- Success: framework spans leave status unset on success, so steps are unspecified and
  a spans-only run's outcome is not observed. Errors are reported.
- Spans only: lost events, producer, boot and a dirty tree are unknown.
- ADK: the response ID. The returned model is recorded with Gemini; with
  `AnthropicLlm` it is not (a nested `anthropic` span, when present, has the provider's
  ID and model). Prompts, replies and tool arguments and results only when
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` is set (`SPAN_ONLY`); content is
  off by default. The finish reason is `stop` even on a tool-use turn (Gemini's own
  `STOP`). The tool-call IDs in a model call's output are ADK's placeholders
  (`lookup_order_0`: written before ADK gives the call its ID) and differ from the tool
  step's ID (`adk-<uuid>`). A tool error the app hands back to the model as a result
  (ADK's convention, for example `{"status": "error", ...}`) is an ordinary result and
  never shows as an error; only an exception raised out of the tool is one.
- Vercel, spans only: no decisions, issues or effects (they need the TypeScript SDK:
  see its own section), and the scope has no version, so the framework version is
  unknown.
- Retries inside the provider client (one longer model call), and anything below a
  tool's boundary unless the app declares attempts.
- Pydantic AI with content off still sends message structure without text; those
  steps show content as included, with empty parts.
- Pydantic AI repeats the full message history on every model span, so one export can
  be large (80 fast turns: 9.7 MB). The receiver (nomi after 2026-11-18) accepts up
  to 32 MiB per request and stores it in pieces; a larger request is refused with 413
  and one span over 1 MiB on its own is left out. Both are counted under
  `rejected_since_start` in `doctor`; the exporter logs the 413 itself.

Expected framework coverage, for any route:
- Automatic: only lifecycle/model/tool events exposed by the supported adapter.
- Manual: task title, application outcome, authoritative effects, recovery/reuse links.
- Conditional: usage and exposed content, subject to upstream events and capture policy.
- Unavailable: hidden reasoning, omitted upstream content, unobserved external actions.

## TypeScript manual route

For an application that owns its loop: it calls the provider client and dispatches tools
itself. Read [custom TypeScript runtimes](custom-typescript.md) for the forms; this
section is the support statement.

No version gate: the core SDK wraps nothing and reads only what the application hands
it. `runnomi-sdk` 1.0.1 declares Node 22 or later and has no runtime dependencies; its
tests ran on Node 22.13.0 only (2026-11-23). The provider helpers were tested with
`@anthropic-ai/sdk` 1.12.0 and `openai` 6.49.0 and 7.62.0;
with another client or a stream, use `modelCall`.

Attach:

1. `Observer.fromEnv(producer, { project, agent, prefix, expected })` once at the
   startup owner; pass the observer through the objects the application already passes.
2. `observer.observe(name, { workflow, group, step }, fn)` around each unit of work.
   `fn` is the existing body: it runs once, and its result or error comes back unchanged.
3. Each model call through the helper for its client: `observer.anthropic((args) =>
   client.messages.create(args), args)`, `observer.chatCompletions(...)`,
   `observer.responses(...)`; or `observer.modelCall(model, options, fn)` with
   `call.finish({...})` for a stream or any other client. `args` can be a variable
   typed with the client's own parameter interface; arguments written in place that
   hold a message literal need `satisfies` with that interface.
4. Each tool call in `observer.tool(name, { arguments, actionId, attempt }, fn)`, with
   `call.result(...)` and, for a side effect, `call.effect(state, reference)`.
5. `await observer.close()` where the process ends on purpose (before `process.exit()`).

Automatic (observed, recorded by the SDK):
- Every scope: name, start (sent at once) and end, duration, outcome, the error's
  class name and, where the error carries one, its HTTP status (`status_code`); file,
  function and line of the call (`<anonymous>` for an arrow callback), resolved through
  source maps for compiled or bundled TypeScript (tested with `tsc`, an esbuild bundle
  and `tsx`).
- Model calls through a helper: requested and returned model, tokens, stop reason, the
  requested output cap, the response ID, prompt and reply under the dev profile.
- The commit and whether the tree was dirty, the project, agent and root commit, the
  producer and boot, and the count of lost events.
- Cancellation: a body that throws an abort error (`AbortError`, the provider clients'
  `APIUserAbortError`), or any error after the scope's `signal` aborted, is cancelled,
  not failed. A `TimeoutError` is an error.

Declared by the developer: workflow, group and step, decisions (results and issues),
effects and logical actions, expected errors, idle.

Unavailable, so say so rather than fill in:
- The reply of a stream passed through `anthropic`, `chatCompletions` or `responses`
  (`stream: true`), or of an unread response (`.asResponse()`): the step says its reply
  was not observed and has no status or tokens. Record a stream with `modelCall`.
- Retries inside the provider client: one longer model call, attempts recorded as not
  reported (`provider_attempts_unavailable`). The JavaScript clients keep no request on
  an error.
- A code location when the running file names a source map that cannot be read or that
  has no entry for the position (`code_location_unavailable` says why).
- A tool function's own position (`function_location`): the location is where
  `observer.tool` was called.

Use `sdk/typescript/test/providers.test.mjs`, `scopes.test.mjs` and `failures.test.mjs`
(the official clients against a local fixture endpoint and a real receiver) as the
reference for what is recorded, and `test/parity.test.mjs` for what differs from the
Python SDK.

## TypeScript Vercel AI SDK, with the SDK

The AI SDK traces itself (`registerTelemetry(new OpenTelemetry())` from `@ai-sdk/otel`)
and the application's OpenTelemetry `NodeSDK` exports the spans; the receiver reads them
(mapping `otel-genai/1`). `runnomi-sdk/integrations/vercel` adds nomi's scopes and
declarations to the same run and guards the exporter. Nothing in the AI SDK, a provider
or a tool is wrapped or patched.

Two shapes are valid. When this skill attaches, it chooses spans plus the SDK: the
exporter nomi constructs holds the endpoint, token and timeout, so nothing is set at
launch.

- **Spans plus the SDK** (this section) when nomi code may be added to the process. It
  is the only shape with decisions, issues, effects, the run's own outcome, code
  locations of scopes, the dirty tree, lost-event counts and a content profile, and its
  exporter cannot end the process with exit code 1.
- **Spans only** ([above](#spans-only-what-the-user-sets-at-launch))
  only when the user says no nomi code may be added, or the installed `ai` is outside
  the range below and the user wants model and tool calls recorded anyway. The user
  then sets the `OTEL_*` variables at launch themselves: it has no version gate (its
  measurements above used `ai` 7.0.179) and needs the `.catch` on `sdk.shutdown()`. Don't set up both
  for the same spans.

First call `vercelSupport()` in the application's environment. Supported range: ai
>=7.0.0,<7.0.182 with @ai-sdk/otel >=1.0.0,<1.0.182 (each `@ai-sdk/otel` release pins
the `ai` release of the same number). Tested combinations (2026-11-23, Node 22.13.0),
each with `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-proto`
0.301.2 and zod 4.6.7: ai 7.0.0 with @ai-sdk/otel 1.0.0, @ai-sdk/anthropic 4.0.0 and
@ai-sdk/openai 4.0.0; ai 7.0.179 with 1.0.179, 4.0.107 and 4.0.122; ai 7.0.181 with
1.0.181, 4.0.107 and 4.0.122. The provider packages are not gated. Outside the range, or
with a pre-release, `instrument` logs one `nomi: Vercel AI SDK adapter off` line and the
exporter it gives sends nothing to nomi: the agent runs as usual, scopes and
declarations are recorded, the AI SDK's model and tool calls are not.
`instrument(observer, { strict: true })` throws instead. Report it as a gap and never
downgrade the application's packages to fit. The AI SDK releases a patch most days, so
check the installed version every time. `ai` 7 needs Node 22 or later; OpenTelemetry JS
0.301.2 declares Node 22.15 or later, and the tests ran on 22.13.0.

Attach:

1. Packages beside `ai`: `@ai-sdk/otel` (the release with `ai`'s number),
   `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-proto` (the
   protobuf exporter; the receiver does not accept the JSON one,
   `@opentelemetry/exporter-trace-otlp-http`). An application that has none of them
   gains three dependencies: say so, and review a dry-run install first. Until
   `@ai-sdk/otel` is installed `vercelSupport()` shows it as `null` and
   `supported: false`; check again afterwards.
2. `Observer.fromEnv(...)` once at the startup owner, as for any app.
3. `const tracing = instrument(observer)` from `runnomi-sdk/integrations/vercel`, beside
   it. It checks the versions, changes nothing by itself and never throws.
4. `new NodeSDK({ traceExporter: tracing.exporter(OTLPTraceExporter), metricReaders: [] })`
   and `sdk.start()`. Pass the exporter class, not an instance: nomi constructs it for
   its own receiver from the endpoint and token the observer already has, with a 500 ms
   timeout. No `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS` or
   `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` is needed, and no token goes on a command line.
   With nomi not enabled, or the adapter off, this exporter sends nothing, so the same
   code runs everywhere. `metricReaders: []` (or `OTEL_METRICS_EXPORTER=none` at
   launch) stops `NodeSDK` starting a metrics exporter, which the receiver does not take.
5. `registerTelemetry(new OpenTelemetry())`, as the AI SDK documents. Per-call
   `telemetry` options keep working.
6. `observer.observe(name, { workflow, group, step }, fn)` around each unit of work. An
   AI SDK call inside the scope joins its run; the run's work item is the declared group.
7. Decisions, effects and logical actions as for any app. An `observer.tool(...)` made
   inside an AI SDK tool's `execute` nests under that tool's span.
8. At exit, `await sdk.shutdown()` (it sends the last span batch), then
   `await observer.close()`, in that order, so a failed last export is counted in nomi's
   one closing line.
9. No `observer.modelCall` / `anthropic` / `chatCompletions` around what the spans
   already record (duplicate model steps), no `observer.tool` that only repeats an AI
   SDK tool, and no second `NodeSDK` or tracer provider when the application has one.

An application that starts its `NodeSDK` only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set
(the spans-only setup) and moves to `tracing.exporter(OTLPTraceExporter)` needs that
condition changed, because no `OTEL_*` variable is set any more: start it always, or
when `observer.setup === "enabled"`.

An application that already has OpenTelemetry: keep its `NodeSDK` and pass the exporter
it built, `tracing.exporter(existingExporter)`. It is guarded when it sends to this nomi
(its URL, or the endpoint in the environment, names the observer's receiver on
loopback) and handed back untouched when it sends anywhere else or nomi cannot tell.
That exporter is still configured by the caller's `OTEL_EXPORTER_OTLP_*` variables, as
on the spans-only route; with no timeout set, or one over a second, `instrument` says so
in one `nomi:` line. Sending to nomi beside another backend through two span processors
was not tested.

AI SDK calls outside any scope are runs of their own, from spans alone:
`resource: resourceFromAttributes(tracing.resourceAttributes())` on the `NodeSDK` gives
them the commit and identity; their outcome is not observed. Prefer a scope.

Automatic (observed, from the AI SDK's spans):
- Model calls (`chat`): provider, requested and returned model, response ID, tokens
  (and cache reads), finish reasons exactly as the AI SDK reports them (`stop`,
  `tool-calls`), the requested output cap, and prompts, replies and tool definitions
  under the dev profile.
- Tool calls (`execute_tool`): name, tool-call ID (basis `span_attribute`), arguments
  and result under the dev profile, duration, and errors (status, exception type; the
  message and stack trace under the dev profile).
- The agent run (`invoke_agent`), one step span per model call, and the parent and child
  structure, under the scope.

Automatic (observed, from the SDK): the scope's outcome (with the error's class and HTTP
status where it has one), duration and code location; the commit, dirty tree, identity,
producer and boot, and the count of lost events.

Declared by the developer, as for any app: workflow, group and step, decisions (results
and issues), effects and logical actions (`observer.tool(name, { actionId, attempt },
fn)` around a side effect's own attempts), expected errors, idle. No span provides them.

Unavailable, so say so rather than fill in:
- Code location of a model or tool step: JavaScript has no supported way to ask where a
  function was defined, and tools are not wrapped to find out. An `observer.tool(...)`
  inside the tool has the location it was called from.
- Success of a model or tool step: the AI SDK leaves span status unset on success, so
  steps are `unspecified`. Errors are reported. The run's outcome is the scope's.
- The HTTP status of a failed model call on the model step (the scope has it), and
  retries inside the AI SDK (`maxRetries`: one longer model call, attempts unknown).
- A tool that throws: the AI SDK hands the error to the model, so the run is a success
  with one error step.
- A cancelled model call, as cancelled: an aborted call's spans end as errors of type
  `AbortError`. The scope around a `generateText` that throws the abort is recorded as
  cancelled. **An aborted `streamText` does not throw: the scope ends as success**, and
  its unfinished model call has no stop reason, tokens or returned model (status
  `unspecified`). It is a cancelled run only when the application rethrows the abort
  (`abortSignal.throwIfAborted()` after reading the stream). That is the application's
  behaviour to change, not yours: tell the user.
- A run whose process was killed: the scope has a start and no end, and the AI SDK's
  spans, finished model calls included, were still in the process (they are sent in
  batches, every 5 seconds and at shutdown) and are lost. The run says model calls may
  be missing.
- The returned model with `ai` 7.0.0 (7.0.179 and later carry it), and the AI SDK's
  version (its instrumentation scope has none: `gen_ai/unknown`).
- With the `metadata` profile the exporter leaves out of what it sends to nomi: prompts,
  replies, system instructions, tool arguments and results, tool definitions, runtime
  context, and the message and stack trace of exceptions (the type stays). Other
  exporters receive the spans whole.

Not tested, so not claimed: `generateObject` / `streamObject`, embeddings, the AI SDK's
agent classes, durable workflows, Next.js or an edge runtime (`@vercel/otel`), the gRPC
exporter, providers other than `@ai-sdk/anthropic` and `@ai-sdk/openai`.

## TypeScript OpenAI Agents SDK

First call `openaiAgentsSupport()` in the application's environment. Supported range:
@openai/agents >=0.20,<0.23 with openai >=7.2,<8; tested (2026-11-23, Node 22.13.0)
@openai/agents 0.22.0, 0.21.0 and 0.20.0, each with openai 7.62.0. Outside the range, or
with a pre-release of either, `instrument` registers nothing, returns `null` and logs
one `nomi: OpenAI Agents adapter off` line; the agent runs as usual, and scopes and
declarations are still recorded. `instrument(observer, agents, { strict: true })`
throws instead. Report it as a gap and never downgrade the application's packages to
fit. `openai` 7 declares Node 22 or later and every `@openai/agents` release in the
range depends on it, so this route is supported on **Node 22 or later only**.

Attach, without replacing the framework's own tracing:

1. `import * as agents from "@openai/agents"` and `instrument(observer, agents)` once,
   where the `Observer` is created. The application passes its own module; the adapter
   never imports the framework. Additive (`addTraceProcessor`): the default OpenAI
   exporter and any processors the app registered keep running. Call it after any
   `setTraceProcessors(...)` of the application's, which replaces every processor.
2. Wrap each unit of work in `observer.observe(name, { workflow, group, step, signal },
   fn)` as for any app. A `runner.run` inside that scope joins its run; outside one,
   each run is its own run with no group. Pass the run's `AbortSignal`, when it has
   one, to the scope as `signal`: it is how a cancelled run is told from a failed one.
3. `runHooks(observer, runner)` where the `Runner` is created (it returns the same
   runner); for an application that uses the top-level `run(agent, input)`,
   `runHooks(observer, agent)` on each agent. Optional, but without it tool-call IDs
   are matched (not exact) and nomi observations made inside a function tool do not
   nest under that tool's step. It adds two event listeners (`agent_tool_start`,
   `agent_tool_end`); the application's own are untouched.
4. `await observer.close()` before `process.exit()`.

Automatic (observed, recorded by the adapter):
- Model calls. Responses API: returned model, response ID, `status`, tokens, the output
  cap as the provider echoed it. Chat Completions: requested model and tokens. Prompts
  and replies under the dev profile.
- Tool calls: name, duration, error status; arguments and result under the dev profile;
  the call ID (basis `run_hook`, `matched_model_response`, `ambiguous_model_response`
  or `unknown`).
- Parent and child structure: task, agent, turn, model, tool and handoff spans; an agent
  used as a tool is a nested agent under that tool call.
- Runner-managed model retries (`modelSettings.retry`): the failed model call is a
  separate errored step in the same turn. Streamed runs: the same facts, recorded when
  the stream has been read to its end.

Declared by the developer, as for any app: decisions, effects and logical actions,
expected errors, idle. No hook provides them.

Unavailable, so say so rather than fill in:
- Step success: the framework reports errors, never success. Its steps are errored or
  `unspecified`, and unspecified is never read as success.
- A failed model call's error class and HTTP status on the model step: the span has the
  message only (dev profile). The `observe` scope around the run has the class and
  status.
- **A cancelled run with no scope given its signal.** The framework ends an aborted
  run's spans with an error ("Request was aborted."), exactly as for a failure, and its
  hooks and spans do not carry the signal. The adapter reads the application's own
  signal only where it is given to nomi: the `signal` of the scope around the run,
  `await observer.observe("turn", { signal }, () => runner.run(agent, input, { signal }))`.
  There a run aborted through it is cancelled, the model call or tool call in flight
  included, with no error steps; a signal that timed out (`AbortSignal.timeout`) stays
  a failure. **With the signal only in the run's options (the adapter wraps no `run`
  to read them), a cancelled run is stored as a failed run, `runHooks` or not.** A streamed run aborted between model calls throws nothing: its steps
  are `unspecified` and a scope around it ends as a success unless the application
  throws on the abort.
- Everything about a model call when the Runner has `traceIncludeSensitiveData: false`
  (no model, tokens, status or reply; `usage_state: "missing"`).
- Chat Completions: the returned model, the stop reason and the requested output cap.
  On the Responses path, the requested cap (only the provider's echo).
- A tool function's file and line (`code_location_unavailable` on every tool call).
- A tool's error message under the default error handler (the framework replaces it);
  retries inside the `openai` client (one longer model step).
- Under a test runner that sets `NODE_ENV=test` (vitest does) the framework turns its
  tracing off: the adapter records nothing and says nothing, and only the application's
  own scopes are recorded. Don't read that as a broken attach.

## TypeScript LangChain.js and LangGraph.js

First call `langchainSupport()` in the application's environment. Supported range:
@langchain/core >=1.1.49,<1.6 (required), and when installed @langchain/langgraph
>=1.2.9,<1.8 and langchain >=1.3.5,<1.7. Tested combinations (2026-11-23, Node 22.13.0;
core / langgraph / langchain / @langchain/anthropic / @langchain/openai): 1.1.49 / 1.2.9
/ 1.3.5 / 1.3.29 / 1.2.13; 1.2.20 / 1.4.21 / 1.4.6 / 1.4.1 / 1.5.13; 1.3.7 / 1.5.3 /
1.5.20 / 1.5.13 / 1.6.3; 1.4.2 / 1.6.1 / 1.6.0 / 1.6.0 / 1.7.1; 1.5.0 / 1.7.5 / 1.6.7 /
1.6.6 / 1.8.5. The last is the test folder's lockfile and ran every test; the older four
ran the recording, never-affects and failures tests. Outside the range, or with a
pre-release, `instrument` attaches nothing, returns `null` and logs one
`nomi: LangChain adapter off` line; `{ strict: true }` throws instead. Report it as a
gap and never downgrade the application's packages to fit. The provider packages are
not gated; a field one doesn't give is recorded as unknown. Node 22 or later
(`@langchain/openai` 1.8.5 and `openai` 7 declare it themselves, as `runnomi-sdk` does). Not
run from a CommonJS application (the tests are ES modules).

Attach, without replacing the app's callbacks or LangSmith:

1. `import * as context from "@langchain/core/context"` and
   `instrument(observer, context)` once, where the `Observer` is created, **at startup
   and before anything that later starts runs** (a server, a queue consumer, a timer).
   The application passes its own module: the adapter does not load the framework.
   Nothing changes at `invoke` / `stream` / `streamEvents` calls. Do not also pass a
   handler in `callbacks`, except as below.
2. The hook lives in LangChain's own asynchronous context, not in a process global as
   in Python: it reaches every run started by the code that called `instrument` and by
   anything that code starts afterwards. It does not reach a run started from a callback
   set up before `instrument` ran (a timer already scheduled, a server already
   listening). For those, call `instrument` first, or call it again inside that
   callback, or pass the handler it returned for that run:
   `graph.invoke(input, { callbacks: [handler] })` (it is never added twice).
3. Wrap each unit of work in `observer.observe(name, { workflow, group, step }, fn)` as
   for any app. A graph, agent, chain or model invoked inside that scope joins its run;
   outside one, each top-level invoke is its own run with no group. For an interrupted
   graph, use the LangGraph `thread_id` (or the app's own conversation ID) as `group`.
4. `await observer.close()` before the process exits.

Automatic (observed, recorded by the adapter):
- Model calls: requested and returned model, tokens, stop reason, the output cap from
  the request, the provider response ID (also for streamed replies), prompts and replies
  under the dev profile. A `ChatOpenAI` pointed at another server is recorded with that
  server's host and port (`provider_endpoint`), not as `openai`.
- Tool calls: name, arguments, result, duration, errors with the error's own type (its
  message under the dev profile); the provider's tool-call ID (basis `callback`, exact).
  A tool call the framework answered without running a tool is a failed tool step
  marked `rejected_by_framework`.
- Parent and child structure: graph, node, chain, model and tool runs. Each LangGraph
  node is a step (`step`, `graph_step`, `graph_task`).
- `.withRetry()` attempts and node `retryPolicy` retries as separate steps; interrupts
  as `deferred`; a run stopped through `signal` as cancelled (the model call, its node
  and the graph); errors with type and HTTP status under either profile.

Declared by the developer, as for any app: decisions, effects and logical actions,
expected errors, idle. No callback provides them. No `observer.anthropic` /
`chatCompletions` / `modelCall` or `observer.tool` around what the adapter already
records (that duplicates model or tool steps).

Unavailable, so say so rather than fill in:
- The code location of a tool (`code_location_unavailable` on every tool step).
- Nesting of manual calls inside a tool: an `observer.tool(...)` or
  `observer.observe(...)` made inside a LangChain tool is recorded under the nomi scope
  around the run, not under that tool's step, and is its own run when there is no such
  scope. Declare effects there all the same; say where they will appear.
- Retries inside one model call (a chat model's `maxRetries`: one longer model call,
  `provider_attempts` unknown), and a retry event or attempt number for `.withRetry()`
  or a node `retryPolicy`.
- A tool that throws inside `createAgent`: the tool step is failed, the tool node gives
  the error to the model, and the run is a success with one error step.
- The returned model in streamed `ChatAnthropic` replies with `@langchain/anthropic`
  1.6.6 (releases up to 1.6.0 pass it on).
- Graph state passed between nodes, and anything below a tool's boundary.

## TypeScript Claude Agent SDK

As in Python, the SDK starts the Claude Code program as a separate process; model calls
happen there and are recorded from that program's own OpenTelemetry export (mapping
`claude-code/1`): its log events for each model call and the turn's prompt, its spans
for detail, joined by request ID. The adapter records tool calls in the app's process
and passes the open nomi scope into the program, so everything lands in one run, joined
by IDs only. Claude Code's tracing is beta; what the
[Python section](#python-claude-agent-sdk) says about a warm config folder applies here
too, and was not captured through this SDK.

First call `claudeAgentSdkSupport()` in the application's environment: it reports the
installed release and the Claude Code version it brings. Supported range:
@anthropic-ai/claude-agent-sdk >=0.3.327,<0.3.332. Tested 2026-11-23: 0.3.327 (Claude
Code 2.1.327), 0.3.330 (2.1.330, every test) and 0.3.331 (2.1.331); 0.3.328 and 0.3.329
are inside the range and were not run. Outside the range `instrument` returns the
options unchanged (model calls from Claude Code's own export still arrive, tool calls
from the adapter do not) and logs one `nomi: Claude Agent SDK adapter off` line;
`instrument(observer, options, { strict: true })` throws instead. Report it as a gap and
never downgrade the application's packages to fit. A `pathToClaudeCodeExecutable`
naming another Claude Code build is not covered.

Attach, without replacing the app's hooks:

1. `Observer.fromEnv(...)` once at the startup owner, as for any app.
2. Where each in-process SDK MCP tool is defined, pass the definition through
   `observeTool(observer, tool(name, description, schema, handler))` and give the
   result to `createSdkMcpServer`. The handler is called once with the same arguments
   and returns its own promise. This is what gives the tool's step a code location and
   makes nomi calls inside the tool nest under it; a tool not passed through it is still
   recorded from the hooks, with `code_location_unavailable`.
3. `const options = instrument(observer, { ...the app's query() options })` where the
   app builds its options (once, or per turn). It returns a copy with nomi's
   `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `PostToolBatch` hooks after
   the app's own for each event; each records and returns `{}`. Pass the returned
   object to `query()`, or spread it inside the scope (`{ ...options, resume }`): its
   `env` is computed when it is read, and a copy made outside the scope has no trace, so
   the program's spans would be a run of their own.
4. `observer.observe(name, { workflow, group, step }, fn)` around each unit of work,
   with the `query()` call and the loop that reads its messages inside the scope. With
   streaming input (one `query()` serving several turns) the program keeps the trace it
   started with: later turns' model calls land in the first turn's run (not tested with
   this SDK; the Python client behaves that way).
5. Set nothing for Claude Code's telemetry: `instrument` switches it on (runnomi-sdk
   1.0.1 or later). In the `env` it gives the program it sets
   `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA=1`,
   `OTEL_TRACES_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`,
   `OTEL_EXPORTER_OTLP_ENDPOINT` (the observer's `{prefix}_ENDPOINT`) and
   `OTEL_EXPORTER_OTLP_HEADERS` with the write token the observer read from
   `{prefix}_TOKEN_FILE` at startup (a literal space after `Bearer`: Claude Code does
   not decode `%20`). Write none of the six into `.env`, a launch script or the code,
   hand the user no launch line, and never read the token. The token is in the
   program's environment only; `console.log` and `JSON.stringify` of the options or
   their `env` do not show it.
   **In this SDK `options.env` replaces the program's environment; it is not merged
   over the inherited one.** `instrument` reads the app's settings from that one
   place: the app's `env` when it sets one, the process environment when it sets
   none. A value the app set there is kept. When the app's own settings would not
   export to this nomi (telemetry switched off, an OTLP endpoint that is another
   collector, another protocol or traces exporter, or its own
   `OTEL_EXPORTER_OTLP_HEADERS` with no endpoint), `instrument` switches nothing on
   and the token goes nowhere: model calls are then unknown. Say so and leave the
   app's settings. Leave the metrics exporter and the `console` exporter off. Don't
   set `OTEL_LOGS_EXPORTER`, the prompt and reply settings or the shutdown timeout:
   when the traces go to this nomi, `instrument` sets `OTEL_LOGS_EXPORTER=otlp`, with
   the dev profile `OTEL_LOG_USER_PROMPTS=1` and `OTEL_LOG_ASSISTANT_RESPONSES=1`, and
   `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=500`. A value the app set is kept; with the
   app's logs going elsewhere, nothing is set.
6. Decisions, effects and logical actions as for any app. No `observer.anthropic` /
   `modelCall` or `observer.tool` around the agent's own model or tool calls (duplicate
   steps); an `observer.tool(...)` around an HTTP attempt inside a tool is right.
7. `await observer.close()` before the process exits.

Automatic (observed):
- Model calls, one per Claude Code `api_request` event (`api_error`, `api_refusal`): the
  model Claude Code reports, tokens with cache reads and writes, duration, the provider
  request ID, errors with Claude Code's own error class (`connection_error`,
  `api_timeout`, `rate_limit`, `server_error`, ...) and the HTTP status where there was
  one, and Claude Code's cost estimate. The call's span, when it arrives, adds the
  requested model, stop reason and `provider_attempts`.
- Prompts and replies (dev profile): the turn's prompt and each text reply, matched by
  request ID. The output cap when the app sets `CLAUDE_CODE_MAX_OUTPUT_TOKENS`.
- Tool calls (adapter): name, the full tool name, the MCP server, arguments, result,
  duration, error text, the tool-use ID (basis `hook`, exact), `subagent_id` and
  `subagent_type`, and file, function and line for tools passed through `observeTool`.
- A tool call Claude Code refused before any tool ran (permission mode, `canUseTool`, a
  `PreToolUse` hook): a failed tool step with `rejected_by_framework`.

Declared by the developer, as for any app: decisions, effects and logical actions,
expected errors, idle. No hook or span provides them.

Unavailable, so say so rather than fill in:
- Each model call's own input (only the turn prompt is exported), the system prompt,
  thinking, the returned model.
- A tool's code location as the handler's own first line: it is the file and line of
  the `observeTool` call, with the handler's name when it has one. None for built-in
  tools, the `Agent` tool, external MCP tools and tools not passed through `observeTool`.
- A request Claude Code retried itself when the retry succeeded (a failed streaming
  request answered by a non-streaming one): one succeeded model call, nothing stored
  for the first attempt.
- The model call in flight when a `query()` was aborted: the program ends without
  exporting it. The run is cancelled, the call has no recorded end, tokens are unknown.
- A killed process: a model call that had ended is stored only when Claude Code got its
  export out first (its telemetry is sent in batches); the run says calls may be missing.
- A call to a tool that does not exist or is in `disallowedTools`: no hook fires, no
  step exists.
- A tool that throws: two error steps (the adapter's and Claude Code's own span), and
  the run is a success, because Claude Code gives the error to the model.
- With telemetry switched off by the app, or its telemetry or logs sent to another
  collector: every model call and its tokens (unknown, not zero). Tool calls are
  still recorded.
- With nomi up, Claude Code waits at most 500 ms for its own exporters at the end of
  each `query()` (`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS`, which `instrument` sets when
  the app has not; Claude Code's default is 2 s). In the receiver's
  `sync_each_request` mode, or on a disk too slow for even the write, when other
  processes sync to disk heavily it can drop its last export (15 of 18 turns under
  disk load, against 0 of 18 with the default `batched`, measured 2026-11-25), so the last reply, or, with Claude Code's span
  export off, the model calls, may not reach nomi. The model call then keeps what its
  span recorded (status, stop reason, tokens, request ID) and says
  `output_not_recorded: "no_reply_event"`; a run whose model calls were lost has no
  model steps and says `model_calls: "unknown"`, with the reason in
  `model_calls_unknown` and in `unknowns` (no model call from Claude Code reached this
  home), and `tokens: "unknown"` ("token usage was not reported"). When only some of
  a run's model calls are lost, nothing stored shows it: the run shows the calls that
  arrived, and a lost reply still says `output_not_recorded: "no_reply_event"`. An
  app can set
  `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS` higher itself, and its value is kept, at
  the cost of up to that long at the end of each `query()` when nomi hangs.
- Under the `metadata` profile no prompt, reply, argument, result or tool error text is
  recorded by the adapter, but **Claude Code still puts the provider's error message on
  its `api_error` event and the home stores it**; only `configure -content omit` drops it.

## TypeScript Mastra

Mastra traces every agent run itself; its documented `OtelExporter`
(`@mastra/otel-exporter`) turns those spans into OpenTelemetry GenAI spans, and the
receiver reads them (mapping `otel-genai/1`). `runnomi-sdk/integrations/mastra` gives that
exporter nomi's own span exporter (the spans are queued on the observer's client and
sent by it, so Mastra's flush never waits on nomi), joins a Mastra run to the nomi
scope around it, is told by Mastra when a run is aborted, and checks the installed
version. Nothing in Mastra or the provider client is wrapped or patched.

First call `mastraSupport()` in the application's environment. Supported range:
@mastra/core >=1.85,<1.86 with @mastra/otel-exporter >=1.6,<1.7. **That is one minor
release of each, on purpose**: Mastra releases about twice a week and what its spans say
changed between the releases checked (with core 1.84.0 a failed model call that Mastra
retries is exported as a success). Tested 2026-11-24 on Node 22.13.0 with
`@ai-sdk/anthropic` 4.0.107:
@mastra/core 1.85.0 with @mastra/otel-exporter 1.6.1 and @mastra/observability 1.24.2,
and with 1.6.0 and 1.24.1. Those were the newest releases on npm that day: everything
newer was a pre-release (@mastra/core 1.86.0-alpha.7, @mastra/otel-exporter
1.6.2-alpha.1), and a pre-release is outside every range. Outside the range `exporterConfig` returns `null` and logs
one `nomi: Mastra adapter off` line; the agent runs as usual and the application's own
scopes and declarations are still recorded. `exporterConfig(observer, { strict: true })`
throws instead. Expect to find an application outside this range: report it as a gap
and never downgrade the application's packages to fit. Mastra needs Node 22.13 or later.

Attach:

1. Packages beside `@mastra/core`: `@mastra/observability` and `@mastra/otel-exporter`
   (in the range above). No OTLP exporter package is needed: nomi's client sends the
   spans. An application that has neither gains two dependencies (and what npm
   installs with them): say so, and review a dry-run install first. Pin them the way the
   application pins its other packages (`--save-exact` where it uses exact versions). Until
   `@mastra/otel-exporter` is installed `mastraSupport()` shows it as `null` and
   `supported: false`; check again afterwards. If `@mastra/core` itself is outside the
   range, don't add Mastra's exporter packages for nomi: report the gap. The core
   SDK's scopes and declarations around each unit of work are still recorded.
2. `Observer.fromEnv(...)` once at the startup owner, as for any app.
3. `const nomi = exporterConfig(observer)`, and where the app builds its `Mastra`:
   `...(nomi && { observability: new Observability({ configs: { nomi: { serviceName,
   exporters: [new OtelExporter(nomi)] } } }) })`. `nomi` is `null` when nomi is off or
   Mastra is outside the range: then Mastra's observability is left as it was
   (`Observability` rejects a config with no exporter). An application that already has
   an `Observability` config adds `new OtelExporter(nomi)` to its `exporters`. The
   object holds nomi's span exporter and no token (the token stays in the observer's
   client). Pass it to `OtelExporter` as it is: add no `headers`, `timeout` or
   `OTEL_*` variable.
4. `observer.observe(name, { workflow, group, step }, fn)` around each unit of work, and
   inside it the options of each `agent.generate` / `agent.stream` through
   `runOptions(...)`: `agent.generate(message, runOptions({ abortSignal: signal, memory }))`,
   or `runOptions()` when the run has no options. It returns the app's options with two
   added. `tracingOptions` joins the run to the scope (the app's own `tracingOptions`
   stay in the object and are kept); without it the Mastra run is recorded as a
   separate run from the scope, with no group. `onAbort` is Mastra's documented
   callback: Mastra returns normally from an aborted or timed-out run, and with it the
   run is recorded as cancelled, or failed with `TimeoutError` when the `abortSignal`
   in the options timed out (`AbortSignal.timeout`): on the scope, on Mastra's own
   agent-run step and on the model call that had no reply, and also when no scope is
   open around the run. It also sets Mastra's documented `runId` when the app gave
   none (the app's own is kept): Mastra puts it on every span of the run, which is how
   the aborted run's spans are known. The app's own `abortSignal` and `onAbort`
   go inside `runOptions(...)`, never after it; its `onAbort` is still called. What
   the app gets back from `generate` does not change. For `stream`, the stream is read
   inside the scope. In TypeScript an option that is one of a few fixed strings needs
   `as const` inside `runOptions`, or sits beside it with nomi's spread last:
   `{ toolChoice: "auto", ...runOptions({ abortSignal: signal }) }`. Mastra documents
   `tracingOptions` for workflow runs too; those were not tested.
5. Inside a Mastra tool that declares something, wrap the body in
   `within(context, () => observer.tool(...))` (`context` is the second argument of
   `execute`), so the declaration is a child of Mastra's span for that tool call.
   Without `within` it is still in the run, under the scope around `generate`.
6. Before the process exits (and in serverless handlers, before returning):
   `if (nomi) await mastra.observability.flush()`, then `await observer.close()`, in
   that order. Mastra hands its spans to nomi's client in batches (every 5 s, or when
   flushed) and the close sends them; spans handed over after the close are not sent,
   and one `nomi:` line says so. `mastra.shutdown()` also hands them over and prints
   one extra line of Mastra's own on stdout.
7. No `observer.anthropic` / `chatCompletions` around the model call and no
   `observer.tool` around the Mastra tool itself (duplicate steps). Do not also set
   `OTEL_EXPORTER_OTLP_ENDPOINT` to nomi for a second exporter of the same spans.

Automatic (observed, from Mastra's spans):
- Model calls (`chat <model>`): provider, requested and returned model, input, output
  and cache-read tokens, the finish reason as Mastra reports it, prompts and replies
  unless hidden. The same for streamed runs.
- Mastra's own retries of a failed model call (twice, seconds apart): each attempt is a
  failed model call of its own.
- Tool calls (`execute_tool <name>`): name, the provider's tool-call ID (basis
  `span_attribute`), arguments and result unless hidden, duration, an error with its
  message.
- The agent run and the parent and child structure. Spans report success: steps are
  `reported_success` or `reported_error`, not unspecified.
- Mastra's memory thread as `gen_ai.conversation.id`.

Declared by the developer, with the SDK, as for any app: the scope with its workflow,
group and step, decisions, effects and logical actions, expected errors, idle.

Unavailable, so say so rather than fill in:
- **An aborted or timed-out run started without `runOptions()`.** Mastra returns from
  `generate` with an empty answer and no error, and ends every span OK: the run is
  stored as a success, and cannot be told from a completed one by its outcome. The
  model call that was cut short has status `unspecified` and says its reply was not
  observed. With `runOptions()` the run is cancelled (the app aborted its signal) or
  failed with `TimeoutError` (the signal was `AbortSignal.timeout`), and so are the
  scope around it, Mastra's agent-run step and the model call that had no reply; a
  scope is not needed for that. The scope that is marked is the one open where
  `runOptions()` was called; one around it ends as its own function ends.
- A tool call that had not returned when the run was aborted is stored as cut short
  only when its body is inside `within(context, fn)`; without it the tool step reads
  `reported_success`, which is what Mastra reports. The home's receiver must be the
  2026-11-24 version or later to read these marks.
- The error class and HTTP status of a failed model call, and the class of a tool's
  error, on the step: Mastra's spans carry the message and type `unknown`. The scope
  around the run has the class and status of what the application caught.
- The requested output cap and the provider's response ID; retries inside the provider
  client; code locations of model and tool steps.
- A tool that throws: the tool step is failed, Mastra hands the error to the model, and
  the run is a success with one error step.
- A killed process: only the scope's start is stored. Mastra's spans, the finished model
  calls among them, were still in the process and are lost; the run says model calls may
  be missing. Without a scope nothing is recorded.
- Spans Mastra has not handed over yet (a run's spans sit in Mastra's batch until the
  flush or 5 s pass) are not counted anywhere if the process ends first. Spans that
  were handed over and not delivered are counted, with the scope events, in nomi's
  closing line.
- Under the `metadata` profile `runOptions()` (and `tracingOptions()`) set Mastra's `hideInput` and
  `hideOutput`, so prompts, replies and tool arguments and results do not leave the
  process. **Mastra still exports the agent's system instructions and the tool
  descriptions**, and the home stores them; only `configure -content omit` drops them.
- Workflows, networks, scorers, voice and MCP tools (not tested), Mastra's `OtelBridge`
  (experimental upstream, not part of this route), long-running servers (only the
  flush-at-exit path is tested), providers other than `@ai-sdk/anthropic`, and spans
  only with no nomi SDK in the process (no automated test).

## When nomi is down, hangs or is set up wrong

Measured 2026-11-18 with five test agents, one per route (8 turns each), and 2026-11-23
with the Google ADK and Vercel AI SDK test apps (5 conversations each, nomi down, hanging
and answering 500, against the same run with nomi off). With the setup this reference
gives, the agent finished in every case with the same output and exit code, and nothing
was raised into it. Tell the user what to expect on their route (TypeScript routes
have their own table below):

| Route | Down or hanging | Wrong token | What says so |
| --- | --- | --- | --- |
| Manual SDK, OpenAI Agents, LangChain | no measurable added time (at most one request timeout at exit); events kept in memory are lost unless durable delivery is on | no added time; everything lost | one `nomi:` log line: events not delivered (count and failure), write token rejected (HTTP 401), or setup failed (for example a missing token file) |
| GenAI spans (the framework's exporter): Pydantic AI | with `OTEL_EXPORTER_OTLP_TRACES_TIMEOUT` as above, under a second; with the exporter's defaults +12 to +20s (measured 2026-11-21) | no added time; spans lost | the exporter's own line per failed export (`Failed to export spans batch ...`) |
| GenAI spans: Google ADK | with the traces endpoint and the timeout as above: down, hanging or 500, within 0.5 s of nomi off (5.0 s, 5.0 s, 4.5 s spans only; 4.8–5.2 s with the SDK; 4.9 s off), exit code 0. With the general `OTEL_EXPORTER_OTLP_ENDPOINT`: +11 s down, +18 s hanging (metrics and logs exporters retrying), and a 404 line every run with nomi up | no added time; spans lost | the exporter's line (`Failed to export spans batch ...`), or with the SDK one `nomi:` line |
| GenAI spans: Vercel AI SDK | with the timeout, `OTEL_METRICS_EXPORTER=none` and the shutdown rejection caught as above: down, hanging or 500, within 0.5 s of nomi off (3.2–3.7 s against 3.7 s off), exit code 0. Without the catch: exit code 1 in all three, from an uncaught `ECONNREFUSED`, `Request timed out` or `Internal Server Error` after the agent's work, and the app's last output line never printed | spans refused with 401 and lost; measured 2026-11-23 over 3 runs of 5 conversations: exit code 0, the same output and no added time (4.2 s against 4.2–4.6 s off), one line from the catch (`tracing: spans not exported: Unauthorized`) | the app's own line from the catch (`tracing: spans not exported: ...`); the exporter says nothing otherwise |
| GenAI spans plus the SDK | as above | both | one `nomi:` line: the SDK's events and the framework's span exports that failed (the exporter's own lines are held back when every span exporter sends to this nomi) |
| Claude Agent SDK | down: no added time; hanging: Claude Code waits on its exporters at the end of each `query()`, bounded by `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=500`, which the adapter sets when the app hasn't (+3.1s a turn before, 2026-11-21) | every export from Claude Code is refused with 401 and lost: its log events (model calls, prompts and replies) and its spans, not measured on this route; tool calls (adapter) as for the SDK | the SDK's log line; Claude Code says nothing |

The SDK cannot report a loss to a nomi that is not receiving: the log line is the
only place it shows. Requests that reached nomi and were refused (401, 413, a bad
span) are counted in `doctor` under `rejected_since_start`. Durable delivery
(`{prefix}_SPOOL_DIR`) keeps Python SDK events through an outage; framework exporters
and the TypeScript SDK have no equivalent.

### TypeScript routes

Measured 2026-11-23 on one machine (Intel macOS, 12 logical CPUs, Node 22.13.0, nothing
else running). Each route's small agent (one
tool call, then an answer) ran as its own process against local fixtures, with nomi up,
down, accepting and never answering, answering 500, refusing the token and unable to
queue, and was compared with the same agent without nomi. In every state on every route
the agent finished with the same output and exit code, sent the model provider the same
requests header for header, and printed nothing beyond the run without nomi but `nomi:`
lines (at most one; two when the token is refused). Added time is the median of five runs, for the whole run; after
the agent's last output it was 0.01 s or less in every state. The figures are that
machine's: say "measured on one machine", not "guaranteed".

| Route | nomi up | Down or hanging | Wrong token | What says so |
| --- | --- | --- | --- | --- |
| TypeScript manual SDK | +0.25 to +0.30 s | down +0.13 s; never answering +0.33 to +0.38 s (+0.06 to +0.12 s when an attempt had already timed out); 500 +0.10 s. Events in memory are lost unless durable delivery is on (`{prefix}_SPOOL_DIR`, `{prefix}_SOURCE`) | +0.08 s; everything lost | one `nomi:` line on stderr (or the function given to `setNoticeSink`): events not delivered (count and last failure); two when the token is refused (`the receiver rejected the write token (HTTP 401)` and the count); `nomi: not recording (...)` when setup failed |
| TypeScript OpenAI Agents | +0.24 to +0.34 s | down +0.15 s; never answering +0.36 to +0.39 s (+0.10 to +0.12 s); 500 +0.12 s | +0.11 s; everything lost | as the manual route. The framework's own `No API key provided for OpenAI tracing exporter` line is printed with and without nomi |
| TypeScript LangChain.js | +0.22 to +0.28 s | down +0.15 s; never answering +0.30 to +0.44 s (+0.04 to +0.13 s); 500 +0.10 s | +0.11 s; everything lost | as the manual route |
| TypeScript Vercel AI SDK with the SDK (the exporter from `tracing.exporter`) | +0.33 to +0.40 s | down +0.19 s; never answering +0.88 to +0.95 s (+0.57 to +0.69 s), about 0.5 s of it the AI SDK's exporter waiting out its export timeout at `sdk.shutdown()`; 500 +0.14 s. Exit code 0 in each, with no `.catch` needed | +0.13 s; events and spans lost | one `nomi:` line naming the lost events and the failed span exports (`... and 1 exports of the framework's spans failed`) |
| TypeScript Claude Agent SDK | +0.34 to +0.43 s | down +0.18 s; never answering +0.54 to +0.64 s (+0.60 to +0.65 s), about 0.5 s of it Claude Code waiting for its exporters at the end of the query (`CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=500`, which the adapter sets when the app hasn't; the program's default is 2000); 500 +0.13 s | +0.12 s; the adapter's events and every export from Claude Code refused and lost | the SDK's `nomi:` line counts its own events; Claude Code's failing exporters print nothing |
| TypeScript Mastra | +0.32 to +0.37 s | down +0.27 to +0.28 s; never answering +0.46 to +0.49 s (+0.22 to +0.23 s); 500 +0.19 to +0.24 s. Mastra's flush does not wait on nomi; about 0.15 s of every figure is Mastra's tracing loading its model price list on the process's first model call, and about 0.06 s the SDK reading the commit. Measured alone on 2026-11-24; with three other sessions on the machine down was +0.28 to +0.42 s | +0.17 to +0.26 s; events and spans lost | the SDK's `nomi:` line counts Mastra's spans with the scope events (`nomi: 19 events from this process were not delivered ...`) |

A fault inside an adapter (its handlers throwing past their guard) also left the agent
unchanged on all five adapter routes; what was then recorded is less (only the
application's own scopes on OpenAI Agents and LangChain; no tool step from the adapter on
the Claude Agent SDK route; no AI SDK or Mastra spans).

`await observer.close()` waits about 0.25 s for nomi to answer the request in flight. A
healthy receiver that answers later than that makes the agent print `nomi: N events
... were not delivered (last failure: no answer within close's wait); they were sent
and nomi may or may not have stored them`. This happens only in the
receiver's `sync_each_request` mode (`nomi configure -durability sync_each_request`),
which syncs each request to disk before it answers, when other processes sync to disk
heavily (27 to 30 of 30 runs per route), or on a disk too slow for even the write. The
default, `batched`, answers once the request is written and syncs in the background: 0
of 30 runs per route under the same disk load (measured 2026-11-25). The loss is
counted and said in that line, never silent. The trade-off of `batched`: a power loss
or OS crash can lose up to the last ~100 ms of events nomi already answered; a nomi
crash loses nothing it answered.

What these routes do not record cleanly. Tell the user the ones that apply:

- **Cancelled runs.** OpenAI Agents: cancelled, with no error steps, when the signal is
  passed to the scope around the run (`observer.observe("turn", { signal }, ...)`);
  with no scope given the signal, a cancelled run is stored as a failed run. Mastra: an aborted or timed-out `generate`
  returns normally; with the run's options through `runOptions()` the run, Mastra's
  agent-run step and the model call in flight are cancelled, or failed with
  `TimeoutError` for a signal that timed out (with or without a scope), and without
  `runOptions()` it is stored as a success. Vercel: an aborted `streamText` does not throw, so its scope ends as
  success unless the application rethrows the abort; an aborted `generateText` is
  cancelled on the scope and an `AbortError` error on the model step. Claude Agent SDK:
  cancelled, with the model call in flight left without an end. Manual and LangChain.js:
  cancelled, with no error steps.
- **Killed processes.** Starts are sent as they happen on the manual, OpenAI Agents and
  LangChain.js routes, so what had ended is stored and the rest has a start and no end.
  On the batched routes (Vercel, Mastra, Claude Agent SDK) the framework's spans were
  still in the process: finished model calls are lost with it on Vercel and Mastra, and
  on the Claude Agent SDK route unless Claude Code got its export out first. The run is
  `not_observed`, tokens are unknown, and it says model calls may be missing.
- **Tool code locations** are unavailable on every adapter route, except Claude Agent
  SDK tools passed through `observeTool` (the `observeTool` call site, not the handler's
  first line). The scope around the run has its own location.
- **Step success.** Model and tool steps are `unspecified` on success on the Vercel and
  OpenAI Agents routes; errors are reported.
- **Node.** The SDK declares Node 22 or later, as `openai` 7 (so the OpenAI Agents
  route) and `ai` 7 do; Mastra needs 22.13. Node 20 is not supported.
- **Version ranges.** Mastra's is one minor release; Vercel's upper bound is a patch
  release that the AI SDK passes within days. Outside a range the adapter is off and
  says so in one line.
- **Content under the `metadata` profile** that is still stored: Mastra's system
  instructions and tool descriptions, and Claude Code's own error text on a failed
  model call.

Not proven for any TypeScript route: behaviour against a real provider API (every test
used local fixtures), Node releases other than 22.13.0, other operating systems, the timing figures on a busy
machine, and on the Claude Agent SDK route the real-API case in which Claude Code starts
a turn before its tracing is on.

## What is stored

Point the user to `docs/what-is-stored.md`: what each route, Python or TypeScript, can store (prompts,
replies, tool arguments and results, error messages, URLs), that credential shapes are
masked on every route, `configure -content omit` to drop content from everything the
home receives, `configure -retention-days` (new homes: 30; for every agent in the home),
and the database cap (`configure -max-database-gib`, default 10 GiB; at the cap imports
pause and nothing is deleted). Don't change these settings yourself.

Transport belongs to the caller. Beyond writing the non-secret settings and running the
connection check after the user's yes (SKILL.md, "Where the agent and nomi run"), do
not configure endpoints, credentials, tunnels, receivers or services from this skill. If a selected route is operational attachment
rather than a code hook (for example persisted Codex file discovery), explain the
separate setup requirement; do not execute that deployment workflow here. Codex JSON
hooks in an existing subprocess consumer remain code-instrumentation scope.
