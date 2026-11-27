# nomi TypeScript SDK

`runnomi-sdk` 1.0.1 for Node.js 22 and later. Records what your agent does and sends it
to a nomi home: scopes, model calls, tool calls, decisions, effects and the code
version, with the same wire format, limits and guarantees as the
[Python SDK](../python/README.md). No runtime dependencies. Works from ES modules
(`import`) and CommonJS (`require`), with type declarations for both.

The core covers your own agent loop, with any model provider. Five framework adapters
(`runnomi-sdk/integrations/<name>`) are built on it; see [Routes](#routes). Events are
held in memory by default; with [durable delivery](#durable-delivery) they are kept on
disk until nomi says it has them on its own disk.

## Routes

Six ways to attach, each tested on 2026-11-23 on Node 22.13.0 against local fixture
endpoints (no real provider API). An adapter is off, and says so in one line, when the
installed framework is outside its tested range.

| Your agent | Route | Tested range | Node | Notes |
|---|---|---|---|---|
| Your own loop on a provider client (`@anthropic-ai/sdk`, `openai`, any other) | the core, below: `Observer` with `observe`, `anthropic`, `chatCompletions`, `responses`, `modelCall`, `tool` | no gate; helpers tested with `@anthropic-ai/sdk` 1.12.0 and `openai` 6.49.0 and 7.62.0 | 22; run on 22.13.0 only | this page |
| Vercel AI SDK (`ai`) | `runnomi-sdk/integrations/vercel`: `instrument(observer)` and its `exporter(...)`, beside the AI SDK's own spans | `ai` >=7.0.0,<7.0.182 with `@ai-sdk/otel` >=1.0.0,<1.0.182 | 22 (`ai` 7's minimum) | [docs/vercel.md](docs/vercel.md) |
| OpenAI Agents SDK (`@openai/agents`) | `runnomi-sdk/integrations/openai-agents`: `instrument(observer, agents)`, `runHooks(observer, runner)` | `@openai/agents` >=0.20,<0.23 with `openai` >=7.2,<8 | 22 (`openai` 7's minimum) | [docs/openai-agents.md](docs/openai-agents.md) |
| LangChain.js and LangGraph.js | `runnomi-sdk/integrations/langchain`: `instrument(observer, context)` | `@langchain/core` >=1.1.49,<1.6; `@langchain/langgraph` >=1.2.9,<1.8 and `langchain` >=1.3.5,<1.7 when installed | 22; run on 22.13.0 only | [docs/langchain.md](docs/langchain.md) |
| Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`) | `runnomi-sdk/integrations/claude-agent-sdk`: `instrument(observer, options)` (it also switches on Claude Code's own telemetry to this nomi; nothing is set at launch), `observeTool(observer, definition)` | >=0.3.327,<0.3.332 | 22; run on 22.13.0 only | [docs/claude-agent-sdk.md](docs/claude-agent-sdk.md) |
| Mastra (`@mastra/core`) | `runnomi-sdk/integrations/mastra`: `exporterConfig(observer)`, `runOptions(options)`, `within(context, fn)`, with Mastra's own `OtelExporter` | `@mastra/core` >=1.85,<1.86 with `@mastra/otel-exporter` >=1.6,<1.7 | 22.13 (Mastra's minimum) | [docs/mastra.md](docs/mastra.md) |

A coding
agent can do the attaching with the `attach-nomi` skill
([skills/attach-nomi](../../skills/attach-nomi/SKILL.md)).

## Install

The package is not on npm. Install the packed file from the release page into the
application (don't shorten the line to `npm install runnomi-sdk`):

```sh
cd /path/to/your/agent
npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz
```

npm records that address in `package.json` and the lockfile, so another machine or CI
installs the same file.

To build it from a checkout instead (`dist/` is not in the repository):

```sh
cd sdk/typescript
npm ci --ignore-scripts             # the build's own tools; needs the network once
npm run build                       # writes dist/
npm pack                            # writes runnomi-sdk-1.0.1.tgz in this folder
cd /path/to/your/agent
npm install /absolute/path/to/sdk/typescript/runnomi-sdk-1.0.1.tgz
```

Installed that way, npm copies the package into the application's `node_modules` and adds
`"runnomi-sdk": "file:<relative path>/runnomi-sdk-1.0.1.tgz"` to its `package.json` and
lockfile, so another machine or CI needs the file at the same relative place (keeping
a copy of the `.tgz` inside the application's repository is one way). After a change
to the SDK, including pulling a newer checkout: build, pack and install again. A
`dist/` or `.tgz` left in this folder from an earlier build is not updated by a pull
and can be older than `src/`; build and pack again rather than reuse it. To leave
the checkout untouched, copy `package.json`, `package-lock.json`, `tsconfig.json`,
`scripts/`, `src/`, `LICENSE`, `NOTICE` and `README.md` to another folder and run the
same three commands there.

`npx nomi-check` (see [checking the connection](#checking-the-connection)) runs
`dist/cjs/check.js` from the installed package, so it works only in an application
that has this package installed, built from a checkout that has the check. Without
it, npx looks for `nomi-check` on the npm registry, where nomi publishes nothing, and
asks before installing it: decline.

`npm install /absolute/path/to/sdk/typescript` (the folder itself) also works and is
tested: npm then links the folder instead of copying it. Use it when working on the
SDK. The link means the application runs whatever is in this folder's `dist/` at that
moment, and `npm run build` deletes `dist/` before writing it, under any agent that is
running.

Both ways were checked from a clean clone with npm 10.9.2, with ES module and
CommonJS applications (`test/install.test.mjs`). pnpm, yarn and bun were not.

Set up and start a nomi home first ([get started](../../docs/getting-started.md)).

## Use

```ts
import { Observer } from "runnomi-sdk";

class RateLimitWait extends Error {}

const observer = Observer.fromEnv("support-bot", {
  prefix: "SUPPORT_NOMI",          // reads SUPPORT_NOMI_ENABLED, _ENDPOINT, _TOKEN_FILE, ...
  project: "support-desk",
  agent: "triage",
  expected: [RateLimitWait],
});

// One ticket, several steps, Anthropic, a tool with a side effect.
const answer = await observer.observe("handle_ticket", { workflow: "support", group: ticket.id, step: "resolve" }, async () => {
  const reply = await observer.anthropic((args) => client.messages.create(args), {
    model: MODEL, system: SYSTEM, messages, max_tokens: 800,
  });
  const refund = await observer.tool("issue_refund", { arguments: { order: orderId, amount: 20 }, actionId: `refund:${orderId}`, attempt: String(tryNumber) }, async (call) => {
    const done = await payments.refund(orderId, 20);
    call.result(done);
    call.effect("committed", `payments:${done.id}`);
    return done;
  });
  observer.decision("refund_issued", `order ${orderId}`);
  return reply;
});

// Any OpenAI-compatible endpoint.
await observer.chatCompletions((args) => openai.chat.completions.create(args), { model: MODEL, messages }, { provider: "openrouter" });

// Anything else (local models, streaming): record the call yourself.
const text = await observer.modelCall("llama-3-8b", { provider: "ollama", input: prompt }, async (call) => {
  const { text, usage } = await streamAndCollect(prompt);
  call.finish({ output: text, usage });
  return text;
});

await observer.close();              // before the process ends; see "When nomi is down"
```

Every scope method takes the body as its last argument, runs it exactly once and
returns what it returns: a value for a synchronous body, a promise for an async one
(the scope then ends when the promise settles). The body's errors are rethrown
unchanged. Nothing nomi does can throw into, block or slow the body: a failure inside
the SDK loses telemetry, never application work.

### Setting up

`Observer.fromEnv(producer, options)` is the one-call setup. It never throws and
always returns a usable observer; when disabled or misconfigured every call is a
no-op and `observer.setup` and `observer.notes` say why.

| Setting | Meaning |
|---|---|
| `{prefix}_ENABLED=1` | turns it on (default prefix `NOMI`) |
| `{prefix}_ENDPOINT` | the home's receiver: `http://127.0.0.1:<port>` on this machine, or `https://host[:port]` elsewhere |
| `{prefix}_ALLOW_INSECURE_HTTP=1` | allow a plain `http://` endpoint on another host; the write token then crosses the network unencrypted, and the client says so in one stderr line. Not needed for https or loopback |
| `{prefix}_REMOTE=1` | nomi is on another machine behind a loopback endpoint (an SSH tunnel such as `ssh -L`): the remote delivery timing. Changes timing only; prints nothing; only `1` turns it on |
| `{prefix}_TOKEN_FILE` | the home's `write-token` file; or the systemd credential `nomi-write-token` in `$CREDENTIALS_DIRECTORY` |
| `{prefix}_PROFILE` | `dev` or `metadata`; overrides the `profile` option |
| `{prefix}_PROJECT`, `{prefix}_AGENT` | override the `project` and `agent` options |
| `{prefix}_SPOOL_DIR`, `{prefix}_SOURCE` | [durable delivery](#durable-delivery): the spool folder (absolute, mode 0700, this process's own) and the receiver's source name; both or neither |
| `{prefix}_CODE_VERSION`, `{prefix}_CODE_VERSION_FILE`, `{prefix}_CODE_ROOT`, `{prefix}_ROOT_COMMIT` | the code version, where there is no `.git` folder |

Options: `prefix`, `profile`, `project`, `agent`, `credential`, `expected`,
`metadataFilter`, and any client option (`retries`, `requestTimeout`, `maxEventBytes`,
`maxQueueBytes`, `queueSize`, `batchSize`, `captureContent`, `allowInsecureHttp`, `remote`, and the
durable options `delivery`, `spoolDirectory`, `source`, `journalBytes`, `journalRecords`,
`recoveryBatch`, `rotateToken`), which override the profile. Times are in seconds, as in the Python SDK.

`Observer.optional(factory, { enabled })` builds an observer from a function that
returns a `Client` and may throw; `new Client(endpoint, token, producer, options)`
and `Client.fromHome("/absolute/nomi-home", producer)` create the client yourself.
`Client.fromHome` reads the home's `config.json` and `write-token` with the same
checks as the Python SDK: a regular file, not a symbolic link, owned by you and
readable by nobody else.

### The profiles

| | `dev` (default) | `metadata` |
|---|---|---|
| Prompts, replies, tool arguments and results, error messages, decision reasons | recorded, masked and bounded | not recorded |
| Names, models, token counts, statuses, error types, durations, code locations | recorded | recorded |
| Largest event | 32 KiB | 8 KiB |
| Queue | 4096 events, 16 MiB | 4096 events, 4 MiB |

With `dev`, `fromEnv` writes one line at startup saying prompts and replies are
recorded. Captured text is masked for common credential shapes (`sk-`, GitHub, Slack
and AWS keys, bearer tokens, JWTs, private keys, `password=`-style pairs): best
effort, not a secret detector. Long text keeps its start and its end with
`[... N characters not captured ...]` between them, and says so (`state: "truncated"`,
`original_characters`). A framework model call's input that is a list and over a
bound (a later OpenAI Agents turn passes the whole conversation) is kept the same way
as its JSON text and named in `field_limits`, as the Python SDK does; see
[what nomi stores](../../docs/what-is-stored.md#what-can-be-in-it). Values that are
not plain JSON data (class instances, `Date`, `Map`, functions) are never stringified:
the field is marked omitted.

### The API

- `observe(name, options?, fn)`: one scope. `options.metadata` is your own metadata
  (through `metadataFilter`, if you set one; dropped keys are listed as
  `filtered_metadata_keys`). `workflow` names the kind of work, `group` joins scopes
  from separate runs of one item (a ticket, a pull request) into a session, `step`
  names the stage and titles the run. `fn` gets the scope's mutable metadata.
  `signal` is the body's `AbortSignal`, if it has one.
- `modelCall(model, options?, fn)`: one model call with any client. `fn` gets a
  handle; call `finish({ output, reasoning, usage, returnedModel, responseId, status })`
  when the reply is in. Usage accepts OpenAI, Anthropic, Ollama or plain counter
  names; a counter you do not pass is unknown, never zero, and a name nomi does not
  read is listed (`usage_keys_not_read`). `maxOutputTokens` records the cap you asked for.
- `anthropic(call, args, options?)`, `chatCompletions(call, args, options?)`,
  `responses(call, args, options?)`: one call through the official
  `@anthropic-ai/sdk` or `openai` client. `call` is invoked once with `args`, for
  example `(args) => client.messages.create(args)`; the client is neither wrapped nor
  patched and the request is byte for byte what it would be without nomi. `args` can
  be a variable typed with the client's own parameter interface
  (`Anthropic.MessageCreateParamsNonStreaming`,
  `OpenAI.Chat.ChatCompletionCreateParamsNonStreaming`), and the client's return type
  comes back. Arguments written in place that hold a message literal need their type
  said once, because TypeScript otherwise reads `role: "user"` as a string and the
  client's `create` rejects it: `{ ... } satisfies Anthropic.MessageCreateParamsNonStreaming`,
  or `(args: Anthropic.MessageCreateParamsNonStreaming) => client.messages.create(args)`.
  Recorded:
  the requested and returned model, tokens, stop reason, the output cap, the response
  ID. `call` may end in `.withResponse()`: you get the same `{ data, response }` and
  the body is recorded. A stream (`stream: true`) or an unread response
  (`.asResponse()`) is returned untouched, and the step says its reply was not
  observed (no status, no tokens): record a stream with `modelCall()` and `finish()`.
  For `chatCompletions` and `responses`, pass `{ client }` and the provider is
  recorded as `openai` when the client sends to api.openai.com and as the endpoint
  (`host:port`) otherwise; `{ provider: "name" }` names it yourself.
- `tool(name, options?, fn)`: one tool call. `options.arguments` are recorded with the
  `dev` profile; `actionId` names the logical action and `attempt` this try of it, so
  retries are told apart from new actions. On the handle: `result(value)`,
  `effect(state, reference)` (`committed`, `completed`, `not_applied`, `unknown`) and
  `reused(namespace, kind, value)`. An error ends the attempt as `execution_failed`,
  or `effect_unknown` if an unknown effect was declared.
- `decision(outcome, reason?, { kind })`: a short outcome label on the current scope
  (64 characters, 16 per scope) and, with the `dev` profile, the masked reason.
  `kind: "issue"` marks a problem the agent's own process caught; `"result"` (the
  default) is a domain outcome. Neither marks the run failed.
- `expected: [SomeError]` (a setup option): those errors end scopes as `deferred`
  (not failed, with the error's type) and are rethrown unchanged.
- `idle(reason, until?)`: declare that the agent is waiting on purpose
  (`"rate_limited"`, `"no_work"`), with an optional `Date` when it expects to resume.
- `update(values, { scope })`, `declare(callback, { scope })`, `current`, `find(name)`,
  `elapsedNs()`: read and add to open scopes. `explain(category, text, options)`:
  an application-authored plan or decision.
- `diagnostics()`: how it was set up and how delivery is going (counts and the last
  failure's category; never payloads or the token). `close(timeout = 1)`: deliver
  what is queued and stop.
- `declaredSession`, `declaredTrigger`, `declaredLink`, `declaredContext`,
  `declaredAction`, `declaredExternalId`, `declaredRunLink`: explicit declarations
  for `client.operation(name, { session, trigger, runContext, logicalAction,
  externalIds, runRelationships, actionRelationships, workflowName, agentName }, fn)`.
  Each checks its arguments and returns the wire object.
- `setNoticeSink(fn)`: send nomi's own lines to your logger instead of stderr.

Scopes nest by asynchronous context (`AsyncLocalStorage`): a scope opened inside
another, across `await`, `Promise.all`, timers, streams and callbacks, is its child,
and concurrent runs keep their own scopes.

## What is recorded

For every scope: its name, kind (step, model call, tool call), start (sent at once,
so a process killed mid-run leaves a run that is shown as not finished) and end,
duration, status, and on failure the error's type and, where the error carries one,
its HTTP status. A body that throws an abort (`AbortError`, the provider clients'
`APIUserAbortError`, or any error after `options.signal` aborted) is recorded as
cancelled, not as an error.

Every event also says whose run it is: `project`, `agent` (the producer name when
you set none), and the repository as its root commit. The root scope of each run
carries the code version: the git commit and whether the tree had uncommitted
changes, or `{prefix}_CODE_VERSION`, or a release file. Every scope records where it
was opened: file, function and line relative to the code root. When the running code
is compiled or bundled TypeScript the position is resolved through the file's source
map (tested with `tsc`, an esbuild bundle and `tsx`); code outside the root is named
by package or file name, never by absolute path. When a source map is named but
cannot be read, or has no entry for the position, the scope has no location and says
why (`code_location_unavailable`). A source map is read once per file, on the first
scope opened from it; a running file or a map over 32 MB is not read, and scopes
opened from it have no location.

What is stored, where, and how to limit it: [what nomi stores](../../docs/what-is-stored.md).
The wire format: [wire format](../../docs/wire-format.md).

### OpenTelemetry

A framework that writes its own OpenTelemetry spans (the Vercel AI SDK, Claude Code)
joins the nomi scope around it: with `@opentelemetry/api` installed and a tracer
provider registered, a nomi scope is the current OpenTelemetry span (non-recording)
while its body runs, so the framework's spans are its children in the same run; and a
nomi scope opened inside a framework's span takes that span as its parent.
`@opentelemetry/api` is an optional peer: nomi uses your copy and never installs
one. It looks for it where your application would find it (from the working
directory, then from the folder of the program's entry file) before its own
location, so an SDK installed as a link to its folder shares your application's
OpenTelemetry state as a copied one does. Without a registered tracer provider nothing is made current, so no HTTP client
can add a `traceparent` header because of nomi. Your application's own traces are
never re-parented.

## Checking the connection

`npx nomi-check` (the package's `nomi-check` command, `dist/cjs/check.js`) checks, in
the agent's own environment, that an event would reach nomi and be accepted: it reads
the same settings as `Observer.fromEnv` (`{prefix}_ENDPOINT`, `{prefix}_TOKEN_FILE`,
`{prefix}_ALLOW_INSECURE_HTTP`, `{prefix}_REMOTE`, `{prefix}_SPOOL_DIR`,
`{prefix}_SOURCE`), builds the same client and sends up to five empty requests to the receiver's
`POST /inspector/v1/check` over it (the same TLS checks with Node's roots plus
`NODE_EXTRA_CA_CERTS`, timeouts and connection reuse). It prints one `key: value` line
per fact, or one JSON object with `--json`; `--prefix` for another prefix. It stores
no run and no event and never prints the token. Exit code 0 only when an event would
be accepted. It reports `durable: on` when `{prefix}_SPOOL_DIR` and `{prefix}_SOURCE`
are set (`off` with the folder alone), and whether the folder would be usable by the
spool's own rules (including a spool the Python SDK wrote, or one a running process
holds), without creating, locking or writing anything there. Its keys and JSON shape are the Python SDK's
`python -m nomi.check` (`test/check.test.mjs` compares them).
[Where nomi runs](../../docs/where-nomi-runs.md#check-the-connection) shows its
output.

## When nomi is down, hangs or refuses the token

The agent never waits on nomi while it runs. Events are queued in memory within
count and byte bounds and sent in the background; every socket and timer nomi uses
is unreferenced, so nomi never keeps the process alive. While nomi is unreachable
(refused, timed out, or HTTP 429, 502, 503, 504) the batch being sent is held and
retried, backing off from 0.5 to 5 seconds and honouring `Retry-After` up to five
seconds; events that do not fit the queue are dropped and counted.

`await observer.close()` delivers what is queued, within bounds: it stops waiting as
soon as one attempt made during close finds nomi unreachable; when nomi accepts and
never answers, it waits for the attempt in flight about 0.25 s plus 1 s per MB it
sent, never past the request timeout; after an attempt that already timed out it
adds no time. A healthy nomi answers once a request is written to its journal and
syncs to disk in the background (its default durability, `batched`), so it answers well
within the 0.25 s even when other processes sync to disk heavily. A nomi configured to
sync each request before it answers (`nomi configure -durability sync_each_request`),
or a disk too slow for even the write, can answer later; close then gives up waiting
and prints the one line below with `last failure: no answer within close's wait`. Those events are counted, never lost silently.
A remote endpoint (https, or plain http off loopback with `allowInsecureHttp`) gets its
own timing, from the endpoint: close waits 1.0 s plus 1 s per MB in flight,
counted from close for every attempt (at most 2.0 s, about 1.0 s for small batches), the
request timeout is 2.0 s when not set, and one connection is kept and reused while it
has been idle under 5 s; during close, an answer with any 5xx stops the wait, as a
refused connection does. Loopback keeps the values above. When nomi is on another
machine behind a loopback address, as through an SSH tunnel (`ssh -L`), say so with
`remote: true` (or `{prefix}_REMOTE=1` for `fromEnv`; only `1` turns it on): the endpoint
then gets the remote timing too. It changes the timing only: it prints nothing, needs no
insecure setting and allows no other endpoint, and sends the same requests and event
fields (the kept connection sends `Connection: keep-alive` where loopback sends
`Connection: close`, as for any remote endpoint). `deliveryKind(endpoint, { remote,
allowInsecureHttp })` returns `"loopback"` or `"remote"`, the timing an endpoint gets.
The timing was measured through a delay proxy on one machine, not a real network.
If nomi answers `429` during close (its two request slots are busy, as when several
processes close at once), close sends that batch again inside the wait it already had
for that attempt, never past it: after `Retry-After` when that fits, else after a 50 ms
backoff, else not at all. Close never holds longer than its wait above. A batch
still refused is lost and said as below. With five processes closing together, 30
rounds per endpoint kind, 2 of 150 TypeScript processes on loopback still lost a batch
(3 batches given up) and none on a remote endpoint, against 76 and 45 of 150 before;
nothing was lost unsaid. `fromEnv` also closes (with a one-second limit) when the event loop
empties, so a script that simply ends still delivers; `process.exit()` skips that,
so call `await observer.close()` before it.

What was not delivered is lost, is counted (`diagnostics().lost_since_boot`, and
reported to nomi with the next delivered event, so runs can show "N events lost"),
and is said once on stderr:

- `nomi: N events from this process were not delivered (last failure: ...)`
- `nomi: the receiver rejected the write token (HTTP 401) ...` (once per process)
- `nomi: not recording (...)` when `fromEnv` setup fails, for example a missing
  token file

Counts and categories only; never payloads or the token.

## Durable delivery

With `{prefix}_SPOOL_DIR` and `{prefix}_SOURCE` (or `delivery: "durable"`,
`spoolDirectory` and `source` on the client), every event is kept in a private folder
on disk and removed only when nomi's answer says the request is on nomi's disk: an
outage, a dropped connection, a black hole or a restart delays events instead of
losing them. The next process with the same folder sends what is left. Each request
asks the receiver to sync it before answering (`Nomi-Sync: required`); an answer
saying it was not synced (`Nomi-Synced-To-Disk: false`) keeps the copy and sends it
again. Events carry `client_durable: true`. With the settings unset nothing changes:
the same requests, byte for byte, as before durable delivery existed.

The same as the Python SDK:
- **Settings:** `{prefix}_SPOOL_DIR` (an absolute directory, created with mode 0700 if
  its parent exists) and `{prefix}_SOURCE` (the receiver's source name, `[A-Za-z0-9_.:-]`,
  1 to 128); one without the other is `nomi: not recording (...)`.
- **Layout:** `binding.json` (the endpoint, source, producer and the SHA-256 of the
  write token the spool belongs to), `owner.lock`, and one file per event
  `<32 hex>.<state>`: `pending`, then removed; `rejected` (nomi refused it, HTTP 4xx or
  500) and `uncertain` (nomi refused part of it) kept for review; `partial` (a write a
  crash cut short). Each record is Python's frame: `AICJ0001`, a length, a SHA-256, and
  `{"version":1,"signal":...,"payload":<base64>}`.
- **Bounds:** 16 MiB (`journalBytes`, 64 KiB to 256 MiB) and 1024 files
  (`journalRecords`, 1 to 4096), refused and rejected records included. There is no age
  bound in either SDK: a record stays until nomi takes it or someone removes it.
- **Checks:** the folder must be a directory (not a link) owned by you with mode 0700;
  every file a regular file owned by you, mode 0600, one link; any other entry, a
  corrupt record, or a spool past its bounds is refused, never skipped or removed.
  A different endpoint, source, producer or token is refused (`rotateToken: true`
  rebinds to a new token).
- **One process at a time:** a second process (or client) on the same folder is
  refused (`spool already owned`).
- **Recovery:** a new process takes over a dead owner's folder and sends its pending
  events first.
- **Loss:** an event that does not fit is not kept: counted (`not_retained`) and
  reported to nomi with the next delivered event (`coverage_loss.not_retained`), as
  Python does.

**What a `kill -9` can lose.** An event is accepted when the call returns and reaches
the disk a few milliseconds later, on the thread pool (written synchronously at exit,
`process.exit()` included). A process killed with `SIGKILL`, or a crash of Node itself,
within those milliseconds loses that event without a `nomi:` line: the process is gone
before it can say anything, and the spool never saw the event. Python writes the event
before the call returns, so it has no such window. Node's fsync is a full drive flush
on macOS (about 20 ms here), and a synchronous write on the event loop can wait tens of
ms behind one, which would hold the agent on every event.

Different, because of Node or so that the agent is never affected:

| | Python | TypeScript | Why |
|---|---|---|---|
| When the event is on disk | when the call returns (write, fsync, rename, directory fsync on the calling thread) | a moment later: written on the libuv thread pool, one operation at a time; at process exit (`process.exit()` included) what is not yet written is written synchronously | a synchronous write on the event loop can wait behind a drive flush (30 ms seen); a `kill -9` or a crash of Node itself in that moment loses the event, unsaid |
| fsync | `os.fsync` per file and per directory change | files opened `O_DSYNC` (the data reaches the device with the write, as Python's fsync); one directory fsync per batch; the binding's fsync on the thread pool | Node's fsync is `F_FULLFSYNC` on macOS, about 20 ms here against 0.3 ms |
| Lock | `flock` on `owner.lock` | `owner.lock` created by an exclusive `link()`, holding pid and host; a lock whose process is gone is moved aside and taken over; one from another host counts as live | Node has no `flock` |
| A `.tmp` record (cut by a crash) | refused unless `recover_tail=True` | recovered: a whole one is sent, a cut one kept as `partial` and said in one line | the client had already accepted it |
| Close | waits up to its timeout for every event to be sent | delivers what is on disk within exactly the wait close has without a spool (0.25 s for an answer on loopback, 1.0 s remote, plus 1 s per MB; it stops at a refused or unreachable attempt, and makes none after one that timed out), never longer; what is left stays on disk and is said | the agent's exit is held no longer than without a spool; the events left are safe on disk |
| What close says | nothing (loss reports go to nomi) | one line: `nomi: N events from this process are kept in the durable spool (last failure: …); they are sent when a process next starts with this spool.`, plus what nomi refused and what was not kept | what nomi could not see is never silent |
| A disk that fails mid-run | the spool is poisoned; later events are dropped | durable delivery is off for the rest of the process, said once (`nomi: the durable spool could not be written (ENOSPC); …`); events are held in memory and sent as without a spool, and what is not delivered by exit is said | the instruction for a spool that cannot keep its promise: off, and said |
| Record payload bound | `max_event_bytes` | `maxEventBytes` for nomi's own events; a framework's span up to a request's size, as without a spool | spans from the OpenTelemetry route can be larger |
| Recovery CLI | `python -m nomi.recovery status` and `resume` | none; a new client with the same folder sends what is left | |

Each SDK refuses the other's spool, with one line, and leaves its files as they are:
the two lock the folder differently, so neither could see the other holding it.
- `nomi: not recording (setup failed: durable spool: this spool was written by the nomi Python SDK; a TypeScript process cannot use it: give this process its own spool directory)`
- Python: `nomi: not recording (setup failed: durable spool: this spool was written by the nomi TypeScript SDK; a Python process cannot use it: give this process its own spool directory)`

A spool that cannot be used at setup (wrong mode, not writable, owned, a different
binding) is `nomi: not recording (setup failed: durable spool: <reason>)`, as in
Python: you asked for delivery that survives outages, and it would not.

Cost, measured on this machine (`npm run test:timing`, nomi on loopback): with nomi up
about 0.2 s more than without a spool (+0.31 s against +0.13 s at load 3.4; each
request waits for the receiver's sync), within the same limits as delivery without a
spool (one median of +0.49 s, over the 0.45 s limit, was seen at load 8). On a loaded machine the receiver's
sync can come after close's 0.25 s wait; the tail then stays on disk for the next
process, and the line says so. Through a remote link that drops for a second, the
spool kept every event in 60 of 60 runs; close's wait (the same as without a spool)
delivered them all by the end of the run in 9 of 60, and the next process sent the
rest. A `process.exit()` right after queuing events writes them
at exit: +40 ms for 20 events, +90 ms for 100 (spool set-up included), against the same
process without a spool (2026-11-26, load 6).

## Tests

```sh
npm ci --ignore-scripts
npm test                 # build, type-check, then every test file
npm run test:timing      # the added-time check; run it alone on an idle machine
```

The tests are offline: local fixture servers, temporary folders, a test token, no
model provider. The ones that send to a real receiver use the installed programs: set
`NOMI_RECEIVER` and `NOMI_BIN` to the paths of `nomi-receiver` and `nomi`; without
them they are skipped. The comparisons with the Python SDK use `NOMI_PYTHON`, a Python
with the Python SDK installed; without it they are skipped.

- `test/parity.test.mjs` runs equivalent scripts through both SDKs against a real
  home and compares what was stored; it lists every field it normalises and every
  difference that remains, each with its reason.
- `test/never-affects.test.mjs` runs a small agent with nomi up, down, hanging,
  answering 500, refusing the token and unable to queue, and compares it with the
  same agent without nomi; with durable delivery also with a reset connection, a black
  hole, a full disk and an unwritable spool folder.
- `test/durable.test.mjs`: the spool, its bounds and checks, exit and crash recovery,
  and each SDK refusing the other's spool.
- `test/failures.test.mjs` checks what a home stores for each way a run can fail.

## Differences from the Python SDK

The names, concepts, wire format, limits and wording are the Python SDK's. Where the
two differ:

| | Python | TypeScript | Why |
|---|---|---|---|
| Scopes | context managers (`with observer.observe(...)`) | functions that take the body (`observer.observe(..., fn)`) and return its result | JavaScript has no `with`; a callback is the one form that works for sync and async bodies and keeps the scope's context across `await` |
| A promise returned by a scope | not applicable | a new promise that settles exactly as the body's does | the scope must end when the body does; a provider client's own promise methods (`.withResponse()`) are called inside `call`, not on the helper's result |
| Names | `snake_case` | `camelCase` for functions and options; wire objects (`declared*` results, metadata) keep the wire's `snake_case` | each language's convention |
| Delivery | a daemon thread | the event loop, with unreferenced sockets and timers | Node has one thread; delivery moves only when the event loop turns, so a long synchronous stretch delays it |
| When events are sent | as they are queued | after the current turn of the event loop, so events queued together travel in one request | nothing is sent from inside the application's call |
| `flush()`, `close()` | block and return a bool | return a promise of a bool; await them | no blocking I/O in Node |
| Timeouts out of range | `ValueError` | clamped to 0 to 300 seconds | `close()` must not throw into the agent |
| At exit | `atexit`: `close(timeout=1)` on normal exit, `sys.exit()` and after an unhandled exception | `beforeExit`: `close(1)` when the event loop empties; not on `process.exit()`, an uncaught exception or a signal | Node cannot wait for a network reply in an exit handler |
| Durable delivery | `{prefix}_SPOOL_DIR` and `{prefix}_SOURCE`; the event is on disk when the call returns | the same settings, layout, bounds and checks; the event is accepted at once and written a moment later, off the event loop (see [Durable delivery](#durable-delivery) for each difference) | Node's fsync is a full drive flush on macOS (about 20 ms), and a synchronous write on the event loop can wait tens of ms behind one |
| nomi's own lines | the `nomi` logger | stderr, or the function given to `setNoticeSink()` | no standard logger in Node |
| Request timeout | per socket operation | one deadline for the whole attempt | simpler, and never longer |
| Old `AGENT_INSPECTOR_*` names | found and said once | not looked for | there are no TypeScript users of the old names |
| After `fork` | clients refuse to work (`fork_invalid`) | not applicable (`fork_invalid` is always false) | Node does not fork a running process; in a worker thread, create the observer in that thread |
| `build_modules`, `diagnostics()["build"]` | path and hash of named modules | not provided (`build` is `{}`) | a bundled or compiled module has no stable file of its own to hash |
| Provider helpers: `call` | the bound method (`client.messages.create`) | a function that takes the arguments (`(args) => client.messages.create(args)`) | a JavaScript method passed alone loses its client |
| Provider endpoint (`provider_endpoint`) | read from the bound method's client | read from `options.client`, when passed | the client cannot be reached from a function |
| The client's own retries (`provider_attempts`) | read from `x-stainless-retry-count` on a failed call or a `with_raw_response` result | always recorded as not reported | the JavaScript clients keep no request on an error or a `.withResponse()` result, and reading it would mean patching the client |
| Raw responses | `with_raw_response.create` | `.withResponse()`; `.asResponse()` is returned unread and the step says so (`RAW_RESPONSE_NOT_OBSERVED`) | the JavaScript clients' equivalents |
| Streams through `anthropic()` and `responses()` | the step ends as succeeded with no reply facts | the step says the reply was not observed and has no status, as `chat_completions()` does in both | a reply nomi did not see is not recorded as a success |
| Error type | module and class (`anthropic.InternalServerError`) | the class name (`InternalServerError`), or a `DOMException`'s name (`AbortError`) | JavaScript classes carry no module name |
| Error HTTP status | not recorded on the manual route | `status_code`, when the error has an integer `status` or `statusCode` | the provider clients put it on the error, and it is not content |
| Cancellation | `asyncio.CancelledError`, `KeyboardInterrupt`, or `status = "cancelled"` | an abort error (`AbortError`, `APIUserAbortError`, `ABORT_ERR`), an error after `options.signal` aborted, or `status = "cancelled"`; a `TimeoutError` is an error | JavaScript's cancellation is `AbortSignal` |
| Code location: which frame | the first frame outside the SDK | the caller of the SDK function, found by position on the stack, not by file | the SDK may be bundled into the application's own file |
| Code location: `function` | the enclosing function | the function the call was made from: `<anonymous>` for an arrow callback, a minified name in a minified bundle | all that the stack gives |
| Code location: compiled code | not applicable | resolved through source maps; `code_location_unavailable` when a map is named and cannot be used; a generated file with no map is located where it ran | TypeScript runs as generated JavaScript |
| Code outside the root | the module's name | the package name under `node_modules`, else the file's name | no module names in JavaScript |
| `function_location` (a tool function's own position, for adapters) | file, function and first line | not provided | a JavaScript function does not expose where it was defined |
| Times | microseconds, no fraction when zero | the same format; microseconds from the monotonic clock anchored to the wall clock | `Date` has milliseconds only |
| Token counts | any integer below 2^63 | a safe integer (below 2^53) or a `bigint` | JavaScript numbers |
| Values that are not JSON | refused by the encoder | the same; also an `undefined` property is left out, and `NaN` and `Infinity` are refused | JavaScript's extra values |
| Masking patterns | Unicode word boundaries | ASCII word boundaries | regular expression engines; the patterns are otherwise the same |
| Invalid arguments to `declared_*` helpers and `Client` | `ValueError` | `RangeError` | each language's convention; `Observer.fromEnv`, `Observer.optional` and every `Observer` method never throw in either |
| `integrations/explanations` (OpenAI Agents response items) | in the core package | not in the core; `wireId()` is exported for the adapter | it reads the OpenAI Agents SDK's own objects |
| The OTLP exporter's failure lines | held back while every exporter sends to this nomi | nothing to hold back; an adapter reports a failed export with `client.spanExportFailed()` | the JavaScript exporter logs nothing unless the application installs a diagnostics logger |
| Which exporter sends to this nomi (`batched_telemetry`) | read from the tracer provider's exporters | read from `OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, then best effort from the provider | the JavaScript exporters document no way to read their URL |
| OTLP request encoding | `opentelemetry-proto` | a small encoder for the fields nomi sends | no runtime dependencies |
| Scope state | module-level context variables | one per process, kept on `globalThis` under a registered symbol | a process can hold the package twice (a duplicate install, a bundle beside an external copy); both must see the same open scopes |

Node 22 is the declared minimum (`engines`). The suite has been run on Node 22.13.0
only: no earlier 22 release and no later Node release was run. The package is still
compiled against Node 20's type definitions (`@types/node` 20), but it was never run
on Node 20 and does not support it.

## Licence

Apache License 2.0 ([LICENSE](LICENSE)). Copyright 2026 Joshua Bodunrin. The nomi binary
is under a different licence; see [LICENSING.md](../../LICENSING.md).
