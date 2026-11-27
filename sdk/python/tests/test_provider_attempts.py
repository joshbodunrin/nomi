"""A model call shows the provider client's attempts where the client reports them."""

import anthropic
import httpx
import pytest

from nomi.integrations.providers import (
    ATTEMPTS_NOT_REPORTED,
    client_attempts,
    record_attempts,
)


def request(retries):
    return httpx.Request("POST", "https://api.example/v1/messages", headers={"x-stainless-retry-count": str(retries)})


def test_attempts_from_an_error_and_a_raw_response():
    error = anthropic.InternalServerError("boom", response=httpx.Response(500, request=request(2)), body=None)
    assert client_attempts(error) == 3
    assert client_attempts(anthropic.APIConnectionError(request=request(0))) == 1

    class Raw:
        http_response = httpx.Response(200, request=request(1))

    assert client_attempts(Raw()) == 2


def test_a_parsed_reply_says_attempts_are_not_reported():
    data = {}
    record_attempts(data, object())
    assert data == {"provider_attempts_unavailable": ATTEMPTS_NOT_REPORTED}
    record_attempts(data, anthropic.APIConnectionError(request=request(1)))
    assert data == {"provider_attempts": 2, "provider_attempts_basis": "client_retry_count_header"}


def test_the_manual_route_records_attempts_of_a_failed_call(monkeypatch):
    from nomi import Client, Observer

    client = Client("http://127.0.0.1:1", "x" * 32, "app", retries=0)
    rows = []
    monkeypatch.setattr(client, "_enqueue", lambda kind, payload: rows.append((kind, payload)) or True)
    observer = Observer(client)

    def create(**kwargs):
        raise anthropic.InternalServerError("boom", response=httpx.Response(500, request=request(2)), body=None)

    with pytest.raises(anthropic.InternalServerError):
        observer.anthropic(create, {"model": "m", "max_tokens": 5, "messages": []})
    from opentelemetry.proto.trace.v1.trace_pb2 import Span

    spans = [Span.FromString(p) for k, p in rows if k == "traces"]
    import json

    meta = [json.loads(next(a.value.string_value for a in s.attributes if a.key == "inspector.source_json")) for s in spans]
    assert any(m.get("provider_attempts") == 3 for m in meta)
    client.close(0)
