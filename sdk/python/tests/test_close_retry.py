"""A batch nomi refuses with 429 during close (its two request slots busy, as when
several processes close at once) is sent again inside the wait close already had for
that attempt, never past it: after Retry-After when that fits, else after a short
backoff, else not at all, and then lost and said as before. The TypeScript SDK's
test/close-retry.test.mjs checks the same. docs/remote-cases.md, "429 at close".
"""

import http.server
import logging
import threading
import time

import pytest

import nomi.client
from nomi import Client
from nomi.client import CLOSE_ANSWER_WAIT, REMOTE_CLOSE_ANSWER_WAIT

TOKEN = "x" * 32
# Polling, thread wake-ups and a loaded machine; the bound itself is close's wait.
SLACK = 0.1


class Busy(http.server.ThreadingHTTPServer):
    """Answers the first `refuse` requests 429 (with `retry_after`, when given) and the
    rest like the receiver, each after `delay` seconds; records when each arrived."""

    daemon_threads = True

    def __init__(self, refuse, retry_after=None, delay=0.01, traces_only=False):
        self.arrived = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers["content-length"]))
                server.arrived.append(time.monotonic())
                time.sleep(delay)
                if (self.path == "/v1/traces") if traces_only else len(server.arrived) <= refuse:
                    self.send_response(429)
                    if retry_after is not None:
                        self.send_header("Retry-After", retry_after)
                    body = b"request rejected\n"
                else:
                    self.send_response(200)
                    body = b"" if self.path == "/v1/traces" else b'{"version": 1, "receipt_id": "x", "durable": true}'
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        super().__init__(("127.0.0.1", 0), Handler)
        self.port = self.server_address[1]
        threading.Thread(target=self.serve_forever, daemon=True).start()

    def stop(self):
        self.shutdown()
        self.server_close()


def closing(server, remote, events=5, **options):
    c = Client(f"http://127.0.0.1:{server.port}", TOKEN, "app", remote=remote, **options)
    for i in range(events):
        c.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
    started = time.monotonic()
    closed = c.close(5)
    return c, closed, time.monotonic() - started


@pytest.mark.parametrize("remote", [False, True])
def test_a_batch_refused_at_close_is_sent_again_and_stored(remote, caplog):
    server = Busy(refuse=2, retry_after="1")
    try:
        with caplog.at_level(logging.WARNING, logger="nomi"):
            c, closed, held = closing(server, remote)
        d = c.diagnostics()
        assert closed is True and d["lost_since_boot"] == 0 and d["delivered"] == 5, d
        assert len(server.arrived) == 3
        assert c._close_busy["resent"] >= 1 and c._close_busy["given_up"] == 0, c._close_busy
        assert not [r for r in caplog.records if "not delivered" in r.getMessage()]
        # Retry-After (1 s) does not fit, so each resend came after the short backoff.
        assert held < (REMOTE_CLOSE_ANSWER_WAIT if remote else CLOSE_ANSWER_WAIT) + SLACK, held
    finally:
        server.stop()


@pytest.mark.parametrize("remote", [False, True])
@pytest.mark.parametrize("retry_after", ["1", "30", None])
def test_refused_every_time_close_holds_no_longer_than_its_wait_and_says_the_loss(remote, retry_after, caplog):
    server = Busy(refuse=10**6, retry_after=retry_after)
    try:
        with caplog.at_level(logging.WARNING, logger="nomi"):
            c, closed, held = closing(server, remote)
        wait = REMOTE_CLOSE_ANSWER_WAIT if remote else CLOSE_ANSWER_WAIT
        assert held < wait + SLACK, held
        assert closed is False
        assert len(server.arrived) >= 2, "sent again inside the wait"
        assert c.diagnostics()["lost_since_boot"] == 5
        [said] = [r.getMessage() for r in caplog.records if "not delivered" in r.getMessage()]
        assert said.startswith("nomi: 5 events from this process were not delivered (last failure: "), said
        assert "HTTP 429" in said or "no answer within close's wait" in said, said
    finally:
        server.stop()


def test_a_close_limit_shorter_than_the_wait_still_bounds_the_hold():
    server = Busy(refuse=10**6, retry_after="1")
    try:
        c = Client(f"http://127.0.0.1:{server.port}", TOKEN, "app", remote=True)
        for i in range(5):
            c.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
        started = time.monotonic()
        assert c.close(0.4) is False
        assert time.monotonic() - started < 0.4 + SLACK
        assert c.diagnostics()["lost_since_boot"] == 5
    finally:
        server.stop()


def test_retry_after_is_honoured_when_it_fits(monkeypatch):
    # A wait long enough for Retry-After: 1 to fit (the remote wait is 1.0 s).
    monkeypatch.setattr(nomi.client, "REMOTE_CLOSE_ANSWER_WAIT", 3.0)
    server = Busy(refuse=1, retry_after="1")
    try:
        c, closed, held = closing(server, True)
        assert closed is True and c.diagnostics()["lost_since_boot"] == 0
        first, second = server.arrived
        assert second - first >= 1.0, second - first
        assert held < 3.0 + SLACK
    finally:
        server.stop()


def test_retry_after_that_does_not_fit_gives_way_to_the_short_backoff():
    server = Busy(refuse=1, retry_after="1")
    try:
        c, closed, held = closing(server, False)
        assert closed is True and c.diagnostics()["lost_since_boot"] == 0
        first, second = server.arrived
        assert second - first < 0.05 + 0.05 + SLACK, second - first
    finally:
        server.stop()


def test_outside_close_a_429_is_retried_as_before():
    server = Busy(refuse=1, retry_after="1", delay=0.0)
    try:
        c = Client(f"http://127.0.0.1:{server.port}", TOKEN, "app")
        c.lifecycle("start", "1" * 32, "1" * 16)
        deadline = time.monotonic() + 3
        while len(server.arrived) < 2 and time.monotonic() < deadline:
            time.sleep(0.01)
        first, second = server.arrived
        assert second - first >= 1.0, "Retry-After honoured while running"
        assert c.close(2) is True
        assert c._close_busy == dict(refused=0, resent=0, given_up=0)
    finally:
        server.stop()


def test_retry_after_zero_fits_and_is_resent_at_once():
    server = Busy(refuse=1, retry_after="0")
    try:
        c, closed, held = closing(server, False)
        assert closed is True and c.diagnostics()["lost_since_boot"] == 0
        first, second = server.arrived
        # No backoff before the resend: the answer's own 10 ms, and thread wake-ups.
        assert second - first < 0.045, second - first
    finally:
        server.stop()


@pytest.mark.parametrize("remote", [False, True])
def test_given_up_the_rest_of_the_round_is_not_sent(remote, caplog):
    """Spans refused every time, events accepted: once close gives up on the spans, the
    round's events are not sent after the deadline (the hold stays within the wait,
    and the line names the 429, not a later answer)."""
    server = Busy(refuse=0, retry_after="1", traces_only=True)
    try:
        c = Client(f"http://127.0.0.1:{server.port}", TOKEN, "app", remote=remote)
        # Let the first round go out on its own, then queue spans and events together.
        time.sleep(0.1)
        for i in range(3):
            with c.operation(f"op-{i}"):
                pass
        started = time.monotonic()
        with caplog.at_level(logging.WARNING, logger="nomi"):
            assert c.close(5) is False
        held = time.monotonic() - started
        assert held < (REMOTE_CLOSE_ANSWER_WAIT if remote else CLOSE_ANSWER_WAIT) + SLACK, held
        [said] = [r.getMessage() for r in caplog.records if "not delivered" in r.getMessage()]
        assert "HTTP 200" not in said and ("HTTP 429" in said or "no answer" in said), said
    finally:
        server.stop()
