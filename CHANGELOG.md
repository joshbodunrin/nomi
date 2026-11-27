# Changelog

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
