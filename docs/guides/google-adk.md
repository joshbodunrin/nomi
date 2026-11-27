# Google ADK

Google ADK writes its own OpenTelemetry spans. Point its exporter at nomi's receiver and
model and tool calls are recorded with no nomi code. Add the Python SDK only for
decisions and side effects. Tested with google-adk 2.15.0 (Gemini) and a test app.

## What is recorded

- From the framework's spans: model calls (requested and returned model, tokens, the
  output cap, and the prompt and reply when content is on) and tool calls (name,
  arguments and result when content is on, errors raised out of the tool). Each ADK
  session is a work item.
- With the Python SDK's `observe` scope: the framework's spans join that run, and your
  decisions, issues and side effects sit beside them.

## Add it

Export the spans to the receiver (endpoint and write token from your nomi home). Use the
traces endpoint, not the general `OTEL_EXPORTER_OTLP_ENDPOINT`: for the general one ADK
also starts metrics and logs exporters, which nomi doesn't take, and which add many
seconds to a run when nomi is down. Keep the timeout, so a nomi that is down or hanging
costs nothing you'd notice.

```sh
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4320/v1/traces
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$(cat "$HOME/.nomi/write-token")"
export OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5
export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY   # content is off by default
```

```python
from google.adk.telemetry.setup import maybe_set_otel_providers

maybe_set_otel_providers()   # adk web and adk api_server already call it
```

Optionally, for decisions (no `instrument` call; the framework already traces):

```python
observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")

with observer.observe("support_turn", workflow="support", group=session_id):
    for event in runner.run(user_id=user_id, session_id=session_id, new_message=message):
        ...
    observer.decision("refund_approved", f"order {order_id}")
```

Not recorded: the response ID; code locations; success (steps that worked are
unspecified). A tool error your tool returns to the model as a result is an ordinary
result, not an error. The tool-call IDs in a model call's output are ADK's placeholders
and differ from the tool steps' IDs.

Full guide: https://runnomi.com/guides/google-adk/
