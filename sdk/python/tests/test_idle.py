"""idle(): a declared fact, sent outside any run; never blocks or raises."""

import json
from datetime import datetime, timedelta, timezone

import pytest
from test_e2e import Receiver, build  # noqa: F401  (build: session fixture)

from nomi import Client, Observer


@pytest.fixture
def sent(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, json.loads(p))) or True)
    yield c, rows
    c.close(0.1)


def test_idle_declares_reason_and_resume_time(sent):
    c, rows = sent
    until = datetime(2026, 11, 11, 0, 0, tzinfo=timezone.utc)
    assert c.idle("daily_question_limit", until=until)
    [(kind, event)] = rows
    assert kind == "lifecycle" and event["kind"] == "producer"
    assert event["metadata"]["idle"] == {"reason": "daily_question_limit", "until": "2026-11-11T00:00:00+00:00"}
    assert event["producer"] == "fixture" and event["boot"] == c.boot


def test_idle_without_resume_time_records_none(sent):
    c, rows = sent
    assert c.idle("  rate   limited  ")
    assert rows[0][1]["metadata"]["idle"] == {"reason": "rate limited"}


def test_each_declaration_is_outside_any_run(sent):
    c, rows = sent
    with c.operation("work"):
        c.idle("no_work")
    c.idle("no_work")
    start = [e for k, e in rows if e["kind"] == "start"][0]
    idles = [e for k, e in rows if e["kind"] == "producer"]
    assert len(idles) == 2 and len({e["trace_id"] for e in idles}) == 2
    assert all(e["trace_id"] != start["trace_id"] for e in idles)


def test_idle_bounds_and_never_raises(sent):
    c, rows = sent

    class Bad:
        def __str__(self):
            raise RuntimeError("no")

    assert c.idle("x" * 200)
    assert len(rows[0][1]["metadata"]["idle"]["reason"]) == 64
    assert c.idle("") is False and c.idle(Bad()) is False
    assert c.idle("waiting", until="tomorrow")  # not a datetime: no resume time recorded
    assert rows[-1][1]["metadata"]["idle"] == {"reason": "waiting"}
    assert c.idle("waiting", until=datetime.now(timezone.utc) + timedelta(hours=1))


def test_observer_idle_delegates_and_tolerates_no_client(sent):
    c, rows = sent
    assert Observer(c).idle("daily_quota")
    assert rows[-1][1]["metadata"]["idle"]["reason"] == "daily_quota"
    assert Observer(None).idle("daily_quota") is False


def test_receiver_accepts_idle_declaration(tmp_path):
    r = Receiver(tmp_path)
    try:
        c = Client(r.endpoint, "x" * 32, "fixture")
        assert c.idle("daily_quota")
        assert c.flush(10) and c.diagnostics()["delivered"] == 1
        c.close(5)
        view = r.inspect()
        assert "daily_quota" in json.dumps(view)
        assert view["operations"] == []  # a declaration is not an operation
    finally:
        r.stop()
