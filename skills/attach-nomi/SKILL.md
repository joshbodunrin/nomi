---
name: attach-nomi
description: Instrument existing agent application code with nomi hooks by identifying framework or custom-runtime boundaries and preserving application behavior. Use an application-supplied client or configuration boundary; receiver provisioning, networking, and deployment are outside scope.
---

# Attach nomi

Attach an observer to the user's existing execution path. Keep agent definitions,
model calls, tool dispatch, scheduler, retries and outputs under application control.
Support is established by code and tests, not this skill's name.

## Scope

The primary deliverable is code instrumentation, not a telemetry connection. Accept
an application-supplied nomi client or its existing client factory/configuration
boundary. If none exists, expose a minimal optional injection point and document the
client the caller must supply. Do not make a missing receiver a blocker.

In scope, after the user's yes: writing the non-secret connection settings and
running the SDK's connection check ([below](#where-the-agent-and-nomi-run)). Out of
scope: provisioning receivers or homes, creating, reading or copying credentials,
starting tunnels, proxies or services, changing anything on another machine, running
the agent, deploying, and registering an MCP server or writing `.mcp.json`.

**Never read the values in the app's `.env` or any other secrets file** (`.env.*`
except committed examples, `*.pem`, credential JSON, `secrets.*`). Do not open it with a
file-reading tool, `cat`, `head`, `grep` for a value, or a masking pipe: a value read
once is in your context and your transcript. To see what is set, list the variable
names only:

```sh
sed -n 's/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}\([A-Za-z_][A-Za-z0-9_]*\)=.*/\2/p' .env
```

To add settings, append lines; never rewrite or edit the file in place:

```sh
[ -n "$(tail -c1 .env 2>/dev/null)" ] && echo >> .env
printf '%s\n' 'NOMI_ENABLED=1' 'NOMI_ENDPOINT=http://127.0.0.1:4320' 'NOMI_TOKEN_FILE=/absolute/home/write-token' >> .env
```

If a name you would add is already listed, do not append it again: tell the user which
name is there and that its value was not read.

## Locate the actual execution path

Locate nomi's files and the target application; read their applicable instructions.
nomi's files are, in this order: the folder `install.sh` keeps,
`~/.local/share/nomi/current/` (or `current/` under `NOMI_DOWNLOAD_DIR`); a checkout of
the nomi repository, which for a skill still inside one is two directories above this
folder; for TypeScript, the installed package's own `node_modules/runnomi-sdk/README.md`.
Use the first that exists and do not search the user's disk for others. With none of
them, work from this skill's [routes](references/routes.md) and say so. Read
`sdk/python/README.md` there (including what each adapter records) for Python
integrations, then only the relevant adapter documentation. For a TypeScript or
JavaScript application read `sdk/typescript/README.md`, then only its route's section
in [routes](references/routes.md).

Inspect dependency manifests/lockfiles, launch entry points, process boundaries,
and client initialization. The manifest names the language (`pyproject.toml` or
`requirements*.txt`: Python; `package.json`: TypeScript or JavaScript), and the lockfile
or the installed package's own `package.json` names the exact framework version; a
range in the manifest does not. Distinguish local development from the code actually
running elsewhere. Do not print environments, credentials or private prompts.

Identify who owns the loop: a framework Runner, a CLI subprocess, or application
code that calls models, dispatches tools, persists results and decides to continue.
A custom loop around a provider API is an agent runtime, not automatically an
OpenAI Agents SDK application. Hybrid applications may need more than one hook.

Use [integration routes](references/routes.md) to select an evidenced route.
Record language, package versions, the Node or Python version, runtime owner, intended
hooks and missing coverage. Before the user's yes, read the framework's installed
version (the lockfile, or the installed package's own metadata) and compare it with
the route's tested range in [routes](references/routes.md); that needs nothing
installed. The route's support check (`vercelSupport()`, `openai_agents_support()`
and so on) needs the SDK in the application's environment, and installing it changes
that environment: ask first. Put the install line in the one question message, and
install only after the yes (a dry run that installs nothing is fine before it). Then
run the support check, before editing any code, and report what it returned.
Resolve everything the repository shows; only what it cannot show goes into the one
question message ([below](#where-the-agent-and-nomi-run)).

## Attach minimally

Follow [the shared instrumentation and verification contract](references/setup.md).
Use the language SDK for emission/delivery and the framework adapter for automatic
capture. Wire hooks to the caller-supplied client; do not configure its transport.
Where the framework sends its own telemetry (Claude Agent SDK, Pydantic AI, Google
ADK, Vercel AI SDK), the route's SDK call sets that telemetry up from the observer:
the attach leaves nothing for the user to set by hand and no launch line.
This skill does not substitute for a missing adapter. Never silently downgrade dependencies to match a tested range.

For custom loops, read the custom-runtime guidance for the language:
[Python](references/custom-python.md) or [TypeScript](references/custom-typescript.md).
Instrument shared assignment/model/tool boundaries once rather than every role or
business tool. Preserve return values, exceptions, cancellation and existing retries.
Avoid duplicate instrumentation when native hooks already cover an operation.
For custom runtimes use `Observer.from_env` (Python) or `Observer.fromEnv` (TypeScript)
at an existing startup owner and pass the observer through existing
runtime/service/request objects.
It always returns a usable observer: disabled or misconfigured setups do nothing and
say why in `setup` and `notes`, so call sites need no `None` or `null` checks,
`nullcontext` branches or try/except wrappers. Do not introduce a process-global client, application
telemetry module, exporter, decorator library or context-management subsystem. Put
concise authoritative mappings beside the execution code that owns those facts.
Missing SDK capabilities must be reported or implemented in nomi, never
reconstructed as application machinery.

### Python applications

- **Installing.** `nomi-sdk` 1.0.1 is not on the Python package index. Install the
  release's wheel with the application's own package manager, with the extra for its
  framework where the route has one (`openai-agents`, `langchain`, `claude-agent-sdk`):
  `pip install "nomi-sdk[langchain] @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"`,
  or the same `name @ address` line in `requirements.txt` or the project's dependency
  list. Never `pip install nomi-sdk` alone: what the index holds under that name is
  not this release. A nomi download already on the machine holds the same wheel
  (`~/.local/share/nomi/current/`); tell the user that a path to it
  works only on that machine.
- **Versions.** The SDKs and the program are numbered apart: an SDK 1.0.x works with
  a nomi 1.0.x, whatever the last number of each. SDK 1.0.1 beside nomi 1.0.3 is
  right, not a mistake; say so if the user asks.

### TypeScript and JavaScript applications

The concepts, names and guarantees are the Python SDK's; the forms differ. Everything
below is in `sdk/typescript/README.md`, which also lists every difference from Python.

- **Installing.** `runnomi-sdk` 1.0.1 is not on npm (and, as in Python, an SDK 1.0.x
  works with a nomi 1.0.x). In the application:
  `npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`
  (never `npm install runnomi-sdk` or `nomi-sdk`: those names on npm are not nomi's).
  npm records that address in `package.json` and the lockfile, so another machine or
  CI installs the same file. Only when the user works from a checkout of nomi and
  wants its build: `dist/` is not in the
  repository. A `sdk/typescript/runnomi-sdk-1.0.1.tgz` or `dist/` already in the nomi
  checkout is from an earlier build and can be older than `src/`: use the `.tgz` only
  when `tar -tzf sdk/typescript/runnomi-sdk-1.0.1.tgz package/dist/cjs/check.js` lists the
  file and `find sdk/typescript/src -newer sdk/typescript/runnomi-sdk-1.0.1.tgz` prints
  nothing. Otherwise make it: `cd
  sdk/typescript && npm ci --ignore-scripts && npm run build && npm pack` (the network
  once, for the build's own tools; it writes `dist/` and the `.tgz`). Don't build in a
  checkout whose `dist/` other agents may be running from, or that must stay
  untouched: a build deletes `dist/` first. Then copy `package.json`,
  `package-lock.json`, `tsconfig.json`, `scripts/`, `src/`, `LICENSE`, `NOTICE` and
  `README.md` to a scratch folder and run the same commands there. Then in
  the application: `npm install /absolute/path/to/sdk/typescript/runnomi-sdk-1.0.1.tgz`.
  npm copies the package into the application's `node_modules` and adds a `file:`
  dependency with a relative path to the `.tgz` to `package.json` and the lockfile:
  tell the user, because another machine or CI needs that file at the same relative
  place. It has no runtime dependencies, so nothing else is installed. Installing the
  folder itself (`npm install /absolute/path/to/sdk/typescript`) also works and is
  tested, but it is a link: the application then runs whatever that folder's `dist/`
  holds at the moment. Checked with npm only; pnpm, yarn and bun were not. Never add
  it by editing the lockfile by hand, and never downgrade or upgrade the
  application's other packages while doing it.
- **The support check.** With the SDK installed (after the user's yes), from the application's folder:
  `node -e 'console.log(require("runnomi-sdk/integrations/<name>").<name>Support())'`
  (`vercelSupport`, `openaiAgentsSupport`, `langchainSupport`, `claudeAgentSdkSupport`,
  `mastraSupport`). It reads `package.json` files only and loads no framework. It
  prints the installed versions, the supported ranges and `supported`. A gated package
  shown as `null` is not installed: on the Vercel and Mastra routes that is the
  route's own package (`@ai-sdk/otel`; `@mastra/otel-exporter`), which the attach adds,
  so judge the range by the framework's version (`ai`; `@mastra/core`) and check again
  after adding it. `supported: false` for a version outside the range is a gap to
  report, not something to fix by changing versions.
- **Node.** The package declares Node 22 or later, and its tests ran on Node 22.13.0
  only. `openai` 7 (so the OpenAI Agents route, and a LangChain application on
  `@langchain/openai` 1.8.5) and `ai` 7 need Node 22 themselves; Mastra needs 22.13. Check `node --version` and the
  application's `engines`, and report a mismatch rather than changing either.
- **ES modules and CommonJS.** Both work, with type declarations for both:
  `import { Observer } from "runnomi-sdk"` or `const { Observer } = require("runnomi-sdk")`,
  and `runnomi-sdk/integrations/<name>` for an adapter. Use the module system the
  application already uses. An adapter that takes a framework module
  (`instrument(observer, agents)`, `instrument(observer, context)`) is given the module
  the application itself imports. The LangChain.js adapter was not run from a CommonJS
  application.
- **Scopes take the body as a function.** Where Python has `with observer.observe(...):`,
  TypeScript has `observer.observe(name, options, fn)`: `fn` is the existing code, it
  runs exactly once, and the scope returns what it returns (a promise for an async
  body, which settles as the body's does) and rethrows what it throws, unchanged. Move
  the existing statements into the function without changing them, keep every `await`,
  and return from the function what the surrounding code used. A `break`, `continue`
  or early `return` that was inside the wrapped statements now leaves only the
  function: carry that decision out through the scope's return value
  ([custom TypeScript runtimes](references/custom-typescript.md) shows how). If that
  cannot be done without restructuring, wrap a larger or smaller unit instead.
- **Names are camelCase**: `fromEnv`, `modelCall`, `chatCompletions`, `actionId`,
  `maxOutputTokens`. Options are one object, not keyword arguments. Metadata keys and
  what `declared*` helpers return keep the wire's snake_case.
- **Provider helpers take a function**: `observer.anthropic((args) =>
  client.messages.create(args), args)`. A bare `client.messages.create` loses its
  client. `args` can be the variable the application already has, typed with the
  client's own parameter interface (`Anthropic.MessageCreateParamsNonStreaming`): the
  client's return type comes back. Arguments written in place that hold a message
  literal need their type said once (`{ ... } satisfies
  Anthropic.MessageCreateParamsNonStreaming`, or annotate the function's parameter),
  because TypeScript otherwise reads `role: "user"` as a string (checked with
  TypeScript 5.9.3 and 7.0.2, `@anthropic-ai/sdk` 1.12.0 and `openai` 6.49.0).
- **Ending the process.** `Observer.fromEnv` delivers what is queued when the event
  loop empties, within one second. `process.exit()`, an uncaught exception and a signal
  skip that: where the application ends on purpose, add `await observer.close()` before
  it, in the application's existing shutdown path. A long-running server needs nothing
  until it shuts down. `close()` never throws and never rejects.
- **Cancellation is `AbortSignal`.** Pass the run's signal to the scope
  (`{ signal }`): an error thrown after it aborted ends the scope as cancelled, not
  failed.
- **Durable delivery** uses Python's settings: `{prefix}_SPOOL_DIR` (an absolute 0700
  folder of this process's own) and `{prefix}_SOURCE`. Each SDK refuses a spool the
  other wrote, so a Python and a Node process never share one folder. Node writes the
  spool off the event loop and at exit; a `kill -9` within a few milliseconds of an
  event can lose that event (the TypeScript README's "Durable delivery" says what else
  differs).
- **nomi's own lines** go to stderr (`nomi: ...`), or to the function given to
  `setNoticeSink` if the application wants them in its logger. Don't add one unasked.
- **Type checking and tests.** Run the application's own type check and tests before
  and after, as they normally run (see [Verify and hand off](#verify-and-hand-off),
  which also says what to do when it has neither).
  The package's declarations were checked with TypeScript 5.9.3; if
  the application's compiler rejects them, report the error instead of loosening the
  application's compiler settings. A test runner that sets `NODE_ENV=test` (vitest
  does) turns the OpenAI Agents SDK's own tracing off, so that adapter records nothing
  there.

### Name the project and agent

One home can hold many agents, from one project or several, so every run says whose
it is. Set this once, in committed code, so it travels with the repository:

```python
observer = Observer.from_env("<producer>", project="<project>", agent="<agent>", prefix=...)
```

```ts
const observer = Observer.fromEnv("<producer>", { project: "<project>", agent: "<agent>", prefix: "..." });
```

- **Project** is this codebase: one repository. Use the name the repository already
  goes by (its package or folder name) and tell the user what you chose. Without one,
  the runs' project is unknown and the debug skill cannot confirm them.
- **Agent** is the agent inside the project that this process runs. One agent per
  process: if the app already passes a producer name that names the agent, `agent` can
  repeat it; left out, the producer name is used and recorded as such. A process that
  runs two agents creates two observers.
- Names are plain identifiers (letters, digits, `_ . : -`, up to 128); `unknown` and
  `conflicting` are reserved. `{prefix}_PROJECT` and `{prefix}_AGENT` override them,
  for a deploy that runs the same code as another agent; don't add them otherwise.
- The repository is recorded automatically as its root commit (`git rev-list
  --max-parents=0 HEAD`), the same in every clone, so two codebases reporting under one
  name are still told apart. Without `.git` (or in a shallow clone) it is unknown unless
  the deploy sets `{prefix}_ROOT_COMMIT` or puts `root_commit` in the release file.
- Spans-only routes (no nomi SDK in the process) carry the identity as resource
  attributes the user sets; see [routes](references/routes.md#identity-on-every-route).
  The Claude Agent SDK adapters pass it to the Claude Code program themselves. In
  TypeScript the Mastra adapter gives it to Mastra's exporter, and the Vercel adapter
  offers it (`tracing.resourceAttributes()`) for the application's `NodeSDK`.

**Which home.** Don't ask. On the same machine, find the home whose receiver answers
the agent's address. The receiver's address is `sdk.listen` in the home's
`config.json` (`<home>/config.json`; what `nomi configure -receiver-listen` was
given). `nomi doctor` does not print it. The default home is `~/.nomi`; read only its
`config.json`, never its token files. Ask only if no home or more than one matches. For another machine, the address and the token file
path are enough.

**Attaching to a home that already holds other agents.** Read what it holds first:
`nomi agents -home <home>` (or `list_agents`). Choose a project name no other
repository uses there: if the name is listed with a different repository, pick another
and tell the user. Use that home's receiver, token and source as they are; nothing in
the home changes for a new agent.

**How long the home keeps runs.** Once the home is known, read its setting with
`nomi doctor -home <home>` (`receiver.retention.days`; 0 keeps everything)
and tell the user in a sentence: runs older than that many days are deleted, and
`nomi configure -home <home> -retention-days <N>` (0 keeps everything)
changes it at the next start. If the home already holds other agents, say the setting
applies to every agent in it. Don't change it yourself.

### What only the application can declare

Find these seven things in the code before writing hooks; where the code leaves one
open, put your choice in the plan of the question message. Everything else — setup,
sizing, redaction, fail-safety, grouping mechanics — is the SDK's job.

1. **Boundaries.** The unit of work a person would debug (a ticket, a pull request,
   a conversation turn, a pipeline stage) and the model and tool calls inside it: one
   `observe` per unit with `step=`, the matching model helper per call
   (`responses`, `anthropic`, `chat_completions`, or `model_call` for anything else),
   and `tool(...)` per tool call, with `action_id`/`attempt` and `effect` where the
   tool changes something outside the agent. The provider helpers record the
   requested output cap from the call's own arguments; with `model_call`, pass
   `max_output_tokens=<cap>` so a reply that hits its limit can be checked against it.
2. **Grouping key.** The ID that joins separate runs of one piece of work, passed as
   `observe(..., workflow="<kind of work>", group=<id>)`. Steps run on separate ticks
   or processes otherwise appear as unrelated runs.
3. **Decisions.** Where code (not a model) decides what happens next, and the outcome
   labels. From the code, tell *issues* the agent's own process caught
   (`observer.decision("validator_rejected_draft", reason, kind="issue")`) and which
   are *results* (`observer.decision("refund_declined", reason)`). Neither is a
   failure: a negative result is a successful run. Never put decisions in filtered
   metadata; filters drop values they don't accept.
4. **Expected exceptions.** Exceptions that mean "not now" (budget wait, pause,
   rate-limit hold): `from_env(..., expected=(Wait,))`, so they are deferred, not failed.
5. **Content and delivery.** Don't ask. Use the default profile (`dev`: prompts,
   replies and error messages, redacted and bounded) and say so in the question
   message, with the one setting that changes it: `{prefix}_PROFILE=metadata`. Keep
   the default async delivery (held in memory through a short outage; longer
   outages lose events, counted and shown). In the hand-off, mention durable delivery
   (kept on disk across long outages and restarts) and its two settings,
   `{prefix}_SPOOL_DIR` and `{prefix}_SOURCE`. When content must not be stored at all,
   the home's owner can run `nomi configure -content omit`; tell the user, don't run it.
6. **Intentional waits.** Where the process waits on purpose between units of work
   (rate limit, daily quota, nothing to do), call
   `observer.idle("daily_quota", until=resume_at)` when the wait begins and again on
   each check while it lasts (each call is one event, so not in a tight loop).
   Otherwise a waiting agent and a hung one look the same, and nomi reports the
   state as unknown. This differs from point 4: an expected exception ends a scope
   early as deferred; `idle` declares the process waiting between scopes.

7. **The application's own retries.** Follow each call that changes something outside
   the agent (a payment, a refund, an email, a write) down to where the request is
   sent. If the application's own code can send it more than once (a retry loop, a
   retry decorator, a helper with attempts or backoff), put the `tool(...)` there, one
   per attempt: the same `action_id` for every attempt of one action, `attempt` counted
   by the loop, `call.effect("committed", reference)` when the other system confirmed
   it, and `call.effect("unknown", reference)` before re-raising when the attempt ended
   without an answer (a timeout, a dropped connection), because the request may have
   been applied. A helper shared by reads and writes gets this once, with effects on the
   writes only. Never write a fixed `attempt="1"` around a call that can retry inside
   it: nomi would then record one attempt that committed once, whatever was sent.
   Retries inside a library the application doesn't own stay unrecorded; say so in the
   hand-off.

The same declarations in TypeScript (the meaning of each is as above):

| | Python | TypeScript |
| --- | --- | --- |
| Unit of work | `with observer.observe(name, workflow=, group=, step=):` | `observer.observe(name, { workflow, group, step }, fn)` |
| Model call | `observer.anthropic(client.messages.create, args)`, `responses`, `chat_completions`; `with observer.model_call(model, max_output_tokens=cap) as call: ... call.finish(text, usage=...)` | `observer.anthropic((args) => client.messages.create(args), args)`, `responses`, `chatCompletions`; `observer.modelCall(model, { maxOutputTokens: cap }, (call) => { ...; call.finish({ output, usage }); return ... })` |
| Tool call | `with observer.tool(name, arguments, action_id=, attempt=) as call:` with `call.result(...)`, `call.effect(state, reference)` | `observer.tool(name, { arguments, actionId, attempt }, (call) => { ... })` with `call.result(...)`, `call.effect(state, reference)` |
| Decision | `observer.decision(outcome, reason, kind="issue")` | `observer.decision(outcome, reason, { kind: "issue" })` |
| Expected exceptions | `from_env(..., expected=(Wait,))` | `fromEnv(..., { expected: [Wait] })` (error classes) |
| Content | `profile="dev"` or `"metadata"`; `{prefix}_PROFILE` overrides | `{ profile: "dev" }` or `"metadata"`; `{prefix}_PROFILE` overrides |
| Durable delivery | `{prefix}_SPOOL_DIR` and `{prefix}_SOURCE` | the same settings; a spool folder per SDK |
| Intentional wait | `observer.idle("daily_quota", until=resume_at)` | `observer.idle("daily_quota", resumeAt)` (a `Date`) |

### Where the agent and nomi run

The settings are the same in both languages and need two facts:

1. **Where the agent runs.** Read the repository first: Dockerfile, Compose file,
   deployment or serverless configuration (Procfile, `fly.toml`, `render.yaml`,
   Kubernetes manifests, `serverless.yml`, `vercel.json`/`netlify.toml`,
   `wrangler.toml`, a GitHub Actions deploy job and the like). When the repository
   shows the agent runs somewhere else, never fall back to same-machine settings.
2. **The address the agent uses to reach nomi**, or "the same machine". Without it,
   write no endpoint and say which fact is missing.

**One question message.** Before asking anything, say in one line what the repository
shows about where the agent runs (or "found no Dockerfile, Compose, deploy or
serverless configuration"). Then send one message holding the place questions the
repository could not answer, and the whole plan for a single yes: the SDK install
line (nothing is installed before the yes), the settings and
where they go, any code change the deploy needs (for example a Dockerfile `COPY` line
for the SDK package), the content profile line (declarations, point 5), anything
chosen for declarations the code left open, the debug-path registration, and that it
will run the connection check. Don't ask about the content profile, durable delivery,
which home, link speed, the number of machines, the proxy or its certificate. For
any answer but the same machine, set `{prefix}_REMOTE=1`. For a place nomi does not
support (serverless and edge functions, someone else's CI runners, a sandbox with no
outgoing connections), say so and attach the code without connection settings. The
endpoint, home line and CA variable for each place are in
[where it runs](references/where-it-runs.md); follow its rules.

After the user's yes:

- **Write the non-secret settings** where the application reads its environment:
  `{prefix}_ENABLED=1`, `{prefix}_ENDPOINT`, `{prefix}_TOKEN_FILE` (the path; the SDK
  reads the file), `{prefix}_REMOTE`, and `{prefix}_SPOOL_DIR` with `{prefix}_SOURCE`
  when the user wants durable delivery. Never into a committed file (`git ls-files`,
  `.gitignore`) unless that file already holds such settings. These are all the
  settings there are: on the routes where the framework sends its own telemetry
  (Claude Agent SDK, Pydantic AI, Google ADK, Vercel AI SDK) the route's SDK call
  takes the endpoint and the token from the observer, so write no `OTEL_*` or
  `CLAUDE_CODE_*` variable and give the user no launch line. The token itself is
  never written anywhere, by you or by the SDK: the SDK reads the token file when the
  agent starts.
- **Keep the example file in step.** When the settings go into a `.env` you create or
  edit and the repository has a committed example of it (`.env.example`,
  `.env.sample`, `.env.template`), add the same `{prefix}_*` names there with
  placeholder values (`{prefix}_ENABLED=`, `{prefix}_ENDPOINT=`,
  `{prefix}_TOKEN_FILE=`, each empty, with a one-line comment saying what it is):
  names only, no address of this machine, no token. Otherwise the README's
  `cp .env.example .env` silently removes nomi's settings. Say in the report that
  you did, and that copying the example over `.env` again needs the three values
  filled in.
- **Run the connection check yourself**, in the application's own environment: from
  its folder, with its interpreter or `node_modules` (the SDK installed), and with its
  `.env` loaded the way the app loads it, without printing it. The check itself does not
  load `.env`. When the app loads `.env` with python-dotenv:

  ```sh
  .venv/bin/python -c 'import dotenv, runpy; dotenv.load_dotenv(); runpy.run_module("nomi.check", run_name="__main__", alter_sys=True)'
  ```

  Otherwise load it in a subshell whose own output is discarded:

  ```sh
  (set -a; . ./.env >/dev/null 2>&1; set +a; exec .venv/bin/python -m nomi.check)
  (set -a; . ./.env >/dev/null 2>&1; set +a; exec npx nomi-check)
  ```

  `--prefix` for another prefix. Use the app's own interpreter path (`.venv/bin/python`
  or whatever the app runs with). `npx nomi-check` exists only in a package built with
  the check.
  If npx asks to install `nomi-check` from the registry, decline: nomi publishes
  nothing there, so the installed package is too old; build and pack it again. Report its lines as printed
  (reached, token, certificate, timing kind, durable folder, exit code), with no
  verdict beyond reached, accepted and trusted.
- **Only when nomi runs on this machine**, run the place's `nomi configure` line, after
  saying that it applies to every agent in that home and needs nomi stopped. If it is
  refused because nomi is running, give the line to the user; don't stop nomi.

Give as lines for the user to run, never run them: anything on another machine,
starting a tunnel or proxy, copying the token file. Never read, print or copy the
token's value. Never set `{prefix}_ALLOW_INSECURE_HTTP` (`allow_insecure_http` /
`allowInsecureHttp`) without first saying, in words, that the token is then sent
unencrypted, and getting a yes.

The proxy and its certificate are the user's. On `certificate: not_trusted`, report the
check's line; name the platform's CA variable (`SSL_CERT_FILE` in Python, which
replaces the system bundle; `NODE_EXTRA_CA_CERTS` in Node;
`OTEL_EXPORTER_OTLP_CERTIFICATE` for a framework's own OTLP exporter); say it must be
set in the environment the process starts with (Node reads `NODE_EXTRA_CA_CERTS` at
start, so not in a `.env` the application loads); and give the check command for the
user to rerun once it is set. Never ask for the CA, its path or the certificate; never
generate, install or work around one, and never switch checking off.

Never run the agent and never deploy: attach nomi in code, write the settings, run the
check, report its result, and stop. For an agent on this machine the hand-off says, in
order: run your agent as usual (no extra variable and no launch line; if you find
yourself writing one, the attach is not finished: the route's SDK call sets it); then
`nomi browser` to see the run; then ask your coding agent "How's my agent doing?". For an agent that runs
elsewhere it says, in order: the user rebuilds and redeploys; then
runs the one-line check where the agent runs, in its environment (the skill's check
ran here). Then, for both, what to look for after the first real run: the run appears in nomi,
and the agent's log has no `nomi:` warning lines. Say once that agents on several
machines share one write token.

For one synchronous non-streaming Responses request use `Observer.responses` around
the existing call; it does not own retries or consume streams. For a parsed Codex
JSON stream use `CodexObservation.optional`, `observe_event`, and nonblocking
`finish`; retain the application's subprocess owner and policy. Use the framework
adapter only when the application actually uses that supported framework. For an
OpenAI Agents SDK app: `instrument(observer)` once at startup, the usual
`observe` scope around each unit of work (a `Runner.run` inside it joins that run), and
`hooks=run_hooks(observer, inner=<existing hooks>)` where the app calls `Runner.run`, for
exact tool-call IDs and tool code locations. The adapter records model and tool calls;
decisions, effects and logical actions are still the app's to declare. For a LangChain
or LangGraph app: `instrument(observer)` from
`integrations.langchain` once at startup and the usual `observe` scope around each unit
of work; nothing changes at `invoke`/`stream` calls, and the app's callbacks and
LangSmith keep working. It records model calls, tool calls (with exact tool-call IDs
and code locations) and graph nodes as steps; decisions, effects and logical actions
are still the app's to declare. For a Claude Agent SDK app: model calls
come from the Claude Code program's own OpenTelemetry export (its log events, with its
spans joined by request ID; its tracing is beta and can lose the start of a turn).
`options = instrument(observer, ClaudeAgentOptions(...))` from
`integrations.claude_agent_sdk` where the app builds its options switches that export
on for this nomi, with the endpoint and the token the observer already holds, and
records tool calls (exact tool-use IDs, code locations of in-process tools) beside the
app's own hooks; the usual `observe` scope around each `query()` joins both in one
run. `instrument` also switches on Claude Code's log export to the home, and with the
dev profile its prompt and reply text (turn prompt, each call's reply text). Set none
of Claude Code's telemetry variables yourself, in the code, in `.env` or in a launch
line; an app that already set some keeps its values (the route says what then
happens). Decisions, effects and
logical actions are still the app's to declare. For a framework that writes OpenTelemetry GenAI spans
itself (Pydantic AI, Google ADK), its own OTLP export to the home's receiver records
model and tool calls. Attach the core SDK and the route's one call right after
`Observer.from_env(...)`: `instrument(observer)` from `integrations.pydantic_ai` or
from `integrations.google_adk`. It gives the framework's exporter this nomi's
endpoint, the token from the observer, the export timeout (so an unreachable nomi
costs under a second) and the commit; set no `OTEL_*` variable. Then the usual
`observe` scope for declarations; the framework's spans join that run. Spans only,
with no nomi code in the process, stays a valid shape, but only when the user asks for
it: the user then sets the `OTEL_*` variables at launch, because that exporter cannot
read a token file (the route lists them).

TypeScript routes, each with its own section in the route reference; attach an adapter
only when the framework's installed version is inside the route's tested range:
- Custom loop: the core SDK at the application's own boundaries
  ([custom TypeScript runtimes](references/custom-typescript.md)).
- Vercel AI SDK: `const tracing = instrument(observer)` from `integrations/vercel`,
  `traceExporter: tracing.exporter(OTLPTraceExporter)` on the application's `NodeSDK`,
  `registerTelemetry(new OpenTelemetry())`, the usual `observe` scope around each unit
  of work, and `await sdk.shutdown()` then `await observer.close()` at exit. No `OTEL_*`
  variable is needed for an exporter nomi constructs, so this is the shape to attach.
  Spans only (no nomi code) is still valid when the user asks for it, or when the
  installed `ai` is outside the adapter's range; the user then sets the `OTEL_*`
  variables at launch. The section says more.
- OpenAI Agents SDK: `instrument(observer, agents)` with the application's own
  `@openai/agents` module, once at startup; the `observe` scope around each run, given
  the run's `signal`; `runHooks(observer, runner)` where the `Runner` is created (or on
  each agent), for exact tool-call IDs and nesting inside tools.
- LangChain.js or LangGraph.js: `instrument(observer, context)` with the application's
  own `@langchain/core/context` module, once, before anything that later starts runs;
  the `observe` scope around each unit of work; nothing changes at `invoke` or `stream`.
- Claude Agent SDK: `observeTool(observer, definition)` where each in-process tool is
  defined, `instrument(observer, options)` where the options are built, and the
  `observe` scope around each `query()`. `instrument` switches on Claude Code's own
  telemetry to this nomi in the `env` it gives the program (endpoint and token from
  the observer): set none of those variables and give the user no launch line.
  (`options.env` replaces the program's environment in this SDK; it is not merged.)
- Mastra: `exporterConfig(observer)` passed to Mastra's own `OtelExporter` (it is
  `null` when nomi is off or Mastra is out of range), the options of each `generate`
  or `stream` through `runOptions(...)` inside the `observe` scope (the app's
  `abortSignal` inside it, so a cancelled or timed-out run is not stored as a
  success), `within(context, fn)` inside a tool that declares something, and
  `await mastra.observability.flush()` before `await observer.close()`, in that order.

On every adapter route, decisions, effects and logical actions are still the
application's to declare, and nothing the adapter already records is wrapped again in
`observer.anthropic`, `modelCall` or `observer.tool`.

The route reference lists what is automatic, declared
and unavailable for each. Keep declaration construction failures and observer setup
failures from changing application execution; never catch and retry the application
body as an instrumentation fallback.

Keep task/outcome/action/recovery declarations optional and generic. Application
facts come from the application; do not infer task success from function success,
recovery from timestamps, committed effects from a successful return, or hidden reasoning.

Problems you find in the application go to the user in your report, nowhere else. Don't
write them into code comments, test names or assertions, the README or commit messages,
including a comment that justifies a declaration by the problem (for example "this
request may already have been applied" beside an `unknown` effect). The declaration
is enough; whether and where to record the problem is the user's call.

The `dev` profile records prompts, replies and error messages, bounded and masked for
common credential shapes; the receiver masks the same shapes on every route. This is
best effort, not secret detection. Use the `metadata` profile where content must not be
stored by this app, and `configure -content omit` where nothing the home receives may
hold content. Names and IDs can still be sensitive. A metadata filter enforces
structure; select safe values before export. Tell the user what is stored and how to
limit it, from `docs/what-is-stored.md`.

Use existing user authorization for reversible setup work. Setup does not itself
authorize paid calls, production restarts, new research/workflows or deployment.
Do not install this skill globally or change unrelated launch configuration as a side effect.

## Verify and hand off

Run the application's existing test suite and type check before and after, as they
normally run, and report both results; they must be unchanged. Write no new tests:
none in the repository, none in a scratch folder, no probe scripts. When the
application has no test suite and no type check, don't make one and don't run the
agent instead: check only that each file you edited still parses
(`python -m py_compile <file>`, `node --check <file>`, or the project's own build
when it has one; none of these runs the application's code), and say plainly in the
report that there was nothing to run, that the edited code has not been executed, and
that the user's first run is the first time it is. Never run the
application's entry points, batch scripts, devserver-driven sample conversations or
any of the agent's code outside that suite, even against a fake or capture receiver.
Delivery is checked only by the connection check above.

Code version: traces record the git commit automatically when the service runs from a
git checkout. For deployments without `.git`, set `{prefix}_CODE_VERSION` (from CI) or
`{prefix}_CODE_VERSION_FILE` (a release file with a `commit`) in the service's
environment; otherwise runs say the code version is unknown. In TypeScript, code
locations of compiled or bundled code are resolved through source maps: if the build
emits none, steps are located in the generated file, and if a named map cannot be read
they have no location and say why.

What the user can look at after their first real run (the skill does not wait for
one): `nomi agents -home <home>` lists this app's project and agent with its
repository's root commit (not under unknown); `nomi explain <trace>` shows the
workflow, group, decisions (issues as "Issue caught") and deferred expected exceptions,
with an empty or expected `unknowns` list; the agent's log has no `nomi:` warning other
than the content notice (setup failed, token refused, events not delivered, an adapter
off for an untested version); `nomi doctor` shows no `rejected_since_start` entries;
after a first intentional wait, `nomi producers` shows its reason.

The debug path needs nothing registered: the `debug-agent-with-nomi` skill reads runs
with the `nomi` command, and one home serves every agent in it (the skill picks this
app's runs by project and agent). If that skill is not where the user's coding agent
loads skills (for Claude Code, `~/.claude/skills/debug-agent-with-nomi`), say so and give
the quick start's copy line. Do not register an MCP server or write `.mcp.json`; if the
user asks for one, point them to "Optional: the MCP server" in nomi's `docs/getting-started.md`. Tell the user the
project and agent names this app's runs carry.

Report modified boundaries, automatic/manual/unavailable coverage, tested versions,
client injection requirements and disable instructions. Say what will not be recorded
on this route, from its "Unavailable" list, and what was not proven for it (for a
TypeScript route: real provider APIs, Node releases other than 22.13.0, and the cases its section names, such
as a cancelled or killed run). Do not round those up. Say plainly what is verified (the
existing suite and type check unchanged, the connection check's facts) and what is not
(what the instrumentation records, until the user's first real run).
Missing SDK/framework support is a concrete gap to report, not a reason to invent
APIs or migrate the application. Examples remain runnable without this skill.
