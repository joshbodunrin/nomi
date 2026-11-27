# Integration guides

One short page per integration: what nomi records, the few lines to add, and a link to
the full guide or notes. Most have a runnable example in [examples](../../examples/).

## Python

- [Custom Loop](custom-loop.md): any provider, through the Python SDK's helpers
- [OpenAI Agents SDK](openai-agents.md)
- [LangChain and LangGraph](langchain.md)
- [Claude Agent SDK](claude-agent-sdk.md)
- [Pydantic AI](pydantic-ai.md)
- [Google ADK](google-adk.md)
- [Local Model](local-models.md): Ollama, through any of the Python routes
- [Codex](../codex.md): Codex runs from your own code, or sessions you run yourself

## TypeScript

The TypeScript SDK (`runnomi-sdk` 1.0.0) is not on npm: it is installed from the release's
packed file ([install](../../sdk/typescript/README.md#install)). Every route needs Node 22 or
later (Mastra 22.13).

- [Custom Loop](custom-loop-typescript.md): any provider, through the TypeScript SDK's helpers
- [Vercel AI SDK](vercel-ai-sdk.md): its spans plus the SDK, or spans only
- [OpenAI Agents SDK for JavaScript](openai-agents-js.md)
- [LangChain.js and LangGraph.js](langchain-js.md)
- [Claude Agent SDK for TypeScript](claude-agent-sdk-typescript.md)
- [Mastra](mastra.md): its spans plus the SDK

Every guide assumes nomi is running and the SDK is installed: see
[get started](../getting-started.md).
