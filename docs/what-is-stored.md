# What nomi stores, and how to limit it

Everything stays in the nomi home on the machine you run nomi on (`~/.nomi`
unless you chose another), which may be another machine of yours that your agents send
to ([where nomi runs](where-nomi-runs.md)). Nothing is sent anywhere else.

## Where it is

- **Receipt journal** (`<home>/receipts/`, `receipts.airj` or `segment-<n>/receipts.airj`):
  every request the receiver accepted, as received after masking (below). A journal moves
  to a new segment once it holds a quarter of its limit (64 MiB or 25,000 receipts) and
  the database has imported all of it; the old segment is then deleted. The receiver
  answers once a request is written there and syncs to disk in the background within
  about 100 ms (`batched`, the default): a nomi crash loses nothing it answered, a power
  loss or OS crash up to that last interval. `nomi configure -durability
  sync_each_request` syncs before each answer ([operating](operating.md#durability)).
  The database imports only what is synced (`committed.json`).
- **Claude Code log events**: of the OTLP log records Claude Code sends to `/v1/logs`,
  the events a Claude Agent SDK run is built from are stored: the turn's prompt
  (`user_prompt`: text, length, prompt ID), each model call (`api_request`: model,
  tokens, cache tokens, duration, Claude Code's own cost estimate, request IDs;
  `api_error` and `api_refusal` for one that failed or was refused;
  `api_retries_exhausted`), each reply (`assistant_response`: text, length, request ID)
  and tool results (`tool_result`: tool-use ID, tool name, success, duration, error
  type; no arguments or result). User, account, organisation and terminal details
  and the event body are dropped first; Claude Code's raw request and response bodies
  (`api_request_body`, `api_response_body`) are never stored. Every other event is
  counted and not stored: the receiver's status has `log_records_since_start`, split
  into other event kinds, events dropped for a missing ID or for size, and events
  stored without their text under `-content omit` (`log_records_not_stored_since_start`
  is the total not stored).
- **Availability** (`<home>/availability.json`): when this home was not receiving.
  `start` writes its start time and a heartbeat every 5 seconds, and its stop time on a
  clean stop; a start after an unclean stop records the gap from the last heartbeat.
  Times only, at most 256 gaps. A run that has no end and was open when nomi stopped
  says its end was not received (the agent's outcome is unknown), not that it was
  interrupted.
- **Loss reports**: when the SDK reaches nomi again in the same process, it reports how
  many events it could not deliver (dropped, refused, unreachable, or a fault in nomi's
  own code); the run that carried the report shows them as lost events. Losses never
  reported to nomi (the process ended while nomi was down) are only in the app's log
  line.
- **Database** (`<home>/data/state.db`): the same receipts, the observations read from
  them and each run's summary. This is what the viewer, the CLI and the MCP tools read.
- **Logs**: `start` prints status lines only (component state, retention passes,
  rotation). No prompts, replies, arguments or tokens are logged. The SDKs write
  one line when content capture is on, when setup fails, when the write token is refused
  and when events were not delivered, with counts only: the Python SDK to the `nomi`
  logger, the TypeScript SDK to stderr.

## What can be in it

| Kind | Manual SDK, OpenAI Agents, LangChain (Python and TypeScript) | GenAI spans (Pydantic AI, ADK, Vercel spans only) | Claude Agent SDK (Python and TypeScript) |
|---|---|---|---|
| Prompts and replies | dev profile only | when the framework includes content (Pydantic AI and Vercel: on by default; ADK: off) | dev profile: the turn prompt and each model call's reply text, from Claude Code's log events (the adapter switches Claude Code's `OTEL_LOG_USER_PROMPTS` and `OTEL_LOG_ASSISTANT_RESPONSES` on); without the adapter: when you set them |
| Reasoning (thinking) text | dev profile only, where the route passes it: `finish(reasoning=)` with `model_call()`, Chat Completions replies with a `reasoning` or `reasoning_content` field, LangChain chat models that return `reasoning_content` (ChatOllama with `reasoning=True`) | when included: "thinking" and "reasoning" parts of the output messages, stored apart from the reply | no |
| System instructions | dev profile only | when included | no |
| Tool arguments and results | dev profile only | when included | adapter: dev profile only; spans only: with `OTEL_LOG_TOOL_CONTENT=1` |
| Error messages | dev profile only (the type always; in TypeScript also the HTTP status an error carries) | always (status, exception event) | adapter: dev profile only; spans: with `OTEL_LOG_TOOL_DETAILS=1`. Claude Code's own error text for a failed model call (its `api_error` event) is stored under either profile |
| Request URL | no | `url.full` from the framework's HTTP spans | `anthropic.custom_base_url` |
| HTTP headers | no | no | no |
| Environment values | no (the commit and repository root are read from git or `*_CODE_VERSION`, `*_ROOT_COMMIT`) | only what you put in `OTEL_RESOURCE_ATTRIBUTES` | the same, plus Claude Code's `user.id` on its spans and `session.id` (dropped from its log events) |
| Names, IDs, model, tokens, timings | always | always | always |

Each step's start is shown in `nomi explain`, `nomi step` and the MCP tools
`explain_run` and `get_step`, under `observed`: `started_unix_nano` as stored,
`started_basis` (`observed`, `derived` or `unknown`) and `started_from`, which says
where the time came from: `sdk_start_event_and_span_start_time` (the SDK's start event
and the span's own start, which agree), `sdk_start_event`, `span_start_time` (a
framework's or Claude Code's span), `claude_code_user_prompt_event_time` (a Claude Code
turn known from its `user_prompt` event), or, derived,
`claude_code_event_time_minus_duration_ms` (a Claude Code model call known only from its
`api_request` or `api_error` event). A start that is not stored or whose recorded times
disagree is `unknown`, with `started_unknown` saying which. `started_offset_ms` is the
step's start minus the run's `started_unix_nano`, computed by nomi from the stored
start times (`started_offset_basis` says so), and `unknown` with
`started_offset_unknown` when either is unknown. An HTTP attempt or a retried model
call recorded as its own step has its own start. A model call whose attempts the source
reported as one record (`provider_attempts` above 1) has `attempt_starts: unknown`: only
the call's own start is stored.

Reasoning text is kept apart from the reply: the viewer shows it after the reply,
labelled as the model's thinking, and `nomi explain` and the MCP tools list it as
`reasoning`. A route that does not pass it on stores none (ChatOllama by default,
ChatOpenAI pointed at Ollama, OpenAI Agents); nothing is inferred. In TypeScript it is
passed with `finish({ reasoning })` in `modelCall()` and read from Chat Completions
replies with a `reasoning` or `reasoning_content` field.

Long captured text (a prompt, a reply, a tool result) is cut, not dropped: it keeps its
start and its end with `[... N characters not captured ...]` between them and says so
(`state: "truncated"`, `original_characters`). Both SDKs treat a framework model call's
input that is a list (OpenAI Agents passes the conversation so far) the same way:

- Over one field's size bound, the list is kept as its JSON text, start and end, and
  the event's `field_limits` names it:
  `"source_data.input": {"state": "truncated", "reason": "field_budget", "original_json_bytes": N}`.
- When the whole event is over the structure bound (256 values, 8 levels), the list is
  kept as one text value: whole if its text fits, with no `field_limits` entry; cut
  otherwise, named with `"reason": "structure_budget"` and its `original_json_bytes`.
- If the event still does not fit, the input is left out and named:
  `{"state": "omitted", "reason": "structure_budget"}`. The model, tokens, status and
  reply are kept.
- A list that is itself over the structure bound is left out and named
  `{"state": "omitted", "reason": "unsupported_source_structure"}`.

### The TypeScript routes

What each TypeScript route can store under each profile of the SDK
(`<PREFIX>_PROFILE`), from the route's tests on 2026-11-23. The Vercel AI SDK, Mastra
and Claude Agent SDK routes send the framework's own telemetry beside the SDK's events,
so the profile reaches them only as far as this table says.

| Route | `dev` profile | `metadata` profile |
|---|---|---|
| Manual SDK | prompts, replies, system instructions, tool arguments and results, error messages, decision reasons, masked and bounded | none of them. Names, models, tokens, statuses, error class and HTTP status, durations and code locations are still stored |
| OpenAI Agents SDK | prompts, replies, tool arguments and results, a failed model call's message | none of them; the error's class and status on the scope around the run. When the application runs with `traceIncludeSensitiveData: false` the framework puts no model, tokens or reply on its spans under either profile |
| LangChain.js / LangGraph.js | prompts, replies, tool arguments and results, error messages | none of them; the error's type and HTTP status are stored. Graph state is not recorded under either profile |
| Vercel AI SDK with the SDK | what the AI SDK writes on its spans: prompts, replies, system instructions, tool arguments and results, tool definitions, runtime context, exception messages and stack traces (`telemetry: { recordInputs: false, recordOutputs: false }` on a call still applies) | the exporter from `tracing.exporter` leaves all of those out of what it sends to nomi; the exception's type stays. The spans themselves are unchanged, so any other exporter the application has still receives them whole |
| Claude Agent SDK | the turn's prompt and each reply's text (Claude Code's log events, which the adapter switches on), tool arguments, results and error text (the adapter) | the adapter records none of them and leaves Claude Code's prompt and reply settings off. **Still stored: Claude Code's own error text for a failed model call**, which it puts on its `api_error` event whatever the SDK's profile |
| Mastra | what Mastra exports: prompts, replies, tool arguments and results, system instructions, tool descriptions, error messages | `runOptions()` (and `tracingOptions()`) set Mastra's `hideInput` and `hideOutput` on the run, so prompts, replies and tool arguments and results do not leave the process, and no error message is stored. **Still exported and stored: the agent's system instructions (`gen_ai.system_instructions` on the agent span) and tool descriptions.** The switch is per run: a `generate` or `stream` call made without `runOptions()` or `tracingOptions()` exports its content |

`nomi configure -content omit` drops all of it, the two exceptions included: Claude
Code's error text, Mastra's system instructions and tool descriptions, and Mastra's own
`mastra.*.input` and `mastra.*.output` attributes.

## Keys and tokens

Credential-shaped strings are masked before anything is stored, on every route: by the
Python and TypeScript SDKs in what they send, and by the receiver in every request it
accepts, whatever sent it. Masked shapes: private-key blocks, `sk-…`, GitHub (`ghp_…` and similar), Slack
(`xox…`), AWS access key IDs (`AKIA…`), Google API keys (`AIza…`), JWTs, `Bearer …`, and
`api_key=`, `access_token=`, `secret=`, `password=`, `key=` followed by a value. A masked
value reads `[redacted]` (keeping a `key=` or `Bearer ` prefix). This is pattern
matching, not secret detection: a key in an unfamiliar shape can still be stored.

## How to limit it

- **Record no content at all, for every route**: `nomi configure -content omit`,
  then restart. The receiver drops prompts, replies, reasoning text, system
  instructions, tool arguments and results and error messages before storing; each step that lost content says
  `omitted_by_home_policy`. `-content record` goes back. Names, IDs, models, tokens and
  timings are still stored. Claude Code's log events are stored without their prompt,
  reply and error text, so a Claude Agent SDK run keeps its model calls and tokens.
- **Per app**: the SDK's `metadata` profile (`<PREFIX>_PROFILE=metadata`) sends no
  content. Frameworks have their own switches: Pydantic AI
  `InstrumentationSettings(include_content=False)`, ADK leaves content off unless
  `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` is set, Vercel
  `telemetry: { recordInputs: false, recordOutputs: false }`, Claude Code leaves tool
  content off unless `OTEL_LOG_TOOL_CONTENT=1`; with the `metadata` profile the Claude
  Agent SDK adapter leaves its prompt and reply settings off, and a value the app sets
  (`OTEL_LOG_ASSISTANT_RESPONSES=0`) is kept. With the TypeScript SDK, the `metadata`
  profile also reaches the Vercel AI SDK's spans (stripped by nomi's exporter) and
  Mastra's (through `runOptions()`), with the exceptions in the table above.
- **Keep less history**: `nomi configure -retention-days N` (0 keeps
  everything; a new home starts at 30). Runs that started earlier are deleted hourly with their receipts; runs
  whose start is unknown are kept. `retained_since` on every list says where history
  starts. The setting applies to every agent in the home and is read at start;
  `configure` is refused while nomi runs.
- **Delete everything**: `nomi clear-data -confirm` (nomi stopped).

## Disk

The database pauses imports when it reaches its size cap (database, WAL and SHM together;
default 10 GiB, `nomi configure -max-database-gib N`) or when less than 256 MiB
of disk is free. Nothing is deleted when that happens: new runs stop appearing in the
viewer, CLI and MCP tools (`storage_pressure` in `doctor`), the receiver keeps accepting
into its journal, and once the journal is full it answers 503 and the agent's log says
events were not delivered. Raising the cap or freeing disk resumes the import, with
nothing lost from the journal. The receiver also answers 503 below the 256 MiB reserve.
`doctor`'s `database_limit` shows the cap, the bytes used, free disk and the reserve.

How much a turn takes: a test agent built on LangChain, with content on, used about 580 KB per
turn (60 turns, 35 MB with indexes and WAL), so 10 GiB holds about 18,000 such turns.
Content was 22% of the stored bytes; the rest is IDs, attributes and run summaries. Each
received event is kept four times: as received, as its journal frame, decoded, and inside
its run's document. A long Pydantic AI conversation (80 turns) stored 9.1 MB of message
history in its raw spans of which 0.1 MB was distinct messages, because the framework
sends the whole history on every model span; SDK routes keep a capped start and end of
each input instead. Retention keeps the database under its cap for typical use. Deleted
rows are reused; the file does not shrink. `doctor` also shows the retention setting, the
content setting, the receipt segment and any requests the receiver refused.
