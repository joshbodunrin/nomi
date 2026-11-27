# OpenAI Agents SDK for JavaScript example

One `runner.run` with one function tool, on `@openai/agents`. `instrument(observer, agents)` records the framework's model and tool calls; `runHooks` gives the tool call its exact call ID. The order data is made up.

## Run it

Needs Node 22 or later, and a nomi home (see [get started](../../../docs/getting-started.md)).

1. Start nomi:

   ```sh
   nomi init
   nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
   nomi start
   ```

2. `runnomi-sdk` is not on npm: the next step installs the release's packed file.

3. In this folder, install the example's packages, then the packed file:

   ```sh
   npm install
   npm install --no-save https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz
   cp .env.example .env
   ```

   `--no-save` leaves `package.json` as it is; run that line again after any later
   `npm install`. Fill in `.env`: your OpenAI API key in `OPENAI_API_KEY`, and for nomi
   `NOMI_ENABLED=1`, `NOMI_ENDPOINT=http://127.0.0.1:4320` and `NOMI_TOKEN_FILE` set to
   the full path of `write-token` in your nomi home (`~/.nomi/write-token` by default).

4. Run it, then open the run in the viewer (`nomi browser -home "$HOME/.nomi"`):

   ```sh
   node --env-file=.env agent.mjs
   ```

The versions in `package.json` are exact, and are the ones nomi's own tests ran with.

## What you should see

One run named `answer_customer` in the `nomi-examples` project, agent `openai-agents`, in the work item `conversation-1`, with the agent, its two turns and model calls, the `lookup_order` tool call, and an `answered` decision. The run lists two workflow names, the Runner's (`Agent workflow`) and the scope's (`support`).

The OpenAI Agents SDK also sends its own traces to OpenAI with your key, as it does
without nomi. Unlike the Python SDK, `OPENAI_AGENTS_DISABLE_TRACING=1` here also stops
the spans nomi records, so leave it unset if you want the run in nomi.

Guide: [OpenAI Agents SDK for JavaScript](../../../docs/guides/openai-agents-js.md).
