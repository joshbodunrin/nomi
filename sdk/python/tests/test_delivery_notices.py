"""What the developer is told when nomi is down, refuses the token or is set up wrong.

Each notice is one log line on the `nomi` logger, with counts and a category,
never payloads or the token. The agent itself never sees an exception.
"""

import logging
import socket
import time

from test_e2e import Receiver, build  # noqa: F401  (build: session fixture)

from nomi import Client, Observer

TOKEN = "x" * 32


def closed_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def send_some(client, n=5):
    for i in range(n):
        client.lifecycle("start", "a" * 32, f"{i + 1:016x}")


def test_undelivered_events_are_reported_at_close(caplog):
    caplog.set_level(logging.WARNING, logger="nomi")
    client = Client(f"http://127.0.0.1:{closed_port()}", TOKEN, "app")
    send_some(client)
    client.close(timeout=2)
    notices = [r.getMessage() for r in caplog.records if r.name == "nomi"]
    assert any("not delivered" in m and "connection_refused" in m for m in notices), notices
    assert all(TOKEN not in m for m in notices)


def test_rejected_token_is_reported_once(build, tmp_path, caplog):  # noqa: F811
    caplog.set_level(logging.WARNING, logger="nomi")
    receiver = Receiver(tmp_path)
    try:
        client = Client(receiver.endpoint, "y" * 32, "app")
        for _ in range(3):
            send_some(client, 2)
            time.sleep(0.2)
        client.close(timeout=2)
    finally:
        receiver.stop()
    rejected = [r.getMessage() for r in caplog.records if "rejected the write token" in r.getMessage()]
    assert len(rejected) == 1 and "401" in rejected[0]
    assert all("y" * 32 not in r.getMessage() for r in caplog.records)


def test_setup_failure_is_logged(monkeypatch, tmp_path, caplog):
    caplog.set_level(logging.WARNING, logger="nomi")
    monkeypatch.setenv("APP_INSPECTOR_ENABLED", "1")
    monkeypatch.setenv("APP_INSPECTOR_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setenv("APP_INSPECTOR_TOKEN_FILE", str(tmp_path / "missing-token"))
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "setup_failed"
    assert "nomi: not recording" in caplog.text
    assert "FileNotFoundError" in caplog.text
