# Changelog

## 1.0.5

The `attach-nomi` skill records your application's own retries. Program 1.0.5; both SDKs
stay 1.0.1 (no SDK code changed), at the same addresses.

- When your code can send a request more than once (a retry loop, a retry decorator, a
  helper with attempts or backoff) for a call that changes something outside your agent,
  the skill now records each attempt where it is sent: one attempt per try, the effect
  marked unknown when a try ends without an answer, and committed when the other system
  confirms it. Before, it could wrap such a call from above and record one attempt that
  committed once, so a request that timed out and was sent again looked like a single
  success.
- In a test with a support agent whose client resends a timed-out refund, the runs
  recorded after the old attach showed no errors, and "How's my agent doing?" found no
  defect. After the new attach on the same code, the same question found three refunds
  paid twice.
- Copy the skill again to get it:
  `cp -R ~/.local/share/nomi/current/skills/attach-nomi ~/.claude/skills/` (or
  `~/.codex/skills/`). An agent attached with an earlier version keeps what that attach
  wrote; ask your coding agent to attach again, or add the attempts by hand.

## 1.0.4

The `nomi` command and the debug skill, tidied so a coding agent reads runs through the
command as well as it did through the MCP server. Program 1.0.4; both SDKs stay 1.0.1
(no SDK code changed), at the same addresses.

- `nomi help` is one line per read command, taken from the matching MCP tool's
  description, plus the MCP server's guidance on where to start. `nomi COMMAND -h` (for
  example `nomi versions -h`) prints the full description and the command's flags.
- Flags work after the IDs as well as before them: `nomi explain TRACE -home H`,
  `nomi step TRACE STEP -home H`, `nomi compare A B -home H`.
- The `debug-agent-with-nomi` skill names the `nomi` command wherever it named an MCP
  tool, with the MCP tool beside it. It describes `nomi versions` by what it returns
  (per code version: failure and issue rates, tokens, time and estimated cost per run,
  and how many replies reached their output cap), which with every run on one version
  is the summary for the agent, and reads it when asked how an agent is doing. It runs
  `nomi` first and falls back to `~/.local/bin/nomi` only when the command is not
  found, and it reads a result whole before filtering it. Copy it again to get it:
  `cp -R ~/.local/share/nomi/current/skills/debug-agent-with-nomi ~/.claude/skills/`
  (or `~/.codex/skills/`).

## 1.0.3

The `nomi` command is the way your coding agent reads runs, and the quick start is
install nomi, copy the two skills, ask your coding agent. Program 1.0.3; both SDKs stay
1.0.1 (no SDK code changed), at the same addresses.

- `nomi help` (and `nomi` with no command or an unknown one) lists every command, with
  one line for each read command and how to use them: start with `failures` or `runs`,
  then `explain` one run, `step` for a step's full content, `compare` and `versions` for
  what changed.
- `nomi explain TRACE`, `nomi step TRACE STEP` and `nomi compare A B` take the IDs as
  plain arguments as well as `-trace` and `-step`.
- Every command reads `~/.nomi` when `-home` is not given: `nomi browser` alone opens
  the viewer (at the address the home's viewer listens on), and `nomi status` shows the
  home's health.
- The read commands print the same JSON the matching MCP tool returns, including the
  home it read.
- `nomi -home DIR COMMAND` works as well as `nomi COMMAND -home DIR`, and `nomi init` on
  an existing home says so.
- `nomi configure` says what it set; `nomi start` says where it listens and that it
  runs until its terminal closes; `nomi init` and the installer point at the docs in
  `~/.local/share/nomi/current/docs/`.
- The quick start no longer registers an MCP server. The MCP server is unchanged and
  optional; [Get started](docs/getting-started.md#optional-the-mcp-server) says how to
  register it in Claude Code (with or without the `claude` command), Codex, Cursor and
  others.
- The `debug-agent-with-nomi` skill uses the `nomi` command by default, with a table of
  which command answers which question, and the MCP tools when a server is connected.
- The `attach-nomi` skill registers no MCP server and writes no `.mcp.json`. It never
  reads the values in the app's `.env` or other secrets files: it lists variable names
  only and appends its settings. It runs the connection check itself, with the app's
  `.env` loaded and not printed, and reports the result. Its hand-off: run your agent as
  usual, then `nomi browser`, then ask "How's my agent doing?".
- Examples: `.venv/` (and `.env`) in each Python example's `.gitignore`. The Claude
  Agent SDK guide says that an API key already set in your shell wins over the one in
  `.env`.

## 1.0.2

After an attach, "run your agent as usual" records model calls on every route. Nothing
is set where the agent is launched.

- Python SDK 1.0.1 and TypeScript SDK 1.0.1, Claude Agent SDK: `instrument(observer,
  options)` now switches on the Claude Code program's own telemetry to this nomi, with
  the endpoint and the write token the observer already holds. Before, model calls,
  tokens, the prompt and the replies were recorded only when six variables were set
  where the agent was launched. A setting your app made itself is kept, and nothing is
  switched on when your app sends that telemetry somewhere else.
- Python SDK 1.0.1, Pydantic AI and Google ADK: one call,
  `nomi.integrations.pydantic_ai.instrument(observer)` or
  `nomi.integrations.google_adk.instrument(observer)`, sets the framework's span
  exporter up for this nomi (endpoint, token, a short export timeout, the commit; for
  ADK, traces only). Your own tracer provider and settings are kept.
- The write token is read from the token file by the SDK when the agent starts. It is
  not written to a file, a log or the process environment, and printing the Claude
  Agent SDK options does not show it.
- nomi still never changes how the agent runs: with nomi off, down, hanging, answering
  500 or refusing the token, the agent's output, exit code and requests to its model
  provider are the same. The tests for this now run with nothing set at launch.
- The `attach-nomi` skill sets these routes up itself and hands over no launch line.
  It asks before installing the SDK, says where the receiver address is
  (`sdk.listen` in the home's `config.json`), keeps `.env.example` in step with a
  `.env` it writes (names only, no token), and says what it checks when an app has no
  tests or type check.
- SDK 1.0.x works with nomi 1.0.x: SDK 1.0.1 beside nomi 1.0.2 is right.
- Install addresses in the docs, guides and examples point at the 1.0.2 release:
  `nomi_sdk-1.0.1-py3-none-any.whl` and `runnomi-sdk-1.0.1.tgz`.

## 1.0.1

- `install.sh` works with BusyBox `wget` (Alpine without curl), and keeps a `current`
  link to the newest download in `~/.local/share/nomi`.
- The `attach-nomi` skill finds nomi's reference files in that folder, so it works when
  copied into a coding agent's skills folder with no checkout of this repository. The
  archive also holds the TypeScript SDK's readme.
- A quick start in the README: one install line, the skills and the MCP server, then
  one request to your coding agent.
- Both SDKs are unchanged at 1.0.0.

## 1.0.0

The first public release of nomi.

- The `nomi` program for macOS and Linux (amd64 and arm64): receiver, store, viewer,
  command line and read-only MCP server. Installed with `install.sh` or from the
  release's archives.
- The Python SDK, `nomi-sdk` 1.0.0 (import `nomi`), for Python 3.10 or later, with
  adapters for the OpenAI Agents SDK, LangChain and LangGraph, the Claude Agent SDK and
  Codex, helpers for your own agent loop, and support for Pydantic AI's and Google
  ADK's OpenTelemetry spans. Installed from the release's wheel; it is not on the
  Python package index.
- Two skills for coding agents: `attach-nomi` and `debug-agent-with-nomi`.
- User docs, one guide and one runnable example per integration.
- Agents in containers, on other machines of yours and behind SSH tunnels can send to
  one nomi (opt-in): see [where nomi runs](docs/where-nomi-runs.md). Both SDKs have a
  connection check (`python -m nomi.check`, `npx nomi-check`) and durable delivery
  (`NOMI_SPOOL_DIR`).

### TypeScript SDK

- The TypeScript SDK, `runnomi-sdk` 1.0.0 for Node.js, in `sdk/typescript/`: installed
  from the release's packed file; it is not on npm. ES modules and CommonJS, type
  declarations, no runtime dependencies. Node 22 or later (Mastra's
  own minimum is 22.13); only Node 22.13 has been run.
- Helpers for your own agent loop (`@anthropic-ai/sdk`, `openai`, or `modelCall()`),
  and adapters for the Vercel AI SDK (its spans plus the SDK), the OpenAI Agents SDK
  for JavaScript, LangChain.js and LangGraph.js, the Claude Agent SDK for TypeScript
  and Mastra (one minor version), each off with one line outside its tested range.
- Nothing was run against a real provider API. With nomi up, close's 0.25 s wait can give up
  in the receiver's `sync_each_request` mode, or on a disk too slow for even the write,
  when other processes sync to disk heavily, and prints one `events ... not delivered
  (last failure: no answer within close's wait)` line; those events are counted, never
  lost silently.
- The receiver answers once a request is written to its journal and syncs to disk in
  the background, at most every 100 ms (`batched`, the default; existing homes use it
  from their next start). A power loss or OS crash can lose up to about the last 100 ms
  of answered events; a nomi crash loses none. `nomi configure -durability
  sync_each_request` syncs before each answer, as before. `nomi doctor` shows the
  mode.
- A guide and a runnable example (`examples/typescript/`) per route; the Vercel AI SDK
  guide keeps the spans-only shape beside the new one; the `attach-nomi` skill covers
  the TypeScript routes.
