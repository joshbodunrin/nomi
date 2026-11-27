import asyncio
import json
import threading

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span

from nomi import Client


def test_manual_failure_isolation_parentage_usage(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(
        c, "_enqueue", lambda kind, payload: rows.append((kind, payload))
    )
    with c.observe("root", {"assignment_id": "synthetic"}):
        with c.observe("model", {"type": "response"}) as data:
            data.update(model="fixture", usage={"input_tokens": 7, "output_tokens": 0})
        with pytest.raises(asyncio.CancelledError):
            with c.observe("cancel"):
                raise asyncio.CancelledError()
    starts = [json.loads(p) for k, p in rows if k == "lifecycle"]
    assert starts[1]["parent_span_id"] == starts[0]["span_id"]
    assert any(r["kind"] == "cancelled" for r in starts)
    spans = [Span.FromString(p) for k, p in rows if k == "traces"]
    meta = json.loads(spans[0].attributes[0].value.string_value)
    assert meta["framework"] == "manual/1" and meta["usage"]["output_tokens"] == 0
    assert meta["duration_monotonic_ns"] >= 0
    monkeypatch.setattr(
        c,
        "completed",
        lambda *a, **k: (_ for _ in ()).throw(ValueError("telemetry failure")),
    )
    with c.observe("succeed"):
        pass
    with pytest.raises(RuntimeError, match="application"):
        with c.observe("fail"):
            raise RuntimeError("application")
    c.close(0.1)


def test_byte_bound_includes_inflight_and_outage(monkeypatch):
    gate = threading.Event()
    monkeypatch.setattr(Client, "_send", lambda *a: gate.wait(1) and False)
    c = Client(
        "http://127.0.0.1:1",
        "x" * 32,
        "fixture",
        queue_size=100,
        max_event_bytes=1024,
        max_queue_bytes=2048,
        batch_size=1,
    )
    for i in range(100):
        c._enqueue("lifecycle", b"x" * 1000)
    d = c.diagnostics()
    assert d["queued_bytes"] <= 2048 and d["enqueued"] == 2 and d["dropped"] == 98
    assert not c.close(0.01)
    gate.set()
    c._worker.join(2)


def test_oversize_and_concurrent_context(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)))

    def run():
        with c.observe("root"):
            with c.observe("child"):
                pass

    workers = [threading.Thread(target=run) for _ in range(8)]
    for t in workers:
        t.start()
    for t in workers:
        t.join()
    starts = [json.loads(p) for k, p in rows if k == "lifecycle"]
    assert len({r["trace_id"] for r in starts}) == 8
    before = len(rows)
    with c.observe("oversize", {"secret": "x" * 1000000}):
        pass
    assert len(rows) == before and c.diagnostics()["callback_errors"] > 0
    c.close(0.1)
