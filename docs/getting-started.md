# Get started with nomi

nomi shows what your agent actually did on each run: every step, model call
and tool call, with prompts, replies, tokens, retries, side effects, decisions and errors,
and the line of code that produced each one. It runs on a machine of yours, keeps your
data where you put it, and works with any agent loop and any model provider.

Then it lets the coding agent you already use (Claude Code, Codex, Cursor or another agent
that supports MCP) read that evidence next to your code, so you can ask "why did this run fail?" and get an answer
grounded in what happened.

Three steps, about ten minutes.

## 1. Run nomi

Install the `nomi` program (see [install](operating.md#install)), then:

```sh
nomi init
nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
nomi start                                   # leave this running
nomi browser -home "$HOME/.nomi"  # opens the viewer
```

Everything lives in `~/.nomi` (use `-home` on any command to choose another
folder). `nomi doctor` tells you whether it's healthy.

## 2. Connect your agent

For a Python agent, install the Python SDK into your agent's environment and tell it
where nomi is (a TypeScript or JavaScript agent: see [below](#typescript-and-javascript)).
The wheel is in the download, next to the program, and on the release page. It is not
on the Python package index: `pip install nomi-sdk` alone does not install it.

```sh
pip install nomi_sdk-*.whl        # or: pip install "nomi-sdk @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"
export MYAGENT_NOMI_ENABLED=1
export MYAGENT_NOMI_ENDPOINT=http://127.0.0.1:4320
export MYAGENT_NOMI_TOKEN_FILE="$HOME/.nomi/write-token"
python -m nomi.check --prefix MYAGENT_NOMI   # is nomi reached, the token accepted?
```

Then wrap the work your agent already does. Nothing else in your code changes, and if
nomi is off or down your agent still runs and gives the same results.

```python
from nomi import Observer

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent", prefix="MYAGENT_NOMI")

with observer.observe("handle_ticket", workflow="support", group=ticket.id, step="resolve"):
    reply = observer.anthropic(client.messages.create, request)      # or responses(),
                                                                      # chat_completions(), model_call()
    with observer.tool("issue_refund", {"order": order_id}, action_id=f"refund:{order_id}") as call:
        call.result(payments.refund(order_id))
        call.effect("committed", f"payments:{order_id}")
    observer.decision("refund_issued", "damaged on arrival")
```

- `project` / `agent`: which codebase and which agent in it, so one nomi home can
  hold many agents without mixing their runs. The repository's root commit is recorded
  with them, so two codebases with the same name stay apart.
- `workflow` / `group` / `step`: what kind of work, which item (a ticket, a PR, a
  conversation) and which stage, so related runs line up.
- Model helpers record the model, tokens, prompt and reply for OpenAI, Anthropic, any
  OpenAI-compatible endpoint, or anything else via `model_call()`.
- `tool()` records arguments and results, and tells retries apart from new actions.
- `decision(..., kind="issue")` marks a problem your agent caught itself, without
  marking the run as failed.

### TypeScript and JavaScript

The TypeScript SDK (`runnomi-sdk` 1.0.1, Node 22 or later, no runtime dependencies) is not
on npm: install the packed file from the release page. Don't shorten the line to
`npm install runnomi-sdk`.

```sh
cd /path/to/your/agent
npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz
export MYAGENT_NOMI_ENABLED=1
export MYAGENT_NOMI_ENDPOINT=http://127.0.0.1:4320
export MYAGENT_NOMI_TOKEN_FILE="$HOME/.nomi/write-token"
npx nomi-check --prefix MYAGENT_NOMI  # from your agent's folder: is nomi reached, the token accepted?
```

```ts
import { Observer } from "runnomi-sdk";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent", prefix: "MYAGENT_NOMI" });

const reply = await observer.observe("handle_ticket", { workflow: "support", group: ticket.id, step: "resolve" }, async () => {
  const reply = await observer.anthropic((args) => client.messages.create(args), request);   // or responses(),
                                                                                              // chatCompletions(), modelCall()
  await observer.tool("issue_refund", { arguments: { order: orderId }, actionId: `refund:${orderId}` }, async (call) => {
    call.result(await payments.refund(orderId));
    call.effect("committed", `payments:${orderId}`);
  });
  observer.decision("refund_issued", "damaged on arrival");
  return reply;
});

await observer.close();   // before process.exit()
```

The same things are recorded, with the same names. Each scope takes the work as a
function and returns what it returns. It works from ES modules and CommonJS. For the
Vercel AI SDK, the OpenAI Agents SDK, LangChain.js and LangGraph.js, the Claude Agent
SDK and Mastra there is an adapter (`runnomi-sdk/integrations/<name>`), each supported in a
tested version range: see the [TypeScript SDK reference](../sdk/typescript/README.md).
It has been run on Node 22.13.0 only, against local test endpoints. Durable delivery
(`MYAGENT_NOMI_SPOOL_DIR` and `MYAGENT_NOMI_SOURCE`) works as in Python, with a spool
folder per SDK.

**Using Pydantic AI or Google ADK?** They write OpenTelemetry GenAI spans themselves.
One call after `Observer.from_env(...)` sends those spans to nomi, with nothing to set
where the agent is launched:

```python
from nomi.integrations.pydantic_ai import instrument   # or: nomi.integrations.google_adk

instrument(observer)
```

It takes the endpoint and the token from the observer, keeps the export timeout short
(an unreachable nomi costs under a second) and records the commit. Then use the
`observe` scope as above, without model or tool helpers, for decisions, issues and
effects; the framework's spans join that run.

**Using the Claude Agent SDK?** `options = instrument(observer, ClaudeAgentOptions(...))`
from `nomi.integrations.claude_agent_sdk` records tool calls and switches on the
Claude Code program's own telemetry to nomi, which is where model calls, tokens,
prompts and replies come from. Nothing is set at launch here either.

An application that takes no nomi code can still send a framework's spans by setting
the exporter's `OTEL_*` variables itself; the
[SDK reference](../sdk/python/README.md#frameworks-that-write-opentelemetry-genai-spans)
lists them.

**Shortcut:** give your coding agent the `skills/attach-nomi` skill and ask it
to "attach nomi to this agent". It finds the right places to hook in and asks
you the few questions only you can answer.

## 3. Let your coding agent debug with it

nomi includes an MCP server with read-only tools (`list_agents`, `list_runs`, `list_failures`,
`list_work_items`, `explain_run`, `get_step`, `compare_runs`, `compare_versions`, `usage_by_model`, `time_by_step`, `runs_by_day`, `list_producers`) and a debug skill that teaches
your agent to keep what was observed, what your code declared and what is unknown apart.
One server serves every agent in a home: the list tools take `project` and `agent`
filters, every list result says which projects and agents it covers, and the debug skill
picks your agent from your code and checks it against your checkout.

**Claude Code**

```sh
claude mcp add nomi -s user -- nomi mcp
mkdir -p ~/.claude/skills && cp -R skills/debug-agent-with-nomi ~/.claude/skills/
```

**Codex**

```sh
codex mcp add nomi -- nomi mcp
mkdir -p ~/.codex/skills && cp -R skills/debug-agent-with-nomi ~/.codex/skills/
```

**Cursor** (`~/.cursor/mcp.json` for every project, or `.cursor/mcp.json` in one project;
if the file exists, add `nomi` to its `mcpServers`)

```json
{"mcpServers": {"nomi": {"type": "stdio", "command": "nomi", "args": ["mcp"]}}}
```

The skill needs Cursor 2.4 or later:

```sh
mkdir -p ~/.cursor/skills && cp -R skills/debug-agent-with-nomi ~/.cursor/skills/
```

Cursor also reads skills from `~/.claude/skills/`, so if the skills are already installed
for Claude Code, nothing needs copying. If Cursor cannot start `nomi`, put its full path
(from `which nomi`) in `command`. Check that the server is switched on under Customize in
Cursor's sidebar. Depending on its run mode, Cursor may ask before calling nomi's tools;
they only read.

**Another coding agent that supports MCP**: register `nomi mcp` as a local (stdio)
server, and add the `skills/debug-agent-with-nomi` folder wherever that agent reads
skills.

nomi must be running (step 1). If it runs on another machine, such as a server where
your agent runs, use SSH as the command:

```sh
claude mcp add nomi -s user -- ssh you@server nomi mcp
```

Open a new session in your agent's repository and ask:

- "What went wrong in my agent's last few runs?"
- "Why did run `<trace>` fail?" or "Why did the checker disagree yesterday?"
- "What changed between these two runs?" (for example, before and after a commit)

## See cost and whether a change helped

- **Work items.** Runs that share a `group` (a ticket, a pull request, a conversation)
  appear together under *Work items*, each with its result, failed runs, issues caught,
  tokens and cost.
- **Cost.** nomi shows an estimated cost per run and per work item, calculated only
  from recorded tokens. It ships with a price list for Anthropic, OpenAI and Google
  (Gemini API) models, copied from each provider's pricing page on the date it shows,
  and updated with each nomi release. Each model call is priced at the rate for its
  prompt length (some models cost more over 100K, 200K or 272K tokens), and a price
  that changes on a date applies to runs that started on or after it (UTC). Models
  without a price are shown as unpriced with the reason, never as free, and model
  calls that recorded no tokens make the estimate partial. Anthropic cache writes use
  the 5-minute rate.

  To add a model or use your own rates (a discount, another provider), put them in
  `pricing.json` in the nomi home (`~/.nomi/pricing.json` by default). Each model you
  list overrides the built-in price; a file in another currency replaces the list.
  `cached_input_per_million` prices cache reads and `cache_write_per_million` Anthropic
  cache writes (both default to the input price).
  A model can also have `above` (prices for calls whose prompt is over 100000, 200000
  or 272000 tokens) and `changes` (prices from a date, `"from": "2027-01-01"`).

  ```json
  {"currency": "USD", "models": {
    "my-fine-tuned-model": {"input_per_million": 3, "output_per_million": 15,
                            "cached_input_per_million": 0.3, "cache_write_per_million": 3.75}}}
  ```
- **Versions.** Every run records the commit that ran, so `nomi versions` (or
  ask your coding agent to "compare versions") shows failure and issue rates, tokens and
  cost per commit, flagging versions with too few runs to judge.
- **One agent over time.** The viewer's agent page, and `nomi by-model`, `nomi by-step`
  and `nomi by-day` with `-project` and `-agent` (the MCP tools `usage_by_model`,
  `time_by_step` and `runs_by_day`), show the same three views: model calls, tokens and
  estimated cost by model; recorded step time by step (leaf steps only in the share, so
  nested steps aren't counted twice); and runs, failures, issues, tokens, cost and run
  durations by local day. Each takes `-since` and `-until` and says which runs it covers.

## What gets recorded, and where

- Data stays in your nomi folder, on the machine you run nomi on; agents on other
  machines of yours send to it only if you set that up
  ([where nomi runs](where-nomi-runs.md)). Nothing is sent anywhere else.
- By default, prompts, replies and error messages are recorded, with common credential
  shapes (API keys, tokens, passwords) masked on every route. Set
  `MYAGENT_NOMI_PROFILE=metadata` to record no content from your app, or
  `nomi configure -content omit` to drop content from everything this home
  receives, including frameworks that export their own spans. Full list:
  [what nomi stores](what-is-stored.md).
- nomi deletes runs older than 30 days; `nomi configure -retention-days N`
  changes that (0 keeps everything). `nomi clear-data -confirm` deletes
  everything stored (stop nomi first).
- If nomi is down, hangs or refuses the token, your agent keeps running and exits
  without waiting out a timeout; the SDK logs one line saying how many events were not
  delivered (or that the token was refused, or that setup failed). With either SDK,
  set `MYAGENT_NOMI_SPOOL_DIR` and `MYAGENT_NOMI_SOURCE` for durable delivery,
  which keeps events on disk through an outage (a spool folder per SDK).

## Next

- [Python SDK reference](../sdk/python/README.md)
- [TypeScript SDK reference](../sdk/typescript/README.md)
- [Operating nomi](operating.md): install, home layout, restart and recovery, upgrade
- [Codex](codex.md): recording Codex runs and sessions
- `nomi runs`, `failures`, `work-items`, `versions`, `by-model`, `by-step`, `by-day`,
  `explain -trace ID` and
  `compare -trace A -trace B` give the same evidence as the MCP tools, as JSON in your
  terminal.
