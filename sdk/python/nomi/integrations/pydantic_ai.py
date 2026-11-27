"""Pydantic AI: its own OpenTelemetry GenAI spans, sent to this nomi in one call.

    observer = Observer.from_env(...)
    instrument(observer)

Pydantic AI writes each agent run, model call and tool call as OpenTelemetry spans
once instrumentation is on. `instrument` switches it on for every agent
(`Agent.instrument_all`) and sets up the export to the observer's nomi (see
`genai_spans.export_spans`: endpoint, authorization, timeout, commit; the write token
goes to the exporter only). Prompts and replies are included when the observer
records content (the `dev` profile) and left out under `metadata`.

What the app set is kept: an application that already called
`Agent.instrument_all(...)` keeps its settings, and one that has its own tracer
provider keeps it, with nomi's exporter added. Instrumentation is on whether nomi is
on or off, so the agent's requests to its model provider are the same either way;
with nomi off the spans are dropped.
"""

from .genai_spans import _note, export_spans


def instrument(observer):
    """Switch on Pydantic AI's instrumentation and send its spans to this nomi.
    Returns True when the spans are exported to this nomi."""
    exported = export_spans(observer)
    try:
        from pydantic_ai import Agent, InstrumentationSettings

        if not Agent._instrument_default:
            client = getattr(observer, "client", None)
            content = bool(getattr(client, "capture_content", False))
            Agent.instrument_all(InstrumentationSettings(include_content=content))
    except Exception as error:
        if getattr(observer, "client", None) is not None:
            _note(observer, "Pydantic AI instrumentation not switched on: " + type(error).__name__)
        return False
    return exported
