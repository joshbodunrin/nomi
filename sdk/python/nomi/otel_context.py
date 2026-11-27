"""Join nomi scopes and OpenTelemetry spans into one trace, so one run.

Frameworks that write their own OpenTelemetry GenAI spans (Pydantic AI, Google ADK)
take their trace from the OpenTelemetry context. nomi scopes take theirs from
the SDK's own context. Without this bridge an `observe` scope around a framework run,
and the decisions made in it, land in one run and the framework's model and tool
calls in another.

Two directions, both only when `opentelemetry-api` is importable:

- A nomi root scope opened while no OpenTelemetry span is current becomes the
  current OpenTelemetry span (non-recording, sampled, same trace and span IDs), so
  framework spans started inside it are its children. Only when a tracer provider
  that records is installed: without one no framework span can exist to be linked,
  and a current span would be propagated by provider clients (anthropic, openai) as a
  `traceparent` header on every request to the model provider, which nomi must not
  add. (The Claude Agent SDK adapter passes the scope to Claude Code itself.)
- A nomi scope opened below a current OpenTelemetry span takes that span as its
  parent when the span is in the scope's own trace (for example `observer.tool(...)`
  inside a framework's tool call), or, with no nomi scope open, when the span is
  a GenAI span (it carries `gen_ai.operation.name`). Only recording spans are taken;
  the bridge's own spans are non-recording.

An application's own spans from other traces (an HTTP request span, say) are never
re-parented and never merged into a run. Every call fails open.
"""

try:
    from opentelemetry import context as _context
    from opentelemetry import trace as _trace
    from opentelemetry.trace import NonRecordingSpan, SpanContext, TraceFlags
except Exception:  # opentelemetry-api not installed
    _trace = None  # type: ignore[assignment]  # checked before every use


def _current():
    """The current OpenTelemetry span and its (trace, span) IDs as hex, or None."""
    span = _trace.get_current_span()
    ctx = span.get_span_context()
    if not ctx.is_valid:
        return None
    return span, format(ctx.trace_id, "032x"), format(ctx.span_id, "016x")


def recording_provider():
    """True when the global tracer provider is a real one (an SDK provider), not the
    default proxy or a no-op."""
    if _trace is None:
        return False
    try:
        provider = _trace.get_tracer_provider()
        return not isinstance(provider, (_trace.ProxyTracerProvider, _trace.NoOpTracerProvider))
    except Exception:
        return False


def foreign():
    """True when a valid OpenTelemetry span from some trace is current (the
    application's own tracing), regardless of nomi."""
    if _trace is None:
        return False
    try:
        return _current() is not None
    except Exception:
        return False


def parent(inspector_trace=None, inspector_span=None):
    """(trace, parent span) a nomi scope should use instead of its default.

    With a nomi scope open, pass its trace and span: a framework span inside it
    becomes the parent. With none open, a current GenAI span is adopted. Otherwise None.
    """
    if _trace is None:
        return None
    try:
        current = _current()
        if current is None:
            return None
        span, trace, span_id = current
        # Only a span someone is recording; the bridge's own spans never are.
        if not span.is_recording():
            return None
        if inspector_trace is not None:
            if trace == inspector_trace and span_id != inspector_span:
                return trace, span_id
            return None
        attributes = getattr(span, "attributes", None) or {}
        if "gen_ai.operation.name" in attributes:
            return trace, span_id
    except Exception:
        pass
    return None


def attach(trace, span):
    """Make a nomi scope the current OpenTelemetry span; a token, or None.

    Only when no OpenTelemetry span is current or the current one is in the same
    trace, so an application's own trace is left alone.
    """
    if _trace is None:
        return None
    try:
        if not recording_provider():
            return None
        current = _current()
        if current is not None and current[1] != trace:
            return None
        ctx = SpanContext(int(trace, 16), int(span, 16), is_remote=False, trace_flags=TraceFlags(TraceFlags.SAMPLED))
        return _context.attach(_trace.set_span_in_context(NonRecordingSpan(ctx)))
    except Exception:
        return None


def detach(token):
    if token is None:
        return
    try:
        _context.detach(token)
    except Exception:
        pass
