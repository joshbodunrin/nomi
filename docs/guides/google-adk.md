# Google ADK

Google ADK writes its own OpenTelemetry spans. One call sends them to nomi's receiver,
and model and tool calls are recorded; the Python SDK's scope adds decisions and side
effects. Tested with google-adk 2.15.0 and a test app, and nomi-sdk 1.0.1
(`pip install "nomi-sdk @ https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/nomi_sdk-1.0.1-py3-none-any.whl"`).

## What is recorded

- From the framework's spans: model calls (requested and returned model, tokens, the
  output cap, and the prompt and reply when content is on) and tool calls (name,
  arguments and result when content is on, errors raised out of the tool). Each ADK
  session is a work item.
- With the Python SDK's `observe` scope: the framework's spans join that run, and your
  decisions, issues and side effects sit beside them.

## Add it

```python
from nomi import Observer
from nomi.integrations.google_adk import instrument

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")
instrument(observer)      # once, at startup; with `adk web`, at the top of the agent's module

with observer.observe("support_turn", workflow="support", group=session_id):
    for event in runner.run(user_id=user_id, session_id=session_id, new_message=message):
        ...
    observer.decision("refund_approved", f"order {order_id}")
```

`instrument(observer)` sets ADK's span exporter up for this nomi: the endpoint and the
token come from the observer (which reads `NOMI_ENDPOINT` and the token file), only
traces are exported (ADK starts no metrics or logs exporter, which nomi doesn't take),
the export timeout is short, so a nomi that is down or hanging costs under a second,
and the commit is recorded. Nothing is set where you launch the agent. ADK leaves
content out by default; under the `dev` profile `instrument` sets
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY` for the process unless
you set that variable yourself. Your own tracer provider, if you have one, is kept and
nomi's exporter is added to it.

The tracing is on whether nomi is on or off, so your agent's requests to its model
provider are the same either way (with a framework's spans recorded, the provider
client adds a `traceparent` header). With nomi off the spans are dropped.

## Without the SDK

An application that takes no nomi code can still send the spans: call
`google.adk.telemetry.setup.maybe_set_otel_providers()` at startup (`adk web` and
`adk api_server` already do) and set the exporter's variables where the agent is
launched. Use the traces endpoint, not the general `OTEL_EXPORTER_OTLP_ENDPOINT`: for
the general one ADK also starts metrics and logs exporters, which nomi doesn't take,
and which add many seconds to a run when nomi is down. Decisions and side effects are
then not recorded.

```sh
export OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=http://127.0.0.1:4320/v1/traces
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20$(cat "$HOME/.nomi/write-token")"
export OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=0.5
export OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY   # content is off by default
```

Not recorded: the response ID; code locations; success (steps that worked are
unspecified). A tool error your tool returns to the model as a result is an ordinary
result, not an error. The tool-call IDs in a model call's output are ADK's placeholders
and differ from the tool steps' IDs.

Full guide: https://runnomi.com/guides/google-adk/
