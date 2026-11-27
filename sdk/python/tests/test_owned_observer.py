import asyncio
import json
from types import SimpleNamespace

import pytest

from nomi import Client, Observer
from nomi.client import _context


@pytest.fixture
def observed(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)))
    yield Observer(c), rows
    c.close(0.1)


def broken():
    raise ValueError("fixture metadata")


@pytest.mark.parametrize("metadata", [broken, object()])
def test_bad_metadata_executes_once(observed, metadata):
    o, rows = observed
    calls = []
    with o.observe("bad", metadata):
        calls.append(1)
    with o.client.observe("bad", metadata):
        calls.append(2)
    assert calls == [1, 2] and _context.get() is None


@pytest.mark.parametrize(
    "error", [ValueError("application"), TimeoutError(), asyncio.CancelledError()]
)
def test_exception_identity_and_cleanup(observed, error):
    o, rows = observed
    with pytest.raises(type(error)) as caught:
        with o.observe("outer"):
            with o.observe(
                "inner", on_error=lambda *a: broken(), on_finish=lambda *a: broken()
            ):
                raise error
    assert caught.value is error and o.current is None and _context.get() is None


def test_exact_call_usage_and_stream_not_consumed(observed):
    o, rows = observed
    from nomi.integrations.responses import response_metadata

    result = SimpleNamespace(
        model="fixture",
        id="r",
        status="completed",
        usage=SimpleNamespace(
            input_tokens=10,
            output_tokens=3,
            total_tokens=13,
            input_tokens_details=SimpleNamespace(cached_tokens=4),
            output_tokens_details=SimpleNamespace(reasoning_tokens=2),
        ),
    )
    calls = []

    def call(**kw):
        calls.append(kw)
        return result

    assert o.responses(call, {"model": "fixture"}, metadata=broken) is result
    assert calls == [{"model": "fixture"}]
    assert response_metadata(result)["usage"] == {
        "input_tokens": 10,
        "output_tokens": 3,
        "total_tokens": 13,
        "input_tokens_details": {"cached_tokens": 4},
        "output_tokens_details": {"reasoning_tokens": 2},
    }

    def stream():
        raise AssertionError("must not iterate")
        yield

    it = stream()
    assert o.responses(lambda **kw: it, {"stream": True}) is it


def test_task_isolation(observed):
    o, rows = observed

    async def run(i):
        with o.observe("root", lambda: {"assignment_id": str(i)}) as root:
            await asyncio.sleep(0)
            assert o.current is root
            with o.observe("child"):
                await asyncio.sleep(0)

    async def all_tasks():
        await asyncio.gather(*(run(i) for i in range(8)))

    asyncio.run(all_tasks())
    starts = [json.loads(p) for k, p in rows if k == "lifecycle"]
    assert len({s["trace_id"] for s in starts}) == 8
    assert o.current is None


def test_optional_and_fork_guard(observed, monkeypatch):
    o, rows = observed
    assert Observer.optional(broken).diagnostics()["setup"] == "setup_failed"
    monkeypatch.setattr("nomi.observer.os.getpid", lambda: -1)
    with o.observe("inherited"):
        pass
    assert not rows and o.close(0.01) and o.current is None


def test_unrelated_example_emits_through_same_owned_surface(observed):
    import runpy
    from pathlib import Path

    from opentelemetry.proto.trace.v1.trace_pb2 import Span

    route = runpy.run_path(
        str(Path(__file__).parents[1] / "examples/owned_runtime.py")
    )["route"]
    observer, rows = observed
    assert route(observer, "12345") == ("north", "fixture-v1")
    metadata = [
        json.loads(Span.FromString(p).attributes[0].value.string_value)
        for k, p in rows
        if k == "traces"
    ]
    assert len(metadata) == 3
    assert (
        next(m for m in metadata if m["name"] == "provider_request")["usage"][
            "total_tokens"
        ]
        == 9
    )
    assert (
        next(m for m in metadata if m["name"] == "assignment")["run_context"]["outcome"]
        == "routed"
    )
    observer.client.observe = lambda *a, **k: 1 / 0
    assert route(observer, "12345") == ("north", "fixture-v1")
