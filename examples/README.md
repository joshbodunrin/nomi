# Examples

Small runnable agents, one per integration. Each asks about one made-up order, calls
one tool and answers, so each run shows a model call, a tool call and a decision.

## Python

| Example | Framework | Needs |
| --- | --- | --- |
| [custom-loop](custom-loop/) | your own loop on the Anthropic API | Anthropic API key |
| [openai-agents](openai-agents/) | OpenAI Agents SDK | OpenAI API key |
| [langchain](langchain/) | LangChain (`create_agent`) | Anthropic API key |
| [claude-agent-sdk](claude-agent-sdk/) | Claude Agent SDK | Anthropic API key |
| [pydantic-ai](pydantic-ai/) | Pydantic AI | Anthropic API key |

Each folder has a README, a `requirements.txt` and a `.env.example`. Copy
`.env.example` to `.env` and fill it in; `.env` stays out of git.

## TypeScript

| Example | Framework | Needs |
| --- | --- | --- |
| [typescript/custom-loop](typescript/custom-loop/) | your own loop on the Anthropic API (`@anthropic-ai/sdk`) | Anthropic API key, Node 22 |
| [typescript/vercel-ai-sdk](typescript/vercel-ai-sdk/) | Vercel AI SDK (`ai`): its spans plus the SDK | Anthropic API key, Node 22 |
| [typescript/openai-agents](typescript/openai-agents/) | OpenAI Agents SDK for JavaScript (`@openai/agents`) | OpenAI API key, Node 22 |
| [typescript/langchain](typescript/langchain/) | LangChain.js (`createAgent`) | Anthropic API key, Node 22 |
| [typescript/claude-agent-sdk](typescript/claude-agent-sdk/) | Claude Agent SDK for TypeScript | Anthropic API key, Node 22 |
| [typescript/mastra](typescript/mastra/) | Mastra: its spans plus the SDK | Anthropic API key, Node 22.13 |

Each folder has a README, a `package.json` with exact versions, one `agent.mjs` and a
`.env.example`. The TypeScript SDK is not on npm: each README builds and packs it from
[`sdk/typescript`](../sdk/typescript/README.md#install) and installs the packed file.
Run an example with `node --env-file=.env agent.mjs`; `.env`, `node_modules` and the
lockfile stay out of git.

The TypeScript examples were checked against a local stand-in for the provider's API
(the client's base URL pointed at a fixture server), not against the real API, and on
Node 22.13 only.

The examples are under the [Apache License 2.0](LICENSE), so you can copy them into
your own code.
