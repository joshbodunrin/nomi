"""Async delivery through a collector outage, against the real receiver.

The receiver is stopped and restarted on the same address, as when a host guard
pauses nomi. Events sent meanwhile are held in memory within the client's
bounds; events beyond the bounds are counted as lost.
"""

import json
import os
import subprocess
import time

import pytest
from test_e2e import BINARY, Receiver, build, line  # noqa: F401  (build: session fixture)

from nomi import Client


class FixedReceiver(Receiver):
    """A receiver that restarts on the address it first bound."""

    def start(self):
        listen = getattr(self, "address", "127.0.0.1:0")
        self.process = subprocess.Popen(
            [
                str(BINARY),
                "-output",
                str(self.directory),
                "-token-file",
                str(self.token),
                "-listen",
                listen,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.address = line(self.process)
        self.endpoint = "http://" + self.address


@pytest.fixture
def receiver(tmp_path):
    r = FixedReceiver(tmp_path)
    yield r
    r.stop()


def wait_for(condition, timeout=10):
    deadline = time.monotonic() + timeout
    while not condition():
        assert time.monotonic() < deadline, "condition not reached"
        time.sleep(0.01)


def reported_losses(view):
    """Every lost_since_boot the receiver recorded, in receipt order."""
    found = []

    def walk(x):
        if isinstance(x, dict):
            loss = x.get("coverage_loss")
            if isinstance(loss, dict) and "lost_since_boot" in loss:
                found.append(loss["lost_since_boot"])
            for v in x.values():
                walk(v)
        elif isinstance(x, list):
            for v in x:
                walk(v)
        elif isinstance(x, str) and "coverage_loss" in x:
            try:
                walk(json.loads(x))
            except ValueError:
                pass

    walk(view)
    return found


@pytest.mark.skipif(
    os.environ.get("NOMI_SLOW_TESTS") != "1",
    reason="stops the collector for minutes; set NOMI_SLOW_TESTS=1",
)
def test_collector_outage_mid_run_loses_nothing(receiver):
    outage = float(os.environ.get("NOMI_OUTAGE_SECONDS", "180"))
    c = Client(receiver.endpoint, "x" * 32, "outage")
    names = []

    def step(name):
        names.append(name)
        with c.operation(name):
            pass

    for i in range(5):
        step(f"before-{i}")
    assert c.flush(10)

    receiver.stop()
    stopped = time.monotonic()
    i = 0
    # The agent keeps working through the outage: one step every ten seconds.
    while time.monotonic() - stopped < outage:
        step(f"during-{i}")
        i += 1
        time.sleep(min(10, max(0, outage - (time.monotonic() - stopped))))
    assert c.diagnostics()["last_delivery_failure_category"] == "connection_refused"
    receiver.start()

    for i in range(5):
        step(f"after-{i}")
    assert c.flush(30)
    d = c.diagnostics()
    assert d["lost_since_boot"] == d["dropped"] == d["delivery_failed"] == 0
    assert c.close(5)

    view = receiver.inspect()
    ops = view["operations"]
    assert len(ops) == len(names)
    assert all(o["starts"] and o["terminals"] for o in ops)
    assert reported_losses(view) == []


def test_overflow_during_outage_reports_exact_loss(receiver):
    receiver.stop()
    # batch_size=1 so the worker holds exactly one event while nomi is down.
    c = Client(receiver.endpoint, "x" * 32, "overflow", queue_size=4, batch_size=1)
    try:
        with c.operation("first"):
            pass
        # The worker holds the first start event; the first span waits in the queue.
        wait_for(lambda: c.diagnostics()["queued"] == 1
                 and c.diagnostics()["last_delivery_failure_category"] == "connection_refused")
        for i in range(10):
            with c.operation(f"during-{i}"):
                pass
        # 20 more events, 3 free queue slots: 17 do not fit and are lost.
        d = c.diagnostics()
        assert d["queued"] == 4 and d["dropped"] == 17 and d["lost_since_boot"] == 17

        receiver.start()
        assert c.flush(30)
        with c.operation("after"):
            pass
        assert c.flush(30)
        d = c.diagnostics()
        assert d["lost_since_boot"] == 17 and d["delivery_failed"] == 0
        assert d["delivered"] == 1 + 4 + 3  # held, queued, after (start, span, loss report)
    finally:
        c.close(5)
    view = receiver.inspect()
    assert reported_losses(view) == [17]
