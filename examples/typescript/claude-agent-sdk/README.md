# Claude Agent SDK for TypeScript example

One `query()` with one in-process tool, on `@anthropic-ai/claude-agent-sdk`. Model calls, the prompt and the reply come from the Claude Code program's own telemetry; the tool call comes from nomi's adapter in this process. The order data is made up.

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
   npm install --no-save https://github.com/joshbodunrin/nomi/releases/download/v1.0.0/runnomi-sdk-1.0.0.tgz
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

One run named `answer_customer` in the `nomi-examples` project, agent `claude-agent-sdk`, in the work item `conversation-1`, with the Claude Code interaction and its two model calls, the `lookup_order` tool call with its line of code, and an `answered` decision. The prompt is on the interaction and the reply on the model call that answered (with `NOMI_PROFILE=metadata`, neither is recorded).

In this SDK `options.env` replaces the Claude Code program's environment, so
`agent.mjs` starts it from this process's own. Claude Code keeps its session files in
`.claude-agent/` in this folder, apart from your own Claude Code setup. It is listed in
`.gitignore`.

Guide: [Claude Agent SDK for TypeScript](../../../docs/guides/claude-agent-sdk-typescript.md).
