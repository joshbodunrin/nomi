import asyncio
import json

from agents.tracing import TracingProcessor, set_trace_processors
from scenarios import scenario

from nomi import Client
from nomi.integrations.openai_agents import instrument


class Recorder(TracingProcessor):
    """Records the traces that start while it is installed. Since openai-agents 0.24 a
    cancelled tool's span can end after its trace has ended, so a span from an earlier
    run may arrive later; it belongs to that run, not this one."""

    def __init__(self):
        self.events = []
        self.traces = set()

    def on_trace_start(self, trace):
        self.traces.add(trace.trace_id)
        self.events.append(["trace_start", trace.export()])

    def on_trace_end(self, trace):
        self.events.append(["trace_end", trace.export()])

    def on_span_start(self, span):
        if span.trace_id in self.traces:
            self.events.append(["span_start", span.export()])

    def on_span_end(self, span):
        if span.trace_id in self.traces:
            self.events.append(["span_end", span.export()])

    def force_flush(self):
        pass

    def shutdown(self):
        pass


async def settle(kind):
    """A cancelled tool's span ends shortly after the run returns (openai-agents 0.24)."""
    if kind in ("cancel", "timeout"):
        await asyncio.sleep(0.1)


def client(**kwargs):
    return Client("http://127.0.0.1:1", "x" * 32, "test", retries=0, **kwargs)


async def test_noninterference_and_capabilities():
    for kind in (
        "model",
        "tool",
        "handled",
        "propagated",
        "cancel",
        "timeout",
        "nested",
    ):
        baseline = Recorder()
        set_trace_processors(
            [baseline]
        )  # test harness removes default network exporter only
        expected = await scenario(kind)
        await settle(kind)
        assert expected["outcome"] == {
            "propagated": "UserError",
            "cancel": "CancelledError",
            "timeout": "TimeoutError",
        }.get(kind, "fixture-answer")
        record = Recorder()
        set_trace_processors([record])
        with client() as c:
            assert instrument(c) is instrument(c)
            actual = await scenario(kind)
            await settle(kind)
            assert actual == expected
            assert [e[0] for e in baseline.events] == [e[0] for e in record.events]
            assert c.diagnostics()["callback_errors"] == 0
        ends = [e[1] for e in record.events if e[0] == "span_end"]
        functions = [e for e in ends if e["span_data"]["type"] == "function"]
        if kind == "handled":
            assert functions[0]["error"]["message"] == "Error running tool (non-fatal)"
        if kind == "propagated":
            assert functions[0]["error"]["message"] == "Error running tool"
        if kind in ("cancel", "timeout"):
            assert functions[0]["error"] is None
        starts = [e[1] for e in record.events if e[0] == "span_start"]
        assert all(e["started_at"] and not e["ended_at"] for e in starts)
        assert all(e["started_at"] and e["ended_at"] for e in ends)


async def test_disabled_content_and_concurrent():
    r = Recorder()
    set_trace_processors([r])
    with client(capture_content=True) as c:
        instrument(c)
        await scenario("tool", disabled=True)
        assert r.events == []
        assert c.diagnostics()["enqueued"] == 0
        await scenario("tool", content=False)
        ends = [e[1] for e in r.events if e[0] == "span_end"]
        assert all(e["span_data"].get("input") is None for e in ends)
        assert all(e["span_data"].get("output") is None for e in ends)
        r.events.clear()
        await asyncio.gather(*(scenario("tool") for _ in range(10)))
        starts = [e[1] for e in r.events if e[0] == "span_start"]
        trace_ids = {e["trace_id"] for e in starts}
        assert len(trace_ids) == 10
        by_span = {e["id"]: e for e in starts}
        for e in starts:
            if e["parent_id"]:
                assert by_span[e["parent_id"]]["trace_id"] == e["trace_id"]
        assert c.diagnostics()["callback_errors"] == 0


async def test_content_filtered_before_queue():
    r = Recorder()
    set_trace_processors([r])
    c = client()
    sent = []
    c._send = lambda kind, payload: sent.append((kind, payload)) or True
    instrument(c)
    await scenario("handled")
    assert await c.aflush()
    c.close()
    raw = b"".join(p for _, p in sent)
    assert b"fixture-input" not in raw
    assert b"fixture-tool-error" not in raw
    assert b"fixture-answer" not in raw
    assert b"9007199254740993" in raw
    assert b"metadata_only" in raw


async def test_fixture_recording(tmp_path):
    """Fixture generation is explicit, never records external agents."""
    import os

    fixtures = {}
    for kind in (
        "model",
        "tool",
        "handled",
        "propagated",
        "cancel",
        "timeout",
        "nested",
    ):
        r = Recorder()
        set_trace_processors([r])
        result = await scenario(kind)
        # Canonical aliases remove random IDs/timestamps; preserve relationships/order/fields.
        ids = {}

        # A field set to None counts as absent: the openai client's types add optional
        # fields (`async_` on a tool call) from one openai release to the next.
        def sanitize(value):
            if isinstance(value, dict):
                return {
                    k: (
                        "<timestamp>"
                        if k in ("started_at", "ended_at") and v
                        else sanitize(v)
                    )
                    for k, v in value.items()
                    if v is not None
                }
            if isinstance(value, list):
                return [sanitize(v) for v in value]
            if isinstance(value, str) and value.startswith(("trace_", "span_")):
                return ids.setdefault(value, "id-" + str(len(ids) + 1))
            return value

        fixtures[kind] = {"result": result, "callbacks": sanitize(r.events)}
    from importlib.metadata import version
    from pathlib import Path

    # One reviewed recording per minor release: the raw callbacks change shape between
    # releases (a new span field, a renamed type), so each accepted minor release has
    # its own, reviewed against the previous one before it is recorded.
    minor = ".".join(version("openai-agents").split(".")[:2])
    dest = Path(__file__).resolve().parent / f"fixtures/framework-{minor}.json"
    if os.environ.get("NOMI_WRITE_FIXTURES"):
        dest.write_text(json.dumps(fixtures, indent=2) + "\n")
    else:
        assert dest.exists(), f"no reviewed recording for openai-agents {minor}; review the callbacks, then record with NOMI_WRITE_FIXTURES=1"
        assert json.loads(dest.read_text()) == fixtures


async def test_existing_batch_exporter_is_preserved():
    from agents.tracing.processor_interface import TracingExporter
    from agents.tracing.processors import BatchTraceProcessor

    class LocalExporter(TracingExporter):
        def __init__(self):
            self.items = []

        def export(self, items):
            self.items.extend(item.export() for item in items)

    exporter = LocalExporter()
    batch = BatchTraceProcessor(exporter)
    set_trace_processors([batch])
    try:
        with client() as c:
            instrument(c)
            await scenario("tool")
            batch.force_flush()
            assert len(exporter.items) == 8  # trace, task, agent, two turns, two model calls, tool
            assert any(
                i.get("span_data", {}).get("output") == "fixture-tool-result"
                for i in exporter.items
            )
    finally:
        batch.shutdown()


async def test_observer_never_stringifies_application_output():
    from agents.tracing import function_span, trace

    set_trace_processors([])

    class Result:
        def __str__(self):
            raise AssertionError("observer invoked application code")

    with client(capture_content=True) as c:
        sent = []
        c._send = lambda kind, payload: sent.append(payload) or True
        instrument(c)
        with trace("fixture"):
            with function_span("fixture") as span:
                span.span_data.output = Result()
        assert c.flush()
        assert c.diagnostics()["callback_errors"] == 0
        assert b"unsupported_object_no_stringification" in b"".join(sent)
