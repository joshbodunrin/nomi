"""Async delivery packs many events into each request, against the real receiver.

A fast agent (local fakes, tests, cached models) emits hundreds of events in well
under a second. Each receiver request costs a disk sync, so delivery must carry
many events per request instead of one, and the queue must hold a burst.
"""

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from test_e2e import Receiver, build  # noqa: F401  (build: session fixture)

from nomi import Client, Observer
from nomi.client import MAX_REQUEST_BYTES


@pytest.fixture
def receiver(tmp_path):
    r = Receiver(tmp_path)
    yield r
    r.stop()


def recording(client):
    """Record (kind, body size) of every request the client sends."""
    sent = []
    original = client._send

    def send(kind, payload):
        sent.append((kind, len(payload)))
        return original(kind, payload)

    client._send = send
    return sent


def burst(observer, turns, text="x" * 3000):
    for i in range(turns):
        with observer.observe("turn", workflow="burst", group=f"g{i // 3}", step="reply"):
            with observer.model_call("m", provider="p", input=text, max_output_tokens=100) as call:
                call.finish("reply " * 50, usage={"input_tokens": 10, "output_tokens": 5})
            with observer.tool("lookup", {"n": i}, action_id=f"lookup:{i}") as tool:
                tool.result({"ok": True})


def test_burst_is_delivered_without_loss(receiver, monkeypatch):
    monkeypatch.setenv("BURST_ENABLED", "1")
    monkeypatch.setenv("BURST_ENDPOINT", receiver.endpoint)
    monkeypatch.setenv("BURST_TOKEN_FILE", str(receiver.token))
    observer = Observer.from_env("burst", prefix="BURST")
    sent = recording(observer.client)
    burst(observer, 200)
    assert observer.client.flush(30), observer.client.diagnostics()
    d = observer.client.diagnostics()
    assert d["lost_since_boot"] == d["dropped"] == d["delivery_failed"] == 0
    events = d["delivered"]
    assert events == d["enqueued"] and events >= 1000
    # Many events per request, not one.
    assert len(sent) * 10 <= events
    assert any(kind == "lifecycle_batch" for kind, _ in sent)
    assert all(size <= MAX_REQUEST_BYTES + 64 for _, size in sent)
    assert observer.client.close(5)
    view = receiver.inspect()
    assert len(view["operations"]) == events // 2
    assert all(o["starts"] and o["terminals"] for o in view["operations"])


def test_large_events_are_split_across_requests(receiver):
    c = Client(receiver.endpoint, "x" * 32, "large", capture_content=True)
    sent = recording(c)
    try:
        for i in range(120):
            with c.operation(f"large-{i}"):
                c.explain("developer_plan", "y" * 20000)
        assert c.flush(30), c.diagnostics()
        d = c.diagnostics()
        assert d["lost_since_boot"] == d["dropped"] == 0
        assert all(size <= MAX_REQUEST_BYTES + 64 for _, size in sent)
        assert len([k for k, _ in sent if k == "lifecycle_batch"]) > 1
    finally:
        c.close(5)


class OldReceiver(BaseHTTPRequestHandler):
    """A receiver from before the lifecycle batch endpoint."""

    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.paths.append(self.path)
        if self.path == "/inspector/v1/lifecycle":
            self.server.events.append(json.loads(body))
            reply, kind = b'{"version":1,"receipt_id":"x","durable":true}', "application/json"
        elif self.path == "/v1/traces":
            reply, kind = b"", "application/x-protobuf"
        else:
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


def test_older_receiver_gets_one_event_per_request():
    server = ThreadingHTTPServer(("127.0.0.1", 0), OldReceiver)
    server.paths, server.events = [], []
    threading.Thread(target=server.serve_forever, daemon=True).start()
    c = Client(f"http://127.0.0.1:{server.server_address[1]}", "x" * 32, "old")
    try:
        for i in range(20):
            with c.operation(f"op-{i}"):
                pass
        assert c.flush(30), c.diagnostics()
        d = c.diagnostics()
        assert d["lost_since_boot"] == d["dropped"] == d["delivery_failed"] == 0
        assert len(server.events) == 20
        assert server.paths.count("/inspector/v1/lifecycle/batch") <= 1
        assert c._lifecycle_batch is False
    finally:
        c.close(5)
        server.shutdown()


def test_a_full_batch_of_the_largest_size_is_kept(receiver):
    # nomi acknowledges a lifecycle batch event by event; at batch_size 1024 its answer
    # is about 69 KB, more than the 64 KB the client once read, and an accepted batch
    # was then discarded as lost.
    c = Client(receiver.endpoint, receiver.token.read_text(), "large-batch", batch_size=1024)
    sent = recording(c)
    try:
        for i in range(3000):
            c.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
        assert c.flush(30), c.diagnostics()
        d = c.diagnostics()
        assert d["lost_since_boot"] == d["delivery_failed"] == 0 and d["delivered"] == 3000, d
        assert any(kind == "lifecycle_batch" for kind, _ in sent)
    finally:
        c.close(5)
    assert len(receiver.inspect()["operations"]) == 3000
