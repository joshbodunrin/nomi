# LangChain and LangGraph

One call at startup reaches every chain, agent and graph in the process. Nothing changes
where you invoke them, and your own callbacks and LangSmith keep working. Tested with
langchain-core 1.1.2 to 1.8.4, and langgraph 1.0.2 to 1.2.24 and langchain 1.1.0 to 1.5.2
when installed (`pip install "nomi-sdk[langchain] @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.0/nomi_sdk-1.0.0-py3-none-any.whl"`).

## What is recorded

- Model calls: requested and returned model, tokens, stop reason, the output cap, the
  provider's response ID, and the prompt and reply.
- Tool calls: name, arguments, result, errors, the provider's tool-call ID, and the
  tool function's file, function and line.
- Structure: graph, node, chain, model and tool runs; each LangGraph node as a step;
  retries, interrupts and resumes.
- What your code declares: decisions, issues and side effects.

Not recorded: graph state passed between nodes, anything below a tool's boundary unless
you declare it, and hidden reasoning. Streamed OpenAI calls have no tokens unless the
app sets `stream_usage=True`.

## Add it

```python
from nomi import Observer
from nomi.integrations.langchain import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)                     # once, at startup

with observer.observe("support_turn", workflow="support", group=conversation.id):
    state = graph.invoke(inputs)
```

Example: [examples/langchain](../../examples/langchain/).
Full guide: https://runnomi.com/guides/langchain/
