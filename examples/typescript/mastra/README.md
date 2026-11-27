# Mastra example

One Mastra agent `generate()` call with one tool, on `@ai-sdk/anthropic`. The model and tool calls come from Mastra's own `OtelExporter`, which `exporterConfig(observer)` points at nomi; `runOptions()` joins Mastra's run to the nomi scope, which adds the work item and a decision, and tells nomi when Mastra aborts the run. `await mastra.observability.flush()` before `await observer.close()` is what delivers Mastra's spans. No OTLP exporter package is needed. The order data is made up.

## Run it

Needs Node 22.13 or later, and a nomi home (see [get started](../../../docs/getting-started.md)).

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
   `npm install`. Fill in `.env`: your Anthropic API key in `ANTHROPIC_API_KEY`, and for nomi
   `NOMI_ENABLED=1`, `NOMI_ENDPOINT=http://127.0.0.1:4320` and `NOMI_TOKEN_FILE` set to
   the full path of `write-token` in your nomi home (`~/.nomi/write-token` by default).

4. Run it, then open the run in the viewer (`nomi browser -home "$HOME/.nomi"`):

   ```sh
   node --env-file=.env agent.mjs
   ```

The versions in `package.json` are exact, and are the ones nomi's own tests ran with.

## What you should see

One run named `answer_customer` in the `nomi-examples` project, agent `mastra`, in the work item `conversation-1`, with Mastra's agent run, its steps, two model calls, the `lookup_order` tool call, and an `answered` decision. Mastra also exports its own processor and chunk spans; they show as plain spans.

Mastra prints one line of its own on stderr, that no storage is configured, with or
without nomi. Mastra's range is narrow: `@mastra/core` 1.85 with `@mastra/otel-exporter`
1.6; outside it `exporterConfig` returns `null`, says so in one line, and nomi records
only the scope and the decision.

Guide: [Mastra](../../../docs/guides/mastra.md).
