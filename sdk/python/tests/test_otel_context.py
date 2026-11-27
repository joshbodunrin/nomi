"""nomi scopes and OpenTelemetry spans share one trace (otel_context)."""
import json

import pytest

pytest.importorskip("opentelemetry.sdk.trace")
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter

from nomi import Client, Observer, otel_context


@pytest.fixture
def otel(monkeypatch):
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    # The framework's provider is the installed one, as in an application.
    monkeypatch.setattr(trace, "get_tracer_provider", lambda: provider)
    return provider.get_tracer("framework"), exporter


@pytest.fixture
def inspector(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda kind, payload: rows.append((kind, payload)))
    yield c, rows
    c.close(0.1)


def starts(rows):
    return {e["metadata"]["name"]: e for e in (json.loads(p) for k, p in rows if k == "lifecycle") if e["kind"] == "start"}


def ids(span):
    ctx = span.get_span_context() if hasattr(span, "get_span_context") else span.context
    return format(ctx.trace_id, "032x"), format(ctx.span_id, "016x")


def test_framework_spans_inside_a_scope_join_its_trace(otel, inspector):
    tracer, exporter = otel
    c, rows = inspector
    with c.observe("turn"):
        with tracer.start_as_current_span("execute_tool issue_refund", attributes={"gen_ai.operation.name": "execute_tool"}) as tool:
            with c.observe("backoffice"):
                pass
    s = starts(rows)
    turn, attempt = s["turn"], s["backoffice"]
    finished = exporter.get_finished_spans()[0]
    # The framework span is a child of the nomi scope, in its trace...
    assert ids(finished) == (turn["trace_id"], ids(finished)[1])
    assert format(finished.parent.span_id, "016x") == turn["span_id"]
    # ...and the nomi attempt inside the framework's tool nests under that span.
    assert attempt["trace_id"] == turn["trace_id"] and attempt["parent_span_id"] == ids(tool)[1]
    # Context is restored after the scope.
    assert not trace.get_current_span().get_span_context().is_valid


def test_scope_inside_a_genai_span_joins_the_framework_trace(otel, inspector):
    tracer, _ = otel
    c, rows = inspector
    with tracer.start_as_current_span("invoke_agent support", attributes={"gen_ai.operation.name": "invoke_agent"}) as agent:
        with c.observe("check_reply"):
            pass
    s = starts(rows)["check_reply"]
    assert (s["trace_id"], s["parent_span_id"]) == ids(agent)


def test_application_trace_is_left_alone(otel, inspector):
    tracer, exporter = otel
    c, rows = inspector
    with tracer.start_as_current_span("POST /support") as request:
        with c.observe("turn"):
            with tracer.start_as_current_span("db query"):
                pass
    s = starts(rows)["turn"]
    # Not merged into the request's trace, and the app's own spans keep their parent.
    assert s["trace_id"] != ids(request)[0] and s["parent_span_id"] == ""
    query = [x for x in exporter.get_finished_spans() if x.name == "db query"][0]
    assert format(query.parent.span_id, "016x") == ids(request)[1]


def test_operation_and_observer_scopes_use_the_bridge(otel, inspector):
    tracer, exporter = otel
    c, rows = inspector
    observer = Observer(c, code=(None, None))
    with observer.observe("turn", workflow="support", group="conv-1", step="reply"):
        with tracer.start_as_current_span("chat m", attributes={"gen_ai.operation.name": "chat"}):
            pass
    with c.operation("op"):
        with tracer.start_as_current_span("chat n"):
            pass
    s = starts(rows)
    spans = {x.name: x for x in exporter.get_finished_spans()}
    assert format(spans["chat m"].parent.span_id, "016x") == s["turn"]["span_id"]
    assert format(spans["chat n"].context.trace_id, "032x") == s["op"]["trace_id"]


def test_without_opentelemetry_nothing_changes(monkeypatch, inspector):
    monkeypatch.setattr(otel_context, "_trace", None)
    c, rows = inspector
    with c.observe("turn"):
        with c.observe("child"):
            pass
    s = starts(rows)
    assert s["child"]["parent_span_id"] == s["turn"]["span_id"] and s["turn"]["parent_span_id"] == ""


def test_without_a_recording_provider_no_scope_is_made_current(inspector):
    # Nothing in the process records spans, so none can be linked; a current span
    # would only be sent on by provider clients as a traceparent header.
    c, rows = inspector
    with c.observe("turn"):
        assert not trace.get_current_span().get_span_context().is_valid
