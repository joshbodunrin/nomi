"""Every event names the SDK version that sent it."""

import json
import pathlib
import re

from opentelemetry.proto.trace.v1.trace_pb2 import Span

import nomi
from nomi import Client


def test_events_carry_the_sdk_version(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    try:
        with c.operation("work"):
            pass
        c.idle("no_work")
    finally:
        c.close(0.1)
    lifecycle = [json.loads(p) for k, p in rows if k == "lifecycle"]
    spans = [Span.FromString(p) for k, p in rows if k == "traces"]
    assert lifecycle and spans
    assert all(e["sdk_version"] == nomi.__version__ for e in lifecycle)
    for s in spans:
        attrs = {a.key: a.value.string_value for a in s.attributes}
        assert attrs["inspector.sdk_version"] == nomi.__version__


def test_package_version_is_the_one_constant():
    root = pathlib.Path(__file__).parents[1]
    text = (root / "pyproject.toml").read_text()
    assert 'dynamic = ["version"]' in text
    assert 'version = {attr = "nomi._version.__version__"}' in text
    assert re.fullmatch(r"\d+\.\d+\.\d+", nomi.__version__)
