# Wire format

What nomi's receiver accepts, for anyone writing a producer that isn't one of nomi's
SDKs: another language, or a framework's own OpenTelemetry exporter. The
[Python SDK](../sdk/python/README.md) and the
[TypeScript SDK](../sdk/typescript/README.md) both follow this page; where they send
something differently, [the two SDKs](#the-two-sdks) says so.

The `/inspector/v1/...` paths, the scope name `agent-inspector.experimental` and the
`inspector.*` attributes are part of the format: use them exactly as written.

## Listener and credential

- The receiver listens on loopback only, by default `127.0.0.1:4320` (`nomi configure
  -receiver-listen`).
- Every request sends `Authorization: Bearer <write token>`: the home's `write-token`
  file, never the read `token`. A token writes only to its home's configured source.
- Where the data came from (the source) is set by the receiver's configuration, never
  by anything in the request.
- `Host` must be the receiver's own address, and requests with an `Origin` header are
  refused, so a web page can't write to it. No compressed bodies.

## The endpoint the SDKs send to

Both SDKs accept the same endpoints (`nomi/endpoint.py`, `src/endpoint.ts`; the
wire-parity test runs one list of cases, `sdk/typescript/test/parity/endpoints.json`,
through both and compares them, stderr included):

- `https://HOST[:PORT]` for any host name or IP address; port 443 by default.
- `http://127.x.x.x:PORT` or `http://[::1]:PORT`: numeric loopback with an explicit
  port, exactly as before. What is sent to these endpoints is unchanged.
- Plain `http://` to any other host, the name `localhost` and container or LAN names
  included, is refused: the write token would cross the network unencrypted. One
  setting allows it, by name: Python `allow_insecure_http=True`, TypeScript
  `allowInsecureHttp: true`, or `{prefix}_ALLOW_INSECURE_HTTP=1` for `from_env` /
  `fromEnv` (only the value `1`). A client that then sends plain http off this machine
  writes one line to stderr when it is made, the same in both SDKs:
  `nomi: the write token is sent unencrypted to http://HOST:PORT (insecure http allowed)`.
  The setting does nothing for https or loopback endpoints and prints nothing there.
- No user name, query or fragment; the path is empty or `/`. Host names are compared
  in lower case and IPv6 addresses in their canonical form.

`Host` is the URL's host and port, as written in a URL (`nomi.example:5151`,
`[2001:db8::10]:5151`), without the port when it is the scheme's default.

Over https the SDKs check the receiver's certificate and host name against the
system's CA store, and that is never switched off: Python uses
`ssl.create_default_context()`, which also reads `SSL_CERT_FILE` / `SSL_CERT_DIR`;
TypeScript uses `node:https` with Node's CA store plus `NODE_EXTRA_CA_CERTS`. A
certificate that is refused counts as an attempt that did not reach nomi (category
`tls_error`), with the usual accounting of what was not delivered. Neither SDK uses
proxy settings (`HTTPS_PROXY`, `HTTP_PROXY`), for either scheme. To a numeric loopback
address over http, each attempt is a new connection (`Connection: close`). To a remote
endpoint (https, or plain http off loopback when allowed) the SDKs keep one connection
and reuse it while it has been idle under 5 s (the receiver closes idle connections
after 10 s); a new https connection costs about three round trips (TCP, TLS 1.3, the
request), a reused one one. A kept connection found dead before any answer (reset or
closed) is resent once at once on a new connection: identical bytes, so the same
receipt, as for any retry. Remote endpoints also get a 2.0 s request timeout when none
is set and a 1.0 s close wait.

A loopback endpoint gets the same remote timing (the kept connection, the timeout, the
close wait) when the person says nomi is on another machine behind it, as through an
SSH tunnel: Python `remote=True`, TypeScript `remote: true`, or `{prefix}_REMOTE=1` for
`from_env` / `fromEnv` (only the value `1`). It changes timing only: no stderr line, no
insecure setting needed or implied, and the same paths, headers and event fields as
the same endpoint without it (TypeScript's kept connection sends
`Connection: keep-alive` in place of `close`). Each SDK's endpoint module says which
timing an endpoint gets: `delivery_kind(endpoint, remote=False,
allow_insecure_http=False)` in Python, `deliveryKind(endpoint, { remote,
allowInsecureHttp })` in TypeScript, `"loopback"` or `"remote"`; the parity test
checks both report the same.

A framework's own OpenTelemetry exporter has its own CA setting: the Python OTLP
exporter (Pydantic AI, Google ADK) reads `OTEL_EXPORTER_OTLP_CERTIFICATE` and not
`SSL_CERT_FILE`, and uses proxy settings unless told otherwise; Node exporters read
`NODE_EXTRA_CA_CERTS`.

## OpenTelemetry traces: `POST /v1/traces`

`Content-Type: application/x-protobuf`, body a binary OTLP `ExportTraceServiceRequest`.
No OTLP JSON, gRPC or metrics; logs on `/v1/logs` below.

- Trace IDs are nonzero 16 bytes, span and parent IDs nonzero 8 bytes, at most 4096
  spans per request.
- The whole request is journaled and synced before the reply. Success is HTTP 200 with
  an empty `ExportTraceServiceResponse`. A request is accepted or rejected whole; there
  is no partial success.
- Every field is kept in the stored request bytes, including ones nomi doesn't read.
- Any OTLP producer works with no extra fields. Spans that follow the OpenTelemetry GenAI
  conventions (Pydantic AI, Google ADK, the Vercel AI SDK, Mastra's `OtelExporter`) and
  Claude Code's spans are read as model and tool calls. Other spans are kept and shown as operations.

A plain OTLP exporter only sends spans once they end, so an operation killed before it
ended is never seen. The lifecycle endpoint below closes that gap.

## OpenTelemetry logs: `POST /v1/logs`

`Content-Type: application/x-protobuf`, body a binary OTLP `ExportLogsServiceRequest`.
Same token, `Host` and `Origin` rules and body limit as `/v1/traces`; no JSON, gRPC
or compressed bodies.

- Claude Code's events (scope `com.anthropic.claude_code.events`) that a Claude Agent
  SDK run is built from are read, each with a trace ID and the ID it is joined by:
  `user_prompt`, `api_request`, `api_error` (`request_id` or `client_request_id`),
  `api_refusal` and `assistant_response` (`request_id`), `tool_result` (`tool_use_id`)
  and `api_retries_exhausted`. Each is stored with only `event.name`,
  `event.timestamp`, `event.sequence`, `session.id`, `prompt.id`, `agent_id`,
  `parent_agent_id`, `query_source` and its own attributes: `user_prompt` `prompt`,
  `prompt_text`, `prompt_length`, `message.uuid`, `command_name`, `command_source`;
  `api_request` `model`, `cost_usd`, `cost_usd_micros`, `duration_ms`, the token and
  cache-token counts, `request_id`, `client_request_id`, `speed`, `effort`;
  `api_error` `model`, `error`, `status_code`, `duration_ms`, `attempt`, the request IDs,
  `speed`, `effort`; `api_refusal` `model`, `request_id`, `attempt`, `speed`, `effort`,
  `server_fallback_hop`, `has_category`, `has_explanation`; `api_retries_exhausted`
  `model`, `error`, `status_code`, `total_attempts`, `total_retry_duration_ms`,
  `speed`; `assistant_response` `message.uuid`, `request_id`, `model`, `response`,
  `response_length`; `tool_result` `tool_name`, `tool_use_id`, `request_id`,
  `success`, `duration_ms`, `error_type`. The body is dropped and credential shapes
  are masked. Under `-content omit` the events are stored without `prompt`,
  `prompt_text`, `response` and `error`, marked
  `agent_inspector.content=omitted_by_home_policy`.
- Every other record (including `api_request_body`, `api_response_body` and
  `tool_decision`), and an event with no trace ID or no ID to join by, is counted in
  the status endpoint's `log_records_since_start` (`not_stored_other_event_kinds`,
  `not_stored_missing_id`, `not_stored_oversized`; `stored` and
  `stored_without_text_under_omit` beside them; `log_records_not_stored_since_start`
  is the total not stored), not a refusal, so not in `rejected_since_start`. The reply
  is still HTTP 200 with an empty `ExportLogsServiceResponse`: there is nothing for the
  exporter to retry.
- A run is built from these events and Claude Code's spans, joined by IDs only, in any
  arrival order. Each `api_request` (or `api_error`, `api_refusal`) is one model call;
  a `claude_code.llm_request` span with the same `request_id` is the same call. The
  `user_prompt` is the turn's prompt. A reply's text goes on the call with its
  `request_id`; a reply with no such call, or with two, is put on none (run diagnostic
  `claude_code_reply_unmatched`), and two different replies for one request ID on
  neither (`claude_code_reply_conflicting`). A Claude Code span that arrives with no
  parent in a trace of its own (Claude Code starts a turn before its tracing is on
  when its config folder is warm) is part of the run whose events or tool steps name
  its `request_id` or `tool_use_id`, and that trace is not a run of its own; with no
  such ID it stays where it is (`claude_code_span_unattached`). Claude Code labels its
  telemetry beta; names may change between releases.

## Lifecycle events: `POST /inspector/v1/lifecycle`

`Content-Type: application/json`, one event per request:

```json
{
  "version": 1,
  "producer": "example-service",
  "boot": "a-random-boot-id",
  "event_id": "42",
  "sequence": "42",
  "kind": "start",
  "trace_id": "11111111111111111111111111111111",
  "span_id": "2222222222222222",
  "parent_span_id": "3333333333333333",
  "time": "2026-10-30T12:00:00.123456Z",
  "metadata": {"content_policy": "metadata_only", "client_durable": false}
}
```

- `producer`, `boot` and `event_id` match `[A-Za-z0-9_.:-]{1,128}`. `boot` is new for
  each process start. `sequence` is a uint64 as a decimal string, scoped to the boot.
- IDs are lower-case hex OTLP IDs; `parent_span_id` may be empty or absent.
- `time` is RFC3339, fractional seconds optional.
- `kind` is `start` (an operation began), `cancelled` (it was cancelled; an ERROR status
  alone is an error, not a cancellation), `producer` (facts about the process, not an
  operation), or `explanation` (commentary, a reasoning summary, a plan or a decision).
- Duplicate keys, invalid UTF-8, trailing data, nesting deeper than 64 or a bad required
  field rejects the request. Numbers are never converted to floats: parse them exactly.

Reply: `{"version": 1, "receipt_id": "<sha256>", "durable": true}`. An event is
identified by `(source, producer, boot, event_id)`, and a retry must send identical
bytes; it gets the same receipt ID. Two different bodies under one identity are both
kept and shown as a conflict.

The reply also carries `"synced_to_disk"` and the header `Nomi-Synced-To-Disk`
(`true` or `false`): whether the request was on disk when nomi answered. In the default
`batched` durability it is `false`, and the sync follows within about 100 ms. A sender
that deletes its own copy on the answer sends the header `Nomi-Sync: required` on its
writes (`/v1/traces` included); nomi then syncs before answering, in either mode, and
answers 503 if the sync fails. A receiver that predates these headers synced before
every answer.

A start and its ending OTLP span share the trace, span and parent IDs.

### Batches: `POST /inspector/v1/lifecycle/batch`

`{"version": 1, "events": [<event>, ...]}`: 1 to 1024 events, body at most 1 MiB. Each
event is checked as above; one bad event rejects the batch. Each accepted event is stored
exactly as if sent alone (same receipt ID). Reply: `{"version": 1, "receipt_ids": [...],
"durable": true}`, in event order. A receiver that predates batches answers 404; send
events one at a time then.

### Readiness: `GET /inspector/v1/status`

Write-authenticated. Says whether the receiver is up; returns no recorded data.

### Connection check: `POST /inspector/v1/check`

What the SDKs' connection check (`python -m nomi.check`, `npx nomi-check`) sends to
learn whether the write token is accepted, without storing anything. A `POST` with
the write token and an empty body; no query, no `Content-Encoding`, no `Content-Type`
needed.

- With the token: `200` and `{"accepted":true}`, nothing else: no version, home,
  source or counts.
- `Host`, `Origin` and the token are checked as on every route: `403` for a `Host` the
  receiver does not accept or any `Origin` (before the token is read), else `401`
  without the right token. Both answer `request rejected` and close the connection.
- `405` for another method, `415` for a query or `Content-Encoding`, `400` for a body.
- It takes none of the two handler slots (no `429`), is answered while the receiver is
  paused, and never reads or writes the journal: an accepted check does not say
  whether the receiver has room. Refused checks are counted in `rejected_since_start`
  as `check_requests_http_<status>`.

A receiver that predates the check answers `404`, as does a proxy that does not
forward it.

## Model and tool calls from your own code: the `manual/1` profile

To have your own spans read as model calls, tool calls and agent steps (with tokens),
mark them:

- instrumentation scope name exactly `agent-inspector.experimental`;
- a string attribute `inspector.source_json` holding one JSON object (no duplicate keys)
  with `"framework": "manual/1"`;
- `inspector.producer` and `inspector.boot` attributes, matching your lifecycle events.

In that object, `type` is `manual`, `function` (a tool), `response` or `generation` (a
model call) or `agent`. For model calls, `model` is the model that answered on
`response` and the one requested on `generation`; `response_id` lets nomi drop
duplicates, and is shown on the model step as `response_id` (`nomi explain`, `nomi step`,
and the MCP tools `explain_run` and `get_step`); a step sent without one shows no such
field. `usage` takes nonnegative integers: `input_tokens` (or `input`),
`output_tokens` (or `output`), `total_tokens` (or `total`),
`input_tokens_details.cached_tokens` and `output_tokens_details.reasoning_tokens`. Leave
out a counter you don't have: a missing counter is shown as unknown, never as zero.

Retries of the same send reuse their bytes and IDs; a new attempt gets a new span ID.

## The two SDKs

The Python and TypeScript SDKs send the same events, with the same field names and
limits. `sdk/typescript/test/parity.test.mjs` runs one scenario through both against a
real home and compares what was stored; it lists every difference that remains. On the
wire those are:

| | Python SDK | TypeScript SDK |
|---|---|---|
| `sdk_version` (and the OTLP scope version) | its own (1.0.0) | its own (1.0.0). Nothing else on the wire names the SDK's language |
| A failed scope's `error.type` | the class with its module (`anthropic.InternalServerError`) | the class name (`InternalServerError`), or a `DOMException`'s name (`AbortError`) |
| A failed scope's `error.status_code` | not sent on the manual route | the HTTP status the error carries (an integer `status` or `statusCode` from 100 to 599), under either profile |
| The provider client's own retries (`provider_attempts`) | read from the failed request, where the client keeps it | always sent as not reported (`provider_attempts_unavailable`) |
| A streamed call through `anthropic()` or `responses()` | the step ends as succeeded with no reply facts | `reply_not_observed`, and the step has no status |
| `code_location.function` | the enclosing function | the function the call was made from; `<anonymous>` for an arrow callback |

The TypeScript adapters send the events of their Python counterparts where there is one
(`openai-agents/2`, `langchain/1`, `claude-agent-sdk/1`), and add an error's type and
HTTP status under the metadata profile on the LangChain.js route. The Vercel AI SDK and
Mastra routes send the framework's own OTLP spans, read as GenAI spans.

## Errors and retries

| HTTP | Meaning | Retry? |
|---|---|---|
| 200 | Stored and synced to disk | no |
| 400 | Invalid request; nothing from it was stored | no |
| 401 | Wrong or missing write token | no |
| 403 | `Host` isn't the receiver's address, or the request has an `Origin` (browser pages can't write) | no |
| 404 | Unknown path (for example, batches on an older receiver) | no |
| 405 | Not POST | no |
| 413 | Body too large | no |
| 415 | Wrong content type, a query string, or a compressed body | no |
| 429 | Busy (`Retry-After: 1`) | yes |
| 503 | Can't store right now: disk reserve, full journal, I/O error | yes |

OTLP errors come back as a `google.rpc.Status` protobuf with a fixed message. Both SDKs
retry network errors and 429, 502, 503 and 504 with a short backoff, and honour
`Retry-After` up to five seconds. During close, a request answered 429 is sent again
only inside the wait close already had for that attempt: after `Retry-After` when it
fits, else after 50 ms, else not at all (then counted as lost). The TypeScript SDK
keeps one deadline for a whole attempt, where the Python SDK's timeout is per socket
operation.

## What happens to what you send

- Before storing, the receiver masks credential-shaped strings in every request, and
  drops content if the home is set to `-content omit`. See
  [what nomi stores](what-is-stored.md).
- Accepted requests go into the receipt journal, then into the database that the
  viewer, CLI and MCP tools read. A 200 means the request is safely stored, not that it
  was valid agent data or that the work it describes succeeded.
