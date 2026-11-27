"""Google ADK: its own OpenTelemetry GenAI spans, sent to this nomi in one call.

    observer = Observer.from_env(...)
    instrument(observer)

ADK writes each agent run, model call and tool call as OpenTelemetry spans through
the global tracer provider. `instrument` sets up that provider's export to the
observer's nomi (see `genai_spans.export_spans`: the traces endpoint only, so ADK
starts no metrics or logs exporter; authorization, timeout, commit; the write token
goes to the exporter only). Call it at startup, before the agent runs; with `adk web`
or `adk api_server`, at the top of the module that defines the agent.

ADK leaves prompts, replies, tool arguments and results out unless
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` says otherwise. When the
observer records content (the `dev` profile) and the app has not set that variable,
`instrument` sets it to `SPAN_ONLY` for this process; under `metadata` it is left
alone. The variable holds no secret.

What the app set is kept: its own tracer provider (nomi's exporter is added to it)
and its own content setting. The tracer provider is there whether nomi is on or off,
so the agent's requests to its model provider are the same either way; with nomi off
the spans are dropped.
"""

import os

from .genai_spans import export_spans

CONTENT = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT"


def instrument(observer):
    """Send ADK's spans to this nomi. Returns True when they are exported to it."""
    exported = export_spans(observer)
    client = getattr(observer, "client", None)
    if exported and getattr(client, "capture_content", False) and not os.environ.get(CONTENT):
        os.environ[CONTENT] = "SPAN_ONLY"
    return exported
