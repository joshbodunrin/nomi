# nomi

[Website](https://runnomi.com) · [Demo](https://runnomi.com/demo/) · [Docs](docs/getting-started.md) · [Download](https://github.com/joshbodunrin/nomi/releases) · [Report a problem](https://github.com/joshbodunrin/nomi/issues/new/choose) · [Changelog](CHANGELOG.md)

nomi records each run of your AI agent: its model calls, tool calls, retries and
decisions, and which commit ran. It shows where each run spent its time, how one commit
compares with the last, and how your agent is doing day by day. Your coding agent reads
that record beside the code at that commit, and tells you why a run went the way it
did, or that nothing is wrong. It is one self-hosted program, quick to set up, that
keeps your runs in a folder on a machine you run. It is for people building agents in
Python or TypeScript. The TypeScript SDK is new and not on npm: it is installed from the
release's packed file.

**[Watch the 85-second demo](https://runnomi.com/demo/)**: install nomi, ask your coding
agent to attach it, run your agent, ask how it's doing. No sound. It replays real output
from one session with a test app that has a planted bug.

- **A step-by-step record.** Each model call, tool call, retry and side effect it was
  set up to record, tied to the commit that ran. What it couldn't see is marked unknown, never guessed or shown as zero.
- **On your machines.** Your runs stay in a folder on a machine you run (your
  computer, or a server of yours your agents send to), and nomi never changes how your
  agent runs.
- **Built for your coding agent.** It reads the same record next to your code, tells you
  why a run went the way it did, and compares your agent's behaviour from one commit to
  the next.

![A run in the nomi viewer: a support-desk test agent built on LangChain, whose issue_refund tool call made three back office requests; the refund request timed out after 1.00 s and the retry committed it](docs/images/run-view.png)

## What you install

- **The `nomi` program**: the receiver your agent sends to, the store, a viewer in your
  browser, and the `nomi` command your coding agent reads runs with. It works with any
  coding agent that can run a command; a read-only [MCP server](docs/getting-started.md#optional-the-mcp-server) is there too, optional.
- **The Python SDK**: `nomi-sdk`, installed from the release's wheel, then `import nomi`. A few lines where your
  agent already calls models and tools.
- **The TypeScript SDK**: `runnomi-sdk` 1.0.1 for Node.js, installed from the release's
  packed file ([install](sdk/typescript/README.md#install)). The same few lines, with adapters for five frameworks.
- **Two skills** for your coding agent: [`attach-nomi`](skills/attach-nomi/) adds nomi
  to your agent's code, and [`debug-agent-with-nomi`](skills/debug-agent-with-nomi/)
  reads the runs to answer "why".

How they fit together. By default everything in this picture runs on one machine. Your
agent can also run somewhere else (a container, another machine of yours, behind an SSH
tunnel) and send to the same nomi: see [where nomi runs](docs/where-nomi-runs.md).

```mermaid
flowchart TB
  subgraph agent["Your agent's process (Python or Node.js)"]
    code["Your agent code"] --> sdk["nomi SDK"]
    fw["Framework, if you use one"] --> sdk
  end
  subgraph program["The nomi program"]
    recv["Receiver<br/>listens on 127.0.0.1"] --> store[("Store<br/>one folder, ~/.nomi")]
    store --> viewer["Viewer"]
    store --> cli["nomi command"]
    store -.-> mcp["MCP server<br/>read-only, optional"]
  end
  sdk --> recv
  fw -. "its own OpenTelemetry spans" .-> recv
  viewer --> browser["Your browser"]
  cli --> assistant["Your coding agent<br/>with the two skills"]
  mcp -.-> assistant
```

A framework that writes its own OpenTelemetry spans (Pydantic AI, Google ADK, the
Vercel AI SDK, Mastra) can send them straight to the receiver, and the SDK adds the run
around them, decisions and effects. For Pydantic AI, Google ADK and the Vercel AI SDK
the SDK is optional; Mastra's route was tested with it.

## Install

### Quick start: let your coding agent attach nomi

1. Install nomi and start it (macOS or Linux):

   ```sh
   curl -fsSL https://raw.githubusercontent.com/joshbodunrin/nomi/main/install.sh | sh
   export PATH="$HOME/.local/bin:$PATH"    # and add this line to your shell profile
   nomi init
   nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
   nomi start                              # runs until this terminal closes
   ```

   `nomi start` runs in the foreground until you close its terminal or press Ctrl-C.
   Leave that terminal open and use another one for the next steps, or start it in the
   background so it keeps running after the terminal closes (until you log out or
   restart): `nohup nomi start > "$HOME/nomi-start.log" 2>&1 &`.

   The installer copies `nomi` and `nomi-receiver` into `~/.local/bin` and keeps the
   skills and docs in `~/.local/share/nomi/current`. It uses no `sudo` and changes no
   shell files. To read it first, download
   [`install.sh`](install.sh) and run `sh install.sh`.

2. Give your coding agent the two skills. In Claude Code:

   ```sh
   mkdir -p ~/.claude/skills
   cp -R ~/.local/share/nomi/current/skills/attach-nomi ~/.local/share/nomi/current/skills/debug-agent-with-nomi ~/.claude/skills/
   ```

   [Get started](docs/getting-started.md#3-let-your-coding-agent-debug-with-it) has the
   same for Codex and other coding agents.

3. In your agent's repository, ask your coding agent: "Use the attach-nomi skill and add
   nomi to this agent." It finds where your agent calls models and tools, installs the
   SDK for your agent's language (Python or TypeScript, never both), adds it there, and
   asks you the few things only you can answer.

4. Run your agent as usual. Then `nomi browser` opens the viewer, and you can ask
   your coding agent: "How's my agent doing?" It reads the runs with the `nomi` command.

### By hand

1. **Download.** Get the archive for your system from [the releases](https://github.com/joshbodunrin/nomi/releases)
   (`nomi-<version>-darwin-arm64.tar.gz`, `-darwin-amd64`, `-linux-amd64` or
   `-linux-arm64`) and `SHA256SUMS`, check and unpack it, and run its `install.sh`.
   [Operating nomi](docs/operating.md#install) has the exact commands.
   On a Mac, prefer `sh install.sh` from this repository: it downloads with `curl`,
   which macOS does not quarantine. A browser download of programs that are not
   signed is blocked until you allow it in System Settings.
2. **Start.** `nomi init`, `nomi configure ...` and `nomi start`, as above.
3. **Add the SDK** to your agent's environment, and tell it where nomi is:

   ```sh
   pip install "nomi-sdk @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"   # or the same wheel from the download
   export NOMI_ENABLED=1
   export NOMI_ENDPOINT=http://127.0.0.1:4320
   export NOMI_TOKEN_FILE="$HOME/.nomi/write-token"
   ```

   ```python
   from nomi import Observer

   observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")

   with observer.observe("handle_ticket", group=ticket.id):
       reply = observer.anthropic(client.messages.create, request)
       with observer.tool("issue_refund", {"order": order_id}) as call:
           call.result(payments.refund(order_id))
   ```

   For TypeScript (Node 22 or later), install the release's packed file in your agent's
   folder, with the same three variables:

   ```sh
   cd /path/to/your/agent && npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz
   ```

   ```ts
   import { Observer } from "runnomi-sdk";

   const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });

   await observer.observe("handle_ticket", { group: ticket.id }, async () => {
     const reply = await observer.anthropic((args) => client.messages.create(args), request);
     await observer.tool("issue_refund", { arguments: { order: orderId } }, async (call) => {
       call.result(await payments.refund(orderId));
     });
   });
   await observer.close();
   ```

   To confirm the settings reach nomi before you run the agent, run the connection
   check in the same environment: `python -m nomi.check` or `npx nomi-check`. It reports
   whether nomi was reached and the token accepted, and stores nothing.

   If the agent runs somewhere other than nomi's machine, the endpoint and one or two
   more settings change; [where nomi runs](docs/where-nomi-runs.md) has each case. To
   keep events on disk through a nomi outage or a restart, set `NOMI_SPOOL_DIR` and
   `NOMI_SOURCE` (both SDKs).

4. **See a run.** Run your agent as usual, then `nomi browser` opens the viewer: your
   runs, work items and agents. To ask your coding agent about runs, add the
   `debug-agent-with-nomi` skill (step 2 of the quick start).

[Get started](docs/getting-started.md) has every step.

### Read runs yourself

The `nomi` command reads the same record the viewer and your coding agent do. Each of
these prints JSON:

```sh
nomi runs                        # recent runs, newest first
nomi failures                    # runs with error spans, caught issues, lost events or no recorded end
nomi explain TRACE               # everything one run did, step by step
nomi compare TRACE_A TRACE_B     # two runs side by side, only what differs
nomi versions                    # per commit: failure rates, tokens, time and estimated cost per run
nomi help                        # every command and what it returns
```

`-project` and `-agent` narrow a command to one agent, and `-home` reads another home.
The same reads are there as a read-only
[MCP server](docs/getting-started.md#optional-the-mcp-server), which is optional: the
quick start does not set one up.

## Integrations

Python:

| Integration | What is recorded | Guide |
| --- | --- | --- |
| Custom Loop | Model calls through helpers for Anthropic, OpenAI Responses, Chat Completions, any OpenAI-compatible endpoint or `model_call()`; tool calls, retries and side effects | [Guide](docs/guides/custom-loop.md) |
| OpenAI Agents SDK | Model calls, tool calls, handoffs and Runner retries, from one `instrument` call | [Guide](docs/guides/openai-agents.md) |
| LangChain and LangGraph | Model calls, tool calls, graph nodes, retries, interrupts and resumes, from one `instrument` call | [Guide](docs/guides/langchain.md) |
| Claude Agent SDK | Model calls, prompts and replies from Claude Code's log events (its traces add detail), tool calls from the adapter | [Guide](docs/guides/claude-agent-sdk.md) |
| Pydantic AI | Model and tool calls from its own OpenTelemetry spans; the SDK adds decisions and effects | [Guide](docs/guides/pydantic-ai.md) |
| Google ADK | Model and tool calls from its own OpenTelemetry spans (content when you switch it on); the SDK adds decisions and effects | [Guide](docs/guides/google-adk.md) |
| Local Model | Model and tool calls through your own loop, OpenAI Agents, LangChain or Pydantic AI, run against Ollama; cost shows as unpriced, and the provider as the endpoint for an OpenAI-format client | [Guide](docs/guides/local-models.md) |
| Codex | Turns, commands, file changes and tool calls, from `codex exec --json` or from session files | [Codex](docs/codex.md) |

TypeScript (`runnomi-sdk` 1.0.1, [installed from the release's packed file](sdk/typescript/README.md#install)). Node 22 or later on every route; Mastra's own minimum is 22.13:

| Integration | What is recorded | Guide |
| --- | --- | --- |
| Custom Loop | Model calls through helpers for `@anthropic-ai/sdk`, `openai` (Responses and Chat Completions) or `modelCall()`; tool calls, retries and side effects | [Guide](docs/guides/custom-loop-typescript.md) |
| Vercel AI SDK | Model and tool calls from its own OpenTelemetry spans; with the SDK, also the run, decisions and effects. Spans only still works | [Guide](docs/guides/vercel-ai-sdk.md) |
| OpenAI Agents SDK for JavaScript | Model calls, tool calls, handoffs and Runner retries, from one `instrument` call | [Guide](docs/guides/openai-agents-js.md) |
| LangChain.js and LangGraph.js | Model calls, tool calls, graph nodes, retries, interrupts and cancellations, from one `instrument` call | [Guide](docs/guides/langchain-js.md) |
| Claude Agent SDK for TypeScript | Model calls, prompts and replies from Claude Code's log events (its traces add detail), tool calls from the adapter | [Guide](docs/guides/claude-agent-sdk-typescript.md) |
| Mastra | Model and tool calls from Mastra's own OpenTelemetry exporter; the SDK adds the run, decisions and effects. Tested with one minor version of Mastra | [Guide](docs/guides/mastra.md) |

On the TypeScript adapters a tool's own code location is not recorded (JavaScript does
not say where a function was defined; the Claude Agent SDK's `observeTool` records the
line where the tool is defined instead), and nothing has been run against a real
provider API or on any Node other than 22.13.

Python: your own loop, OpenAI Agents, LangChain, the Claude Agent SDK and Pydantic AI
each have a small runnable agent in [examples](examples/). TypeScript: every route
above has one in [examples/typescript](examples/typescript/).

## What it records

- **Model calls**: the model asked for and the one that answered, tokens, stop reason,
  the output cap, and the prompt, reply and reasoning text, where the framework passes
  them on.
- **Tool calls**: name, arguments, result, duration and error.
- **Retries and side effects**: each attempt of one action, and whether its effect was
  committed, not applied or unknown.
- **Decisions and issues**: outcomes your code declares, and problems your agent caught
  itself, kept apart from failures.
- **Code**: the file, function and line behind each step, and the commit that ran.
- **Time**: how long each step took, on a timeline; and across all of an agent's runs,
  which model and tool calls take the most time and what ran inside each.
- **Work items, cost and versions**: runs grouped by ticket, pull request or
  conversation; estimated cost (a model with no price, such as a local one, shows as
  unpriced, never $0); failure rates, tokens and cost per commit, so you can follow how
  your agent's behaviour changes from one commit to the next.
- **Over time**: runs, failures, issues, tokens, cost and median run time day by day,
  and model calls, tokens and cost by model. The viewer's agent page shows them, and so
  do `nomi by-model`, `nomi by-step` and `nomi by-day`.

Every answer keeps three kinds of fact apart: **observed** (recorded as it happened),
**declared** (stated by your code: decisions, issues, effects) and **unknown** (what a
framework doesn't expose, shown as unknown, never as zero).
[What nomi stores](docs/what-is-stored.md) has the details.

![The agent page in the nomi viewer for the LangChain support-desk test agent: model calls by model, and where its 180 runs' time went, with the back office requests made inside lookup_order, issue_refund, send_email and open_ticket under each tool](docs/images/agent-page.png)

## Privacy

- Runs stay in one folder on the machine you run nomi on (`~/.nomi` unless you choose
  another). Nothing is sent anywhere else.
- No account and no telemetry: the program only talks to its own receiver and viewer on
  `127.0.0.1`, and the SDK only to the receiver you give it. Agents in containers or on
  other machines of yours can send to the receiver only if you set that up
  ([where nomi runs](docs/where-nomi-runs.md)).
- Prompts and replies are recorded by default, with common key and token shapes masked.
  That is best effort, not secret detection. `nomi configure -content omit` records no
  content at all.
- Runs are kept 30 days and up to 10 GiB, both adjustable.

## Requirements

- macOS or Linux, on amd64 or arm64.
- Python 3.10 or later for the Python SDK.
- Node.js 22 or later for the TypeScript SDK (22.13 or later for Mastra). Only Node
  22.13 has been run.

## Support, security and licence

- Questions and problems: [open an issue](https://github.com/joshbodunrin/nomi/issues/new/choose).
- Security problems: please report them privately, as described in
  [SECURITY.md](SECURITY.md).
- The `nomi` program, and the docs here, are under the
  [Elastic License 2.0](LICENSE): use it and run it for yourself and your organisation,
  but don't offer it to others as a hosted service. The Python and TypeScript SDKs, the
  skills and the examples are under the Apache License 2.0, so you can ship them with your own code. See
  [LICENSING.md](LICENSING.md), [third-party licences](docs/dependency-licences.md) and
  [using the name nomi](docs/name-use.md).
