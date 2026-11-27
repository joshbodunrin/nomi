# Local HTTP API

nomi serves a read-only HTTP API on loopback. The viewer uses it; so can your own
scripts. The CLI (`nomi runs`, `explain`, ...) and the MCP server give the same evidence
in a more convenient shape, so reach for this API only when you need the raw routes.

Nothing here writes: no route ingests, configures, migrates, rebuilds or deletes.

## Connect

With a managed home (`nomi start` running), the simplest client is `nomi inspect`. It
reads the home's private read credential and never prints it:

```sh
nomi inspect -resource /api/v1/status
nomi inspect -resource '/api/v2/sdk/runs?order=desc&limit=20'
```

Any other client sends the read credential (the home's `token` file, never
`write-token`) as a bearer header:

```sh
python3 - <<'PY'
import json, os, urllib.request
token = open(os.path.expanduser("~/.nomi/token")).read().strip()
request = urllib.request.Request("http://127.0.0.1:8765/api/v2/sdk/runs?order=desc",
    headers={"Authorization": "Bearer " + token})
print(json.dumps(json.load(urllib.request.urlopen(request)), indent=2))
PY
```

Without a managed home, `nomi serve -db /absolute/private/state.db` serves one database,
taking its credential from `NOMI_TOKEN` (32 to 256 printable ASCII bytes, no spaces).

- Listener: IPv4 `127.0.0.1` only; default port 8765 (`init -listen` or `serve -listen`
  picks another; `serve -listen 127.0.0.1:0` picks a free one).
- `Host` must equal the bound `127.0.0.1:port`. `Origin` must be absent or exactly
  `http://127.0.0.1:port`. There is no CORS.
- Data routes are GET with no body. Unknown or repeated query keys fail.
- Responses are `application/json`, `Cache-Control: no-store`, `nosniff`, and a CSP that
  allows nothing. Text from your agent is returned as JSON strings, never rendered.
- The server logs its address only: no URLs, headers, payloads or credentials.

## Numbers are strings

Every JSON number in a response is sent as a string holding its exact original digits:
counts, offsets, revisions, timestamps, token counters, and numbers inside recorded
payloads. `9007199254740993` arrives as `"9007199254740993"`. Booleans, nulls and absent
fields are unchanged. Use `BigInt` (or your language's big integers) for integer fields.
Stored data is not changed; only the wire form is.

## Runs from agents (`/api/v2/sdk/`)

This is what the viewer reads: indexed run summaries across every SDK and OpenTelemetry
source in the home. All routes are GET under `/api/v2/sdk/`.

| Route | Query | Result |
|---|---|---|
| `runs` | optional `source`, `outcome`, `has_failed_step`, `workflow`, `service`, `environment`, `project`, `agent`, `repository`, `external_namespace`, `external_kind`, `external_id`, `from`, `to`, `order`, `limit`, `cursor` | One row per run |
| `agents` | optional `source`, `project`, `agent`, `repository`, `from`, `to` | One item per project/agent/repository group: runs, failed runs, first and last start, commits, producers |
| `run` | `source`, `trace` | One run's summary, and `first_received_at` (RFC3339, nomi's clock: the earliest receipt of any of its events) when a receipt is stored |
| `activity` | `source`, `trace`; optional `parent`, `group`, `filter`, `limit`, `cursor` | The run's operations in tree order |
| `operation` | `source`, `trace`, `id` | One operation in detail |
| `groups` | `source`, `trace`; optional `parent`, `limit`, `cursor` | Sibling groups under a parent |
| `sessions` | optional `source`, `namespace`, `project`, `agent`, `repository`, `from`, `to`, `limit`, `cursor` | Declared sessions (conversations) and their run counts |
| `session` | `source`, `namespace`, `session`; optional `project`, `agent`, `repository`, `limit`, `cursor` | One session, with its first page of runs |
| `session-runs` | same as `session` | The session's runs, paged |
| `agent-models` | `project`, `agent`; optional `source`, `repository`, `from`, `to` | One agent's model calls by model: calls, runs, tokens, estimated cost and share of it; and the calls counted by what was stored of their prompt and reply |
| `agent-steps` | same as `agent-models` | One agent's recorded step time by step name and kind: times ran, runs, median, 95th percentile, total, share of leaf step time, errors; and counts of tool calls, declared attempts, effects and decisions |
| `agent-days` | same as `agent-models` | One agent's runs by local day: runs, failed runs, runs with issues, tokens, estimated cost, median and 95th-percentile run duration |

- `trace` is the lower-case 32-hex trace ID. `trace=` (empty) is the bucket for
  receipts with no trace; it is not a run.
- Filters are exact, case-sensitive and combine with AND. `project`, `agent` and
  `repository` match a run's `identity`; `unknown` and `conflicting` select those groups.
  `has_failed_step` is `true` or `false`.
- `from` (inclusive) and `to` (exclusive) are Unix nanoseconds, compared with the run's
  start as the agent recorded it (the agent's clock). Runs with an unknown start match
  neither.
- A step whose wall-clock interval is reversed or shorter than the SDK's monotonic
  duration (by more than 1 s and 1%: the clock was set back) has
  `timing.qualifications` containing `wall_clock_disagrees_with_monotonic_duration`,
  `timing.monotonic_duration_ns`, and `timing.recorded_end_unix_nano` (the end the
  agent's clock gave); its `end_unix_nano` is the start plus the monotonic duration.
- A step whose wall-clock interval is longer than it by as much (the clock moved
  forward, or the machine slept) keeps its recorded endpoints and has
  `wall_clock_longer_than_monotonic_duration` and `timing.monotonic_duration_ns`.
- A run's `end_not_received.basis` is `nomi_not_receiving_after_it_first_received_the_run`
  when the downtime record was matched against its first receipt (nomi's clock), and
  `nomi_not_receiving_after_the_run_started` when no receipt time was known.
- `order=asc` (default) or `order=desc`, by run start; runs with an unknown start come
  last either way.
- Every page has `api_version: "2"`, `inventory_revision`, `items` and `next_cursor`
  (null at the end).

### Agent views

`agent-models`, `agent-steps` and `agent-days` are not paged: each returns every row for
one agent, worked out from the stored runs. The viewer's agent page and the `nomi
by-model`, `by-step` and `by-day` commands (and the MCP tools `usage_by_model`,
`time_by_step` and `runs_by_day`) read these same results.

- `project` and `agent` are required. When one project name is reported by more than one
  repository, add `repository`, or the answer is 409 `agent_ambiguous`; an agent with no
  stored runs is 404.
- Without `from` and `to` they cover every stored run. `covers` says which agent, the
  window, how many runs, `runs_without_summary` (runs of the source not readable yet,
  in no view), `retained_since`: runs that started earlier are no longer stored, and
  `loading`: how many runs in the home are still being read or rebuilt
  (`runs_still_loading`, the status route's `sdk_pending_projections`) or failed to
  load. Those runs are in no figure, so while `complete` is false a total can be lower
  than it will be.
- `agent-models` attributes each model call to the model that answered, or the model
  asked for when that was all it recorded (`calls_by_basis`); calls with neither are
  the `not recorded` row. A call whose end was never recorded counts under the model it
  asked for (basis `no_end_recorded`), with no tokens. `estimated_cost` is `unpriced` for
  a model with no price, never 0. `share_of_estimated_cost` is each priced model's share
  of the estimate, and `unknown` for every model when any model is unpriced or any call
  recorded no tokens, since the whole is then not known. `rule` says how calls are
  counted. `totals.model_call_content` counts the same calls by what is stored of
  their prompt and of their reply: `recorded`, `recorded_truncated_by_size_limit`,
  `omitted_by_size_limit` (with `omission_reasons`), and `not_recorded` by the reason
  stored on the call (for a reply, the route's own reason such as `tool_use_only` or
  `no_reply_event`; `omitted_by_home_policy`; `content_capture_off`; `no_end_recorded`;
  `no_reason_recorded` when the call says nothing), plus
  `calls_with_neither_prompt_nor_reply`. `content_rule` says what each counts.
- `agent-steps` counts leaf steps (no recorded child steps) in `share_of_leaf_step_time`;
  steps that contain others are listed with `contains_other_steps: true` and no share,
  so no time is counted twice. Steps without a recorded start and end are
  `duration_unknown`. `rule` and `percentiles` give the full rules. Rows come by total
  time, most first: steps with no steps inside them, then steps that contain others.
  A step's total includes the steps inside it, so totals overlap. Each row's `own_ms`
  is its time minus the steps directly inside it; own times don't overlap and add up
  to `totals.run_time_ms` (`own_share_of_run_time` is the part), and
  `times_inside_a_tool` counts how often it ran inside a tool call. `calls` is a tree
  of the agent's model and tool calls: the top level is every call not made inside
  another call, and `calls_inside` holds the calls made inside each, at any depth,
  through framework steps. Top-level rows have `share_of_run_time`; inner rows have
  `share_of_call`, a part of the call they ran inside. A call with calls inside it has
  `between_its_calls_ms` (with `pauses_between_its_calls`) and `around_its_calls_ms`:
  its time with no step of its own, not unrecorded time. `totals.outside_calls_ms` is
  run time in no top-level call. `own_rule` and `calls_rule` give the full rules. The
  viewer's agent page shows `calls` ("What your agent called") or every step by
  `own_ms`.
- `agent-steps` also has `counts`: plain counts over the same runs (`covers.runs`, the
  window), no ratios. `tool_calls` counts steps recorded as tool calls by name, with a
  total. `attempts` counts the action attempts the application declared (one per
  action and attempt ID in a run) by the step that declared them and by stored result
  (`completed`, `execution_failed`, `effect_unknown`, `rejected`, `incomplete`,
  `reused`, `conflicting`), with `actions` (distinct action IDs, so attempts above
  actions are retries) and a `total`; a run lists at most 32 attempts, and any beyond
  are counted in `attempts_not_broken_down`. `attempts_unknown_for_tool_calls` lists the
  tool calls that declared no attempt: nomi has no attempt or effect for them, which is
  not zero. `effects` counts the same attempts by declared effect state (`committed`,
  `completed`, `not_applied`, `unknown`, `not_reported`, `conflicting`). `decisions`
  counts declared decision labels, `run_level` (on the run's root step) by label and
  `step_level` by step name and label. When no run in the window declared an attempt,
  `attempts.total` and `effects.by_step` are `unknown` with `unknown_reason`; when no
  run has a nomi SDK scope (`runs_that_could_not_declare`), decisions are `unknown`
  too. `counts_rule` says what each counts.
- These counts live in the agent views because they read every run of one agent in the
  window from stored data, with no paging. The `nomi runs` command (MCP `list_runs`)
  adds a smaller `totals` block over its `runs_considered` runs: runs by outcome and
  run-level decisions by label (`totals.basis` says what each counts). `nomi versions`
  (`compare_versions`) keeps its per-version `results`, which counts runs by their last
  run-level decision.
- `agent-days` lists every day from the first to the last of the window (default: the
  day of `retained_since` to today), in the time zone of the machine nomi runs on
  (`time_zone`). A day with no runs is `no_runs: true` with no figures; a day before
  `retained_since` is `not_retained: true`. A window over 400 days is refused
  (400 `window_too_long`).

## Runs in detail (`/api/v1/sdk/`)

Per-run evidence down to the bytes the receiver accepted. A partition is `source` plus
`trace`.

| Route | Query | Result |
|---|---|---|
| `sources` | `limit`, `cursor` | Source IDs |
| `producers` | `source`; optional `from`, `to` | Each agent process: when it was last heard from and any idle state it declared |
| `runs` | `source`, `limit`, `cursor` | Run and trace IDs with projection state |
| `run` | partition | Identity and counts |
| `activity` | partition, `limit`, `cursor` | Operations with parents, kind and outcome |
| `operation` | partition, `id` | One operation with its observations |
| `observations`, `explanations` | partition, `limit`, `cursor` | Observations; `explanations` keeps only those of kind `explanation` |
| `observation` | partition, `id` | One observation in full: content, usage, timing, provenance |
| `output` | partition, `id`, `offset`, `limit`, `revision` | A large observation as chunks |
| `metrics` | partition | Usage, model and timing per observation |
| `capabilities` | partition | What this route records, and what was omitted, truncated or disabled |
| `diagnostics` | partition, `limit`, `cursor` | Conflicts and excluded usage |
| `evidence-list` | partition, `limit`, `cursor` | Receipt IDs and sizes |
| `evidence` | partition, `id`, `limit`, `cursor` | Where each receipt is stored |
| `raw` | partition, `id`, `offset`, `limit` | The exact accepted request body (protobuf or JSON), base64 chunks |
| `frame` | partition, `id`, `offset`, `limit` | The exact journal frame, base64 chunks |

## Codex sessions (`/api/v1/`)

Sessions read from Codex rollout files ([Codex](codex.md)). A partition is `source` plus
`file`, exactly as `/sources` lists them; `session` and `id` are lower-case 64-hex IDs.

| Route | Query | Result |
|---|---|---|
| `sources` | `limit`, `cursor` | Source and file partitions |
| `sessions` | partition, `limit`, `cursor` | Sessions with completeness and counts |
| `session` | partition, `session` | One session |
| `activity` | partition, `session`, `limit`, `cursor` | Messages, tools, operations and turns in order |
| `entity` | partition, `session`, `id` | One of those in full |
| `observations` | partition, `session`, `limit`, `cursor` | Observations in source order |
| `observation` | partition, `session`, `id` | One observation in full |
| `output` | partition, `session`, `id`, `offset`, `limit`, `revision` | An observation's outputs as chunks |
| `metrics` | partition, `session` | Token usage and model metadata |
| `diagnostics` | partition, `limit`, `cursor` | Parsing and reconstruction problems |
| `evidence-list` | partition, `limit`, `cursor` | Raw record IDs and byte ranges |
| `evidence` | partition, `id` | One raw record's metadata |
| `raw` | partition, `id`, `offset`, `limit` | The record's exact bytes, base64 chunks |

## Home routes (`/api/v1/`)

| Route | Result |
|---|---|
| `health` | Process liveness only; says nothing about storage or imports |
| `status` | Storage readiness, import progress, backlog and counts |
| `pricing` | The price list in use: built-in prices with the home's `pricing.json` over them |
| `operations` | The supervisor note, when the home has one configured |

## Paging and chunks

- Lists default to 50 items, at most 100. Copy the original query unchanged and add
  `cursor=<next_cursor>`. Changing any other parameter with a cursor fails with
  `invalid_cursor`.
- If the data changes between pages, the next page returns 409 `revision_changed` with
  `restart: true`: start again from page one.
- Chunks (`raw`, `frame`, `output`) are up to 64 KiB, with `byte_offset`, `total_bytes`,
  `data_base64` and `next_byte_offset` (null when done). Join the bytes before decoding:
  a chunk can split a UTF-8 character. For `output`, pass the first response's
  `freshness.projection_revision` as `revision` on later chunks.
- A run still being imported returns 409 `projection_pending`; its receipts stay
  readable.

## Errors

The body is `{"api_version": "1", "error": {"code": "..."}}`, with `freshness` when it
applies. Messages never echo request values or storage errors.

| HTTP | Code | What to do |
|---|---|---|
| 400 | `invalid_request`, `invalid_cursor`, `unexpected_body`, `window_too_long` | Fix the query, or restart paging |
| 401 | `unauthorized` | Send the read credential |
| 403 | `host_rejected`, `origin_rejected` | Use `127.0.0.1:port` from a local client |
| 404 | `not_found` | Check the route and partition |
| 405 | `method_not_allowed` | Use GET |
| 409 | `projection_pending`, `projection_failed`, `revision_changed`, `agent_ambiguous` | Retry, check `status`, restart paging, or add `repository` |
| 413 | `read_limit`, `response_limit` | Use a smaller page or chunk |
| 429 | `overloaded` | Retry after a second |
| 408, 504 | `canceled`, `timeout` | Retry |
| 503 | `unsupported_database`, `storage_unavailable` | Check the database with `nomi db-status` |

## Limits

| | Default | Maximum (`serve` flag) |
|---|---|---|
| Requests handled at once | 2 | 8 (`-readers`) |
| Open connections | 32 | fixed |
| Request time | 10 s | 30 s (`-timeout`) |
| Stored document read per request | 16 MiB | 64 MiB (`-max-document-bytes`) |
| Response size | 2 MiB | 8 MiB (`-max-response-bytes`) |

A busy server answers 429 rather than queueing. A detail that would exceed the response
limit fails with 413; read it through its chunk route instead.

## The viewer's sign-in

`nomi browser` opens the viewer signed in, without showing you a credential:

```sh
nomi browser -home "$HOME/.nomi"
nomi browser -home "$HOME/.nomi" -browser Safari    # macOS: pick the browser
```

Add `-url http://127.0.0.1:PORT` if the home listens on another port. Without `-home`, it
takes the read credential from `NOMI_TOKEN`.

It asks the server for a one-use capability that expires in 60 seconds
(`POST /auth/bootstrap`, bearer only) and opens `http://127.0.0.1:port/#CAPABILITY`. The
page removes the fragment from the address bar before doing anything else and exchanges
it (`POST /auth/exchange`) for a session cookie: HttpOnly, SameSite=Strict, host-only,
seven days, held in server memory. The long-lived tokens never reach page code.

- `POST /auth/logout` ends the browser's session. `POST /auth/revoke` (bearer) ends every
  session and capability. Restarting nomi or rotating the read token also ends them.
- At most 16 pending capabilities and 32 sessions; beyond that, 429.
- The cookie is not marked Secure, because the listener is plain HTTP on loopback.
  Other software running as your user is inside this trust boundary, as it already can
  read the token files.
- A browser session can read the data routes above. It cannot write to the receiver or
  ask for a new capability.

Do not copy or share a sign-in link; each one works once.
