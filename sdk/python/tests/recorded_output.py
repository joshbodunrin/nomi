"""What nomi recorded in each adapter test, saved for comparison across framework
releases (a pytest plugin; inactive unless NOMI_RECORD_OUT is set).

    NOMI_RECORD_OUT=out.json pytest -p recorded_output sdk/python/tests/test_langchain.py

After each test the spans in its observer (the `observer` or `home_observer` fixture)
are saved, with the installed framework and provider versions, as {"versions": {...},
"tests": {test id: [span, ...]}}: metadata, status and nothing that differs between two
runs of the same release. Generated IDs and temporary paths are masked, timing and
checkout fields dropped, a field set to None treated as absent, and the spans sorted. Passing
the tests says a release works; comparing this with the reference recording
(fixtures/recorded-<adapter>.json) says it records
the same. Nesting is not compared here; the tests check it.
"""

import json
import os
import re

import pytest

# Timing, process and checkout fields: they differ between runs, not between releases
# (code_version follows the checkout's commit and uncommitted changes).
VOLATILE = re.compile(r"(_ms|_at|_ns|duration|elapsed|latency|time|_seconds|pid|port|tmp|path|dir|^code_version)$")
ID = re.compile(r"^([0-9a-f]{8,}|[0-9a-f-]{36}|(trace|span|call|resp|fc|msg|rs|chatcmpl|toolu|run|lc)[_-][\w-]+)$")
# Each run's fixture server listens on its own port (provider_endpoint, URLs).
LOOPBACK_PORT = re.compile(r"\b(127\.0\.0\.1|localhost):\d+")
EMBEDDED_ID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|\b[0-9a-f]{16,}\b")
_recorded: dict = {}
PACKAGES = ("openai-agents", "openai", "pydantic", "langchain-core", "langgraph", "langchain",
            "langchain-anthropic", "langchain-openai", "anthropic", "claude-agent-sdk", "mcp")


def _clean(value, key=""):
    if isinstance(value, dict):
        return {k: _clean(v, k) for k, v in sorted(value.items()) if v is not None and not VOLATILE.search(k)}
    if isinstance(value, list):
        return [_clean(v) for v in value]
    if isinstance(value, str):
        if "/tmp" in value or "pytest-of" in value:
            return "<path>"
        if value and ID.match(value):
            return "<id>"
        return LOOPBACK_PORT.sub(r"\1:<port>", EMBEDDED_ID.sub("<id>", value))
    return value


def normalize(rows):
    from opentelemetry.proto.trace.v1.trace_pb2 import Span

    spans = []
    for kind, payload in list(rows):
        if kind == "traces":
            span = Span.FromString(payload)
            meta = json.loads(span.attributes[0].value.string_value)
            spans.append({"status": span.status.code, "root": not span.parent_span_id, "meta": _clean(meta)})
    return sorted(spans, key=lambda s: json.dumps(s, sort_keys=True))


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_call(item):
    yield
    if not os.environ.get("NOMI_RECORD_OUT"):
        return
    for name in ("observer", "home_observer"):
        observer = item.funcargs.get(name)
        if observer is not None and isinstance(getattr(observer, "rows", None), list):
            key = item.nodeid.split("::", 1)[-1] + ("" if name == "observer" else f" ({name})")
            _recorded[key] = normalize(observer.rows)


def pytest_sessionfinish(session):
    out = os.environ.get("NOMI_RECORD_OUT")
    if out:
        from importlib.metadata import PackageNotFoundError, version

        versions = {}
        for name in PACKAGES:
            try:
                versions[name] = version(name)
            except PackageNotFoundError:
                pass
        with open(out, "w", encoding="utf-8") as f:
            json.dump({"versions": versions, "tests": _recorded}, f, indent=1, sort_keys=True)
            f.write("\n")
