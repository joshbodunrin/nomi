# Pydantic AI

Pydantic AI writes its own OpenTelemetry spans. Point its exporter at nomi's receiver
and model and tool calls are recorded with no nomi code. Add the Python SDK only for
decisions and side effects. Tested with pydantic-ai-slim 2.69.0.

## What is recorded

- From the framework's spans: model calls (model, tokens, stop reason, and the prompt and
  reply unless you turn content off) and tool calls (name, arguments, result, errors).
- With the Python SDK's `observe` scope: the framework's spans join that run, and your
  decisions, issues and side effects sit beside them.

## Add it

Export the spans to the receiver (endpoint and write token from your nomi home):

```sh
export OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4320
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$(cat "$HOME/.nomi/write-token")"
export OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5   # a nomi that is down or hanging then costs under a second
```

```python
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from pydantic_ai import Agent

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)
Agent.instrument_all()
```

Optionally, for decisions (no `instrument` call; the framework already traces):

```python
observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")

with observer.observe("support_turn", workflow="support", group=conversation_id):
    result = await agent.run(text, conversation_id=conversation_id)
    observer.decision("refund_approved", f"order {order_id}")
```

Example: [examples/pydantic-ai](../../examples/pydantic-ai/).
Full guide: https://runnomi.com/guides/pydantic-ai/
