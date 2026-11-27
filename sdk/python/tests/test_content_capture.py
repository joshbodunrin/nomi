import json
from functools import partial
from types import SimpleNamespace

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from nomi import Client, Observer
from nomi.content import redact
from nomi.observer import allowlisted_metadata


class StepFailed(Exception):
    pass


def observed(monkeypatch, capture, **options):
    c = Client(
        "http://127.0.0.1:1", "x" * 32, "fixture", retries=0,
        capture_content=capture, **options,
    )
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    # Mirrors an application allowlist that knows nothing about content keys.
    o = Observer(c, metadata_filter=partial(allowlisted_metadata, keys=("type", "role")))
    return o, rows


def terminals(rows):
    spans = [Span.FromString(p) for k, p in rows if k == "traces"]
    return [(s, json.loads(s.attributes[0].value.string_value)) for s in spans]


def reply(text):
    return SimpleNamespace(model="fixture", id="r1", status="completed", usage=None, output_text=text)


def test_error_type_without_content(monkeypatch):
    o, rows = observed(monkeypatch, capture=False)
    with pytest.raises(StepFailed):
        with o.observe("step"):
            raise StepFailed("order A-2021 rejected: key sk-abcdefghijklmnopqrstuv")
    span, meta = terminals(rows)[0]
    assert span.status.code == Status.STATUS_CODE_ERROR
    error = meta["source_data"]["error"]
    assert error["type"].endswith("test_content_capture.StepFailed")
    assert error["message"] == {"state": "omitted", "reason": "inspector_policy"}
    assert meta["content_policy"] == "metadata_only"
    assert "sk-abc" not in json.dumps(meta)


def test_error_message_redacted_and_bounded(monkeypatch):
    o, rows = observed(monkeypatch, capture=True)
    with pytest.raises(StepFailed):
        with o.observe("step"):
            raise StepFailed("bad key sk-abcdefghijklmnopqrstuv " + "x" * 5000)
    _, meta = terminals(rows)[0]
    message = meta["source_data"]["error"]["message"]
    assert message["text"].startswith("bad key [redacted] ")
    assert message["state"] == "truncated" and message["original_characters"] > 5000
    assert len(message["text"]) <= 512 and message["redactions"] == 1
    assert meta["content_policy"] == "opt_in"


def test_success_records_no_source(monkeypatch):
    o, rows = observed(monkeypatch, capture=True)
    with o.observe("step"):
        pass
    _, meta = terminals(rows)[0]
    assert "source_data" not in meta and meta["content_policy"] == "metadata_only"


def test_responses_capture_bypasses_application_filter(monkeypatch):
    o, rows = observed(monkeypatch, capture=True)
    arguments = {
        "model": "fixture",
        "instructions": "You are the checker. Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123",
        "input": [{"role": "user", "content": "Is the A-2021 refund valid?"}],
    }
    with o.observe("question", lambda: {"type": "manual", "role": "checker", "prompt": "dropped"}):
        assert o.responses(lambda **kw: reply('{"verdict":"fail"}'), arguments).output_text
    (_, inner), (_, outer) = terminals(rows)
    source = inner["source_data"]
    assert source["output"]["text"] == '{"verdict":"fail"}'
    assert "A-2021 refund valid" in source["input"]["text"]
    assert source["instructions"]["text"].endswith("Bearer [redacted]")
    assert inner["content_policy"] == "opt_in"
    # The application allowlist still applies to its own metadata.
    assert "dropped" not in json.dumps(outer) and outer["role"] == "checker"
    assert outer["filtered_metadata_keys"] == ["prompt"]


def test_failed_response_keeps_prompt(monkeypatch):
    o, rows = observed(monkeypatch, capture=True)

    def call(**kw):
        raise TimeoutError("provider timed out")

    with pytest.raises(TimeoutError):
        o.responses(call, {"model": "fixture", "input": "plan the A-2021 refund"})
    _, meta = terminals(rows)[0]
    source = meta["source_data"]
    assert source["error"]["type"] == "TimeoutError"
    assert source["error"]["message"]["text"] == "provider timed out"
    assert source["input"]["text"] == "plan the A-2021 refund" and "output" not in source


def test_responses_without_capture_has_no_text(monkeypatch):
    o, rows = observed(monkeypatch, capture=False)
    o.responses(lambda **kw: reply("secret reply"), {"model": "fixture", "input": "secret prompt"})
    _, meta = terminals(rows)[0]
    assert "secret" not in json.dumps(meta) and "source_data" not in meta


def test_large_content_fits_event_and_keeps_short_reply(monkeypatch):
    o, rows = observed(monkeypatch, capture=True, max_event_bytes=16384)
    o.responses(lambda **kw: reply("short reply"), {"model": "fixture", "input": "p" * 200000})
    payloads = [p for k, p in rows if k == "traces"]
    assert payloads and all(len(p) <= 16384 for p in payloads)
    _, meta = terminals(rows)[0]
    source = meta["source_data"]
    assert source["output"] == {"state": "captured", "text": "short reply"}
    assert source["input"]["state"] == "truncated"
    assert source["input"]["original_characters"] == 200000
    assert 1000 < len(source["input"]["text"]) < 8192


@pytest.mark.parametrize(
    "text,expected",
    [
        ("key sk-ant-api03-abcdefghijklmnop", "key [redacted]"),
        ("token ghp_" + "a" * 36, "token [redacted]"),
        ("AKIAABCDEFGHIJKLMNOP", "[redacted]"),
        ("api_key=hunter2hunter2", "api_key=[redacted]"),
        ('"password": "correct-horse"', '"password": "[redacted]"'),
        ("Bearer abcdefghijklmnopqrstuvwxyz", "Bearer [redacted]"),
        ("eyJhbGciOiJI.eyJzdWIiOiIx.c2lnbmF0dXJl", "[redacted]"),
        ("-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "[redacted]"),
    ],
)
def test_redact_masks_common_credentials(text, expected):
    assert redact(text) == (expected, 1)


def test_redact_leaves_ordinary_text():
    text = "Order A-2021 shipped 0.4 kg under weight after 120 days; skip A-2022; password policy unchanged"
    assert redact(text) == (text, 0)


def test_long_text_keeps_start_and_end():
    from nomi.content import captured_text, encoded

    reply = '{"verdict": "agrees", "problems": "none"}' + " \n" * 50_000 + "END-MARKER"
    c = captured_text(reply, 20_000)
    assert c["state"] == "truncated" and c["retained"] == "start_and_end"
    assert c["text"].startswith('{"verdict"') and c["text"].endswith("END-MARKER")
    assert "characters not captured" in c["text"]
    assert c["original_characters"] == len(reply)
    assert c["start_characters"] + c["end_characters"] == c["retained_characters"]
    assert len(encoded(c["text"])) <= 20_000 + 128


def test_end_of_long_text_is_redacted_even_across_the_cut():
    from nomi.content import captured_text

    secret = "sk-" + "A" * 40
    text = "x" * 50_000 + " key " + secret + " " + "y" * 100
    c = captured_text(text, 3_000)
    assert "AAAAAAAAAAAAAAAA" not in c["text"] and c["redactions"] >= 1
    assert c["text"].endswith("y" * 100)


def test_short_and_mid_length_text_unchanged():
    from nomi.content import captured_text

    assert captured_text("hello", 100) == {"state": "captured", "text": "hello"}
    c = captured_text("z" * 150, 100)  # tiny budgets keep the old start-only behavior
    assert c["state"] == "truncated" and "retained" not in c
