# Local Model

For an agent whose model runs on your machine. This page was written from runs against
**Ollama** (0.40.17, with `qwen2.5:0.5b` and `deepseek-r1:1.5b`) on the four routes
below. Other local or OpenAI-compatible servers were not run; the same code is likely
to work with them, but what they record is untested.

nomi does not change how your agent talks to the model: nothing wraps or patches the
model client, and the agent runs the same with nomi on, off or down.

## What is recorded, and what reads as unknown

- **Steps, tool calls, timings, tokens, replies**: as with a hosted model, on every
  route below.
- **Cost: unknown.** nomi has no price for a local model. Its calls show as
  `unpriced (<model>)`, never as $0. On the agent page, a total that mixes priced and
  local calls names the unpriced models; the average cost per run is over the runs with
  a priced cost ("6 of 12 runs priced"); and each model's share of the cost is unknown,
  because the whole is not known. To price a local model, add it to `pricing.json` in
  the nomi home.
- **Provider: shown as the endpoint.** A model call made through an OpenAI-format client
  (the `openai` Python client, OpenAI Agents' Chat Completions model, LangChain's
  `ChatOpenAI`) pointed somewhere other than api.openai.com shows provider **unknown**
  and **Sent to** the address it went to, such as `127.0.0.1:11434`. nomi does not name
  a provider from an address, a port or a model name. Ollama's own clients
  (`ollama`, `ChatOllama`) and Pydantic AI's `OllamaProvider` say `ollama`.
- **Tokens: sometimes unknown.** A streamed reply that carries no usage has tokens
  unknown, never zero. OpenAI Agents and `ChatOpenAI` streaming against Ollama report
  none; `ChatOllama` and Pydantic AI do.
- **Stop reason**: recorded where the route reports it. On OpenAI Agents' Chat
  Completions model it is "not reported on this route".
- **Reasoning text** (thinking models such as deepseek-r1): kept apart from the reply
  and shown after it, where the route passes it on (below). It follows the reply's
  content rules: dev profile only, dropped by `nomi configure -content omit`.
- **A stream cut off partway**: through Ollama's native API the model call fails with
  the server's error. Through its OpenAI-compatible endpoint the stream ends silently
  and the app gets an empty reply; nomi then records what the reply lacked ("the reply
  ended without finish reason, content, tool calls, usage").

Not recorded: when the first token arrived.

## Set up Ollama and nomi

```sh
ollama serve &                        # or open the Ollama app
ollama pull qwen2.5:0.5b              # use a model whose `ollama show` lists "tools"
nomi init
nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
nomi start
```

Then the SDK's environment, as in [get started](../getting-started.md).

## Your own loop (the Python SDK)

With Ollama's `ollama` client, observe each call with `model_call()` and finish it once
the reply is in, streamed or not:

```python
with observer.model_call(model, provider="ollama", input=messages, max_output_tokens=cap) as call:
    last, text, thinking = None, "", ""
    for chunk in client.chat(model=model, messages=messages, tools=tools, stream=True,
                             options={"num_predict": cap}):
        text += chunk.message.content or ""
        thinking += chunk.message.thinking or ""
        last = chunk
    call.finish(output=text, reasoning=thinking or None,
                usage={"prompt_eval_count": last.prompt_eval_count, "eval_count": last.eval_count},
                returned_model=last.model, status=last.done_reason)
```

`finish(usage=)` reads Ollama's `prompt_eval_count` and `eval_count` as input and output
tokens; a name it does not read is named on the step, never silently dropped.

With the `openai` client on Ollama's OpenAI-compatible endpoint,
`observer.chat_completions(client.chat.completions.create, request, provider="ollama")`
records a call that is not streamed, including the reasoning the server returns. A
streamed call through it is recorded with no reply, tokens or end ("reply not
observed"): to record a stream, use `model_call()` as above.

## OpenAI Agents SDK

Ollama has no Responses API, so use the Chat Completions model:

```python
from agents import OpenAIChatCompletionsModel
from openai import AsyncOpenAI

model = OpenAIChatCompletionsModel(
    model="qwen2.5:0.5b",
    openai_client=AsyncOpenAI(api_key="ollama", base_url="http://127.0.0.1:11434/v1"),
)
```

`instrument(observer)` and `run_hooks(observer)` as in the
[OpenAI Agents guide](openai-agents.md). `Runner.run` and `Runner.run_streamed` are both
recorded. Shown as unknown on this route: the provider (the endpoint is shown), the
returned model, the stop reason, and tokens on a stream (pass
`ModelSettings(include_usage=True)` to have them sent). Reasoning text is not passed on.
Without an OpenAI key the framework prints `OPENAI_API_KEY is not set, skipping trace
export`, with or without nomi.

## LangChain and LangGraph

```python
from langchain_ollama import ChatOllama

model = ChatOllama(model="qwen2.5:0.5b", base_url="http://127.0.0.1:11434", num_predict=1024)
```

`instrument(observer)` as in the [LangChain guide](langchain.md). `ChatOllama` records
the provider, tokens (streamed too) and stop reason. Its reasoning text is recorded
only with `ChatOllama(..., reasoning=True)`; by default `ChatOllama` discards it.

`ChatOpenAI(model=..., base_url="http://127.0.0.1:11434/v1", api_key="ollama")` also
works; its provider shows as unknown with the endpoint, a stream has tokens unknown, and
`langchain-openai` drops Ollama's reasoning field, so none is recorded. Code that sets
`model.model_kwargs` (for example, provider metadata in a middleware) fails on
`ChatOllama`, which has no such field.

## Pydantic AI

```python
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.ollama import OllamaProvider

model = OpenAIChatModel("qwen2.5:0.5b", provider=OllamaProvider(base_url="http://127.0.0.1:11434/v1"))
```

Send its spans to nomi as in the [Pydantic AI guide](pydantic-ai.md), with the export
timeout. Provider, tokens (streamed too), stop reason and reasoning text are recorded.
If the process ends before the framework's spans are sent, the run says model calls
may be missing.
