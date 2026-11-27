"""close() is bounded by progress, not only by its timeout: when nomi is down or
hangs, the agent's exit is not held for the full timeout and the events count as lost."""

import socket
import threading
import time

from test_e2e import Receiver, build  # noqa: F401  (build: session fixture)

from nomi import Client

TOKEN = "x" * 32

def closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Silent:
    """Accepts connections and never answers."""

    def __init__(self):
        self.socket = socket.socket()
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(64)
        self.port = self.socket.getsockname()[1]
        self.held = []
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                self.held.append(self.socket.accept()[0])
            except OSError:
                return

    def close(self):
        self.socket.close()
        for c in self.held:
            c.close()


class AnswersFirst:
    """Answers the first request with HTTP 200 and holds every later one unanswered."""

    def __init__(self):
        self.socket = socket.socket()
        self.socket.bind(("127.0.0.1", 0))
        self.socket.listen(64)
        self.port = self.socket.getsockname()[1]
        self.held = []
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        first = True
        while True:
            try:
                connection = self.socket.accept()[0]
            except OSError:
                return
            self.held.append(connection)
            if first:
                first = False
                threading.Thread(target=self._answer, args=(connection,), daemon=True).start()

    def _answer(self, connection):
        try:
            data = b""
            while b"\r\n\r\n" not in data:
                data += connection.recv(65536)
            head, body = data.split(b"\r\n\r\n", 1)
            length = int([line.split(b":")[1] for line in head.split(b"\r\n") if line.lower().startswith(b"content-length:")][0])
            while len(body) < length:
                body += connection.recv(65536)
            answer = b'{"version":1,"durable":true}'
            connection.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: %d\r\nConnection: close\r\n\r\n%s" % (len(answer), answer))
        except OSError:
            pass

    def close(self):
        self.socket.close()
        for c in self.held:
            c.close()


def send_some(client, n=5):
    for i in range(n):
        client.lifecycle("start", "a" * 32, f"{i + 1:016x}")


def test_close_does_not_wait_out_its_timeout_when_inspector_is_down():
    client = Client(f"http://127.0.0.1:{closed_port()}", TOKEN, "app")
    send_some(client)
    time.sleep(0.6)  # the worker is now backing off between attempts
    started = time.monotonic()
    assert client.close(timeout=5) is False
    assert time.monotonic() - started < 1.5
    assert client.diagnostics()["lost_since_boot"] >= 5


def test_close_does_not_wait_out_its_timeout_when_inspector_hangs():
    silent = Silent()
    try:
        client = Client(f"http://127.0.0.1:{silent.port}", TOKEN, "app", request_timeout=1.0, retries=1)
        send_some(client)
        started = time.monotonic()
        assert client.close(timeout=5) is False
        assert time.monotonic() - started < 3.5
    finally:
        silent.close()


def test_close_after_a_timed_out_attempt_does_not_wait_again(caplog):
    # The run already found nomi accepting and never answering: close adds no request
    # timeout of its own (it cost 0.4 to 0.6 s per process before).
    import logging

    silent = Silent()
    try:
        client = Client(f"http://127.0.0.1:{silent.port}", TOKEN, "app", request_timeout=0.5, retries=0)
        send_some(client)
        time.sleep(0.8)  # one attempt has timed out
        send_some(client)
        started = time.monotonic()
        with caplog.at_level(logging.WARNING, logger="nomi"):
            assert client.close(timeout=5) is False
        assert time.monotonic() - started < 0.2
        [said] = [r.getMessage() for r in caplog.records if r.name == "nomi"]
        assert "were not delivered (last failure: timeout)" in said
    finally:
        silent.close()


def test_close_still_delivers_when_inspector_is_up(build, tmp_path):  # noqa: F811
    receiver = Receiver(tmp_path)
    try:
        client = Client(receiver.endpoint, TOKEN, "app")
        send_some(client, 20)
        assert client.close(timeout=5) is True
        assert client.diagnostics()["delivered"] == 20
    finally:
        receiver.stop()


def test_events_that_could_not_be_queued_are_reported_as_lost(monkeypatch, caplog):
    # A fault inside nomi itself (the client's enqueue raising) loses events like an
    # outage does, and says so the same way.
    import logging

    client = Client(f"http://127.0.0.1:{closed_port()}", TOKEN, "app")

    def broken(*args, **kwargs):
        raise RuntimeError("nomi bug")

    monkeypatch.setattr(client, "_enqueue", broken)
    send_some(client, 3)
    with caplog.at_level(logging.WARNING, logger="nomi"):
        client.close(timeout=0.2)
    assert client.diagnostics()["lost_since_boot"] >= 3
    [said] = [r.getMessage() for r in caplog.records if r.name == "nomi"]
    assert said.startswith("nomi: 3 events from this process were not delivered") and "nomi_internal_error" in said


def test_close_waits_a_bounded_time_for_an_attempt_nomi_never_answers():
    # nomi accepts and never answers, and the first attempt is still in flight at
    # close: close waits about CLOSE_ANSWER_WAIT for it, not its 1 s request timeout.
    silent = Silent()
    try:
        client = Client(f"http://127.0.0.1:{silent.port}", TOKEN, "app", request_timeout=1.0, retries=0)
        send_some(client)
        time.sleep(0.05)  # a short run: the attempt has just been sent
        started = time.monotonic()
        assert client.close(timeout=5) is False
        assert time.monotonic() - started < 0.45
        # A second close (the Observer's atexit hook after the app's own) waits no more.
        started = time.monotonic()
        assert client.close(timeout=5) is False
        assert time.monotonic() - started < 0.05
    finally:
        silent.close()


def test_close_still_delivers_a_full_batch_to_a_healthy_nomi(build, tmp_path):  # noqa: F811
    # Queued just before close, at the largest batch: everything is delivered.
    receiver = Receiver(tmp_path)
    try:
        client = Client(receiver.endpoint, receiver.token.read_text(), "app", request_timeout=1.0, batch_size=1024)
        for i in range(3000):
            client.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
        assert client.close(timeout=30)
        d = client.diagnostics()
        assert d["delivered"] == 3000 and d["lost_since_boot"] == 0, d
    finally:
        receiver.stop()


def test_the_wait_counts_from_close_not_from_an_old_attempt():
    # An attempt sent while the app was busy can be old before nomi could answer: close
    # gives it the full wait from close, never past its own request timeout.
    from nomi.client import CLOSE_ANSWER_PER_MB, CLOSE_ANSWER_WAIT

    client = Client("http://127.0.0.1:9", TOKEN, "app", request_timeout=1.0, retries=0)
    try:
        wait = CLOSE_ANSWER_WAIT + CLOSE_ANSWER_PER_MB * 0.2
        assert client._answer_by((10.0, 200_000), 10.3) == 10.3 + wait   # old attempt: from close
        assert client._answer_by((10.0, 200_000), 10.9) == 11.0          # its request timeout
        assert client._answer_by((10.0, 200_000), 9.0) == 10.0 + wait    # sent after close began
        assert client._answer_by((10.0, 2_000_000), 10.0) == 11.0        # at most the timeout
    finally:
        client.close(0.1)


def test_the_line_about_an_attempt_nomi_never_answered_gives_no_http_status(caplog):
    # nomi answers the first attempt (HTTP 200) and never the next: that 200 is not the
    # status of what was lost.
    stops = AnswersFirst()
    try:
        client = Client(f"http://127.0.0.1:{stops.port}", TOKEN, "app", request_timeout=1.0, retries=0)
        send_some(client)
        time.sleep(0.1)  # the first five were answered
        send_some(client, 3)
        started = time.monotonic()
        assert client.close(timeout=5) is False
        assert time.monotonic() - started < 0.45
        assert client.diagnostics()["lost_since_boot"] == 3
        (line,) = [r.getMessage() for r in caplog.records if "were not delivered" in r.getMessage()]
        assert "(last failure: no answer within close's wait);" in line and "HTTP" not in line
    finally:
        stops.close()


def test_what_close_abandons_is_counted_once_and_said(caplog):
    # nomi never answers the attempt in flight: its events may or may not be stored, the
    # ones never sent are not; all count as lost, once, even after the attempt ends.
    silent = Silent()
    try:
        client = Client(f"http://127.0.0.1:{silent.port}", TOKEN, "app", request_timeout=0.5, retries=0)
        send_some(client)
        time.sleep(0.05)  # the first five are in flight
        send_some(client, 3)
        client.close(timeout=5)
        assert client.diagnostics()["lost_since_boot"] == 8
        time.sleep(0.6)  # the abandoned attempt times out in the worker
        d = client.diagnostics()
        assert d["lost_since_boot"] == d["delivery_failed"] == 8 and d["delivered"] == 0
        (line,) = [r.getMessage() for r in caplog.records if "were not delivered" in r.getMessage()]
        assert "8 events" in line and "no answer within close's wait" in line
        assert "the 5 in the attempt nomi did not answer may or may not be stored there" in line
        assert "the other 3 are not in nomi" in line
    finally:
        silent.close()
