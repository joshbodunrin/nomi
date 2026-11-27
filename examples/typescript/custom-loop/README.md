# Your own agent loop example (TypeScript)

A hand-written loop on the Anthropic API with the official `@anthropic-ai/sdk` client: the model asks for the `lookup_order` tool, the tool runs, and the model answers. nomi's helpers (`observer.anthropic`, `observer.tool`) wrap the model calls and the tool call. The order data is made up.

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
   `npm install`. Fill in `.env`: your Anthropic API key in `ANTHROPIC_API_KEY`, and for nomi
   `NOMI_ENABLED=1`, `NOMI_ENDPOINT=http://127.0.0.1:4320` and `NOMI_TOKEN_FILE` set to
   the full path of `write-token` in your nomi home (`~/.nomi/write-token` by default).

4. Run it, then open the run in the viewer (`nomi browser -home "$HOME/.nomi"`):

   ```sh
   node --env-file=.env agent.mjs
   ```

The versions in `package.json` are exact, and are the ones nomi's own tests ran with.

## What you should see

One run named `answer_customer` in the `nomi-examples` project, agent `custom-loop`, in the work item `conversation-1`, with two model calls (each with its tokens, stop reason and line of code), the `lookup_order` tool call with its arguments and result, and an `answered` decision.

Guide: [Your own agent loop in TypeScript](../../../docs/guides/custom-loop-typescript.md).
