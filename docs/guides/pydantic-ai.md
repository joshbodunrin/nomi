# Pydantic AI

Pydantic AI writes its own OpenTelemetry spans. One call sends them to nomi's receiver,
and model and tool calls are recorded; the Python SDK's scope adds decisions and side
effects. Tested with pydantic-ai-slim 2.69.0 and nomi-sdk 1.0.1
(`pip install "nomi-sdk @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"`,
beside `opentelemetry-sdk` and `opentelemetry-exporter-otlp-proto-http`).

## What is recorded

- From the framework's spans: model calls (model, tokens, stop reason, and the prompt and
  reply unless content is off) and tool calls (name, arguments, result, errors).
- With the Python SDK's `observe` scope: the framework's spans join that run, and your
  decisions, issues and side effects sit beside them.

## Add it

```python
from nomi import Observer
from nomi.integrations.pydantic_ai import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)      # once, at startup

with observer.observe("support_turn", workflow="support", group=conversation_id):
    result = await agent.run(text, conversation_id=conversation_id)
    observer.decision("refund_approved", f"order {order_id}")
```

`instrument(observer)` switches on Pydantic AI's instrumentation for every agent and
sets its span exporter up for this nomi: the endpoint and the token come from the
observer (which reads `NOMI_ENDPOINT` and the token file), the export timeout is short,
so a nomi that is down or hanging costs under a second, and the commit is recorded.
Nothing is set where you launch the agent. Prompts and replies are included under the
`dev` profile and left out under `metadata`. What you set yourself is kept: your own
tracer provider (nomi's exporter is added to it) and your own
`Agent.instrument_all(...)` settings.

The instrumentation is on whether nomi is on or off, so your agent's requests to its
model provider are the same either way (with a framework's spans recorded, the provider
client adds a `traceparent` header). With nomi off the spans are dropped.

## Without the SDK

An application that takes no nomi code can still send the spans: set up Pydantic AI's
tracing yourself (`Agent.instrument_all()` and a tracer provider with
`BatchSpanProcessor(OTLPSpanExporter())`) and set the exporter's variables where the
agent is launched. Decisions and side effects are then not recorded.

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4320
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$(cat "$HOME/.nomi/write-token")"
export OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5   # a nomi that is down or hanging then costs under a second
```

Example: [examples/pydantic-ai](../../examples/pydantic-ai/).
Full guide: https://runnomi.com/guides/pydantic-ai/
