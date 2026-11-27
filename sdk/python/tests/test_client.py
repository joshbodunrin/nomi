import asyncio
import json
import os
import threading

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span
from test_framework import client

from nomi import Client
from nomi.client import now


def test_overflow_and_bounded_shutdown():
    gate = threading.Event()

    class Blocked(Client):
        def _work(self):
            gate.wait()

    c = Blocked("http://127.0.0.1:1", "x" * 32, "test", queue_size=2)
    try:
        for _ in range(100):
            with c.operation("fixture"):
                pass
        d = c.diagnostics()
        assert d["queued"] == d["high_water"] == 2
        assert d["dropped"] == 198
        assert not c.close(timeout=0.01)
    finally:
        gate.set()
        c._worker.join(1)


def test_outage_and_exceptions():
    c = client()
    with pytest.raises(ValueError, match="application"):
        with c.operation("raises"):
            raise ValueError("application")
    # nomi is unreachable: the events are held, not dropped.
    assert not c.flush(0.3)
    assert c.diagnostics()["delivery_failed"] == 0
    # Closing gives up on them, and they count as lost.
    assert not c.close(0.3)
    c._worker.join(2)
    d = c.diagnostics()
    assert d["delivery_failed"] == 2 and d["lost_since_boot"] == 2


def test_truncation_and_unknown_usage():
    with client() as c:
        assert "usage" not in c.metadata({"type": "function"})
        assert c.metadata({"type": "manual", "name": "x" * 50000})["truncated"]


@pytest.mark.skipif(not hasattr(os, "fork"), reason="Unix fork contract")
def test_fork_invalidates_inherited_worker():
    with client() as c:
        read, write = os.pipe()
        pid = os.fork()
        if pid == 0:
            os.close(read)
            # Must not acquire inherited locks or enqueue to nonexistent worker.
            with c.operation("child"):
                pass
            ok = c.diagnostics().get("fork_invalid") and not c.flush() and not c.close()
            os.write(write, b"yes" if ok else b"no")
            os._exit(0)
        os.close(write)
        assert os.read(read, 10) == b"yes"
        os.close(read)
        os.waitpid(pid, 0)


async def test_async_flush_and_context_cleanup():
    async with client() as c:
        with pytest.raises(asyncio.CancelledError):
            with c.operation("cancel"):
                raise asyncio.CancelledError()
        # nomi is unreachable, so the span is held and flush reports it pending.
        assert await c.aflush(0.2) is False


def test_retry_identical_bytes_and_partial_success():
    import http.server
    import socket

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceResponse,
    )

    bodies = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            bodies.append(self.rfile.read(int(self.headers["Content-Length"])))
            if len(bodies) == 1:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            ack = ExportTraceServiceResponse()
            ack.partial_success.rejected_spans = 1
            ack.partial_success.error_message = "fixture partial rejection"
            payload = ack.SerializeToString()
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        with Client(
            f"http://127.0.0.1:{server.server_port}", "x" * 32, "retry"
        ) as c:
            assert c._send("traces", b"fixture")
            assert bodies == [b"fixture", b"fixture"]
            assert c.diagnostics()["retries"] == 1
            assert c.diagnostics()["partial_rejected"] == 1
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_manual_unsupported_metadata_is_omitted():
    with client() as c:
        assert (
            c.metadata({"type": "manual", "name": object()})["field_limits"]["name"][
                "reason"
            ]
            == "unsupported_source_structure"
        )
        assert (
            c.metadata({"type": "manual", "usage": {"unknown": float("nan")}})[
                "field_limits"
            ]["usage"]["reason"]
            == "unsupported_source_structure"
        )


def test_core_import_does_not_load_optional_framework():
    import subprocess
    import sys

    subprocess.run(
        [
            sys.executable,
            "-c",
            "import nomi, sys; assert 'agents' not in sys.modules",
        ],
        check=True,
    )


def test_oversized_end_event_keeps_its_facts(caplog):
    # Recorded against Ollama (OpenAI Agents, streamed): an end event over the structure
    # bound was dropped whole, model, tokens and end included, and the closing notice
    # blamed delivery ("last failure: unknown, HTTP 200").
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    c._enqueue = lambda k, p: rows.append((k, p)) or True
    turns = [{"role": "user", "content": str(n)} for n in range(150)]
    meta = {"type": "response", "usage": {"input_tokens": 5}, "source_data": {"input": turns, "output": {"text": "Done."}}}
    c.completed("a" * 32, "b" * 16, "c" * 16, now(), now(), meta, success=True)
    assert len(rows) == 1 and c.diagnostics()["dropped"] == 0
    kept = json.loads(Span.FromString(rows[0][1]).attributes[0].value.string_value)
    assert kept["usage"] == {"input_tokens": 5} and kept["source_data"]["output"] == {"text": "Done."}
    # The input list is kept as its JSON text, start and end, and named as truncated.
    limit = kept["field_limits"]["source_data.input"]
    assert limit == {"state": "truncated", "reason": "structure_budget", "original_json_bytes": len(json.dumps(turns, separators=(",", ":")))}
    assert kept["truncated"] is True
    assert kept["source_data"]["input"]["retained"] == "start_and_end"
    assert kept["source_data"]["input"]["text"].startswith('[{"role":"user","content":"0"}')
    assert kept["source_data"]["input"]["text"].endswith('{"role":"user","content":"149"}]')
    # Nothing left to remove: dropped, and the notice says why.
    huge = {"type": "response", "turns": turns}
    c.completed("a" * 32, "d" * 16, "c" * 16, now(), now(), huge, success=True)
    assert c.diagnostics()["dropped_too_large"] == 1
    with caplog.at_level("WARNING", logger="nomi"):
        c.close(0.1)
    said = " ".join(r.getMessage() for r in caplog.records)
    assert "1 too large to send" in said and "HTTP" not in said


def test_oversized_end_event_whose_input_text_still_does_not_fit():
    # As text the input fits the structure bound, but the event is then too large:
    # the input is removed and named, as before; the reply is kept.
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0, max_event_bytes=8192)
    rows = []
    c._enqueue = lambda k, p: rows.append((k, p)) or True
    turns = [{"role": "user", "content": str(n)} for n in range(150)]
    reply = "r" * 5000
    meta = {"type": "response", "usage": {"input_tokens": 5}, "source_data": {"input": turns, "output": reply}}
    c.completed("a" * 32, "b" * 16, "c" * 16, now(), now(), meta, success=True)
    assert len(rows) == 1 and c.diagnostics()["dropped"] == 0
    kept = json.loads(Span.FromString(rows[0][1]).attributes[0].value.string_value)
    assert "input" not in kept["source_data"] and kept["source_data"]["output"] == reply
    assert kept["field_limits"] == {"source_data.input": {"state": "omitted", "reason": "structure_budget"}}
    assert "truncated" not in kept
    c.close(0.1)


def test_input_list_over_the_structure_bound_by_itself_is_not_encoded():
    with client(capture_content=True) as c:
        turns = [{"role": "user", "content": str(n)} for n in range(150)]
        meta = c.metadata({"type": "response", "input": turns, "output": "Done."})
        assert "input" not in meta["source_data"] and meta["source_data"]["output"] == "Done."
        assert meta["field_limits"]["source_data.input"] == {"state": "omitted", "reason": "unsupported_source_structure"}


def test_input_that_is_not_a_list_is_unchanged():
    with client(capture_content=True) as c:
        meta = c.metadata({"type": "response", "input": "q" * 5000})
        assert meta["field_limits"]["source_data.input"]["reason"] == "field_budget"
        assert type(meta["source_data"]["input"]) is str
