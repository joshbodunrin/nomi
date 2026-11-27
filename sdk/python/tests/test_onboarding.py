import json
from functools import partial
from types import SimpleNamespace

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from nomi import Observer
from nomi.observer import allowlisted_metadata


class Wait(Exception):
    pass


def enabled(monkeypatch, tmp_path, **env):
    token = tmp_path / "token"
    token.write_text("x" * 32)
    monkeypatch.setenv("APP_INSPECTOR_ENABLED", "1")
    monkeypatch.setenv("APP_INSPECTOR_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setenv("APP_INSPECTOR_TOKEN_FILE", str(token))
    for key, value in env.items():
        monkeypatch.setenv(key, value)


def capture(observer, monkeypatch):
    rows = []
    monkeypatch.setattr(observer.client, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    return rows


def terminals(rows):
    spans = [Span.FromString(p) for k, p in rows if k == "traces"]
    return {
        json.loads(s.attributes[0].value.string_value)["name"]: (s, json.loads(s.attributes[0].value.string_value))
        for s in spans
    }


def explanations(rows):
    events = [json.loads(p) for k, p in rows if k == "lifecycle"]
    return [e["metadata"] for e in events if e["kind"] == "explanation"]


def test_from_env_disabled_is_a_safe_no_op(monkeypatch):
    monkeypatch.delenv("APP_INSPECTOR_ENABLED", raising=False)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "disabled" and o.client is None
    with o.observe("step", {"x": 1}, workflow="w", group="g") as data:
        o.update({"y": 2})
        o.decision("plan_accepted", "fine")
        assert o.responses(lambda **kw: "reply", {"input": "p"}) == "reply"
    assert data == {}
    with pytest.raises(Wait):
        with o.observe("step"):
            raise Wait()


def test_from_env_dev_profile_and_clamp(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env("app", prefix="APP_INSPECTOR", max_event_bytes=65536)
    assert o.setup == "enabled" and o.client.capture_content is True
    assert o.client.max_event_bytes == 32768
    notes = o.diagnostics()["setup_notes"]
    assert notes[0] == "max_event_bytes 65536 clamped to 32768"
    assert notes[1].startswith("content capture on: prompts, replies and error messages")
    o.close(0.1)


def test_from_env_profile_override_and_credentials_directory(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path, APP_INSPECTOR_PROFILE="metadata")
    monkeypatch.delenv("APP_INSPECTOR_TOKEN_FILE")
    (tmp_path / "nomi-write-token").write_text("y" * 32)
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "enabled" and o.client.capture_content is False
    o.close(0.1)


@pytest.mark.parametrize(
    "unset,note",
    [
        ("APP_INSPECTOR_ENDPOINT", "APP_INSPECTOR_ENDPOINT is not set"),
        ("APP_INSPECTOR_TOKEN_FILE", "no token: set APP_INSPECTOR_TOKEN_FILE or load credential 'nomi-write-token'"),
    ],
)
def test_from_env_misconfiguration_says_why(monkeypatch, tmp_path, unset, note):
    enabled(monkeypatch, tmp_path)
    monkeypatch.delenv(unset)
    monkeypatch.delenv("CREDENTIALS_DIRECTORY", raising=False)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "setup_failed" and o.notes == [note]
    with o.observe("step"):
        o.decision("ok")


def test_from_env_bad_token_fails_closed(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    (tmp_path / "token").write_text("short")
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "setup_failed" and o.notes == ["setup failed: ValueError"]


def test_decisions_and_grouping_bypass_application_filter(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env(
        "app", prefix="APP_INSPECTOR",
        metadata_filter=partial(allowlisted_metadata, keys=("step", "review_outcome")),
    )
    rows = capture(o, monkeypatch)
    with o.observe("research_question", {"step": "checking", "secret_prompt": "p"},
                   workflow="simple-research", group="q-123"):
        o.update({"review_outcome": "checker found a problem"})
        o.decision("checker disagrees", "statistics contradict the code; key sk-abcdefghijklmnopqrstuv")
    _, meta = terminals(rows)["research_question"]
    assert meta["workflow_name"] == "simple-research"
    assert meta["session"]["namespace"] == "simple-research"
    assert meta["session"]["session_id"] == "q-123"
    assert meta["decisions"] == ["checker disagrees"]
    # The filter still applies to application metadata, and says what it dropped.
    assert "review_outcome" not in meta and "secret_prompt" not in meta
    assert meta["filtered_metadata_keys"] == ["review_outcome", "secret_prompt"]
    assert o.diagnostics()["filtered_metadata"] == {"secret_prompt": 1, "review_outcome": 1}
    (explanation,) = explanations(rows)
    assert explanation["category"] == "developer_decision"
    assert explanation["content"]["text"] == (
        "checker disagrees: statistics contradict the code; key [redacted]"
    )
    o.close(0.1)


def test_decision_reason_omitted_without_content(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path, APP_INSPECTOR_PROFILE="metadata")
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    rows = capture(o, monkeypatch)
    with o.observe("step"):
        o.decision("plan_accepted", "private reasoning")
    assert terminals(rows)["step"][1]["decisions"] == ["plan_accepted"]
    (explanation,) = explanations(rows)
    assert explanation["content"]["state"] == "omitted"
    assert not any(b"private reasoning" in payload for _, payload in rows)
    o.close(0.1)


def test_expected_exception_is_deferred_not_failed(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env("app", prefix="APP_INSPECTOR", expected=(Wait,))
    rows = capture(o, monkeypatch)
    with pytest.raises(Wait):
        with o.observe("step"):
            with o.observe("model_decision"):
                raise Wait("daily spending cap reached")
    spans = terminals(rows)
    for name in ("step", "model_decision"):
        span, meta = spans[name]
        assert span.status.code == Status.STATUS_CODE_OK
        assert meta["deferred"]["type"].endswith("test_onboarding.Wait")
        assert "source_data" not in meta
    # Other exceptions still fail.
    with pytest.raises(KeyError):
        with o.observe("broken"):
            raise KeyError("x")
    assert terminals(rows)["broken"][0].status.code == Status.STATUS_CODE_ERROR
    o.close(0.1)


def test_responses_through_from_env_captures_content(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    rows = capture(o, monkeypatch)
    reply = SimpleNamespace(model="m", id="r", status="completed", usage=None, output_text="ok")
    with o.observe("step", workflow="w", group="g"):
        o.responses(lambda **kw: reply, {"model": "m", "input": "hello"})
    source = terminals(rows)["provider_request"][1]["source_data"]
    assert source["input"]["text"] == "hello" and source["output"]["text"] == "ok"
    o.close(0.1)


def test_response_facts_survive_a_narrow_filter(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env(
        "app", prefix="APP_INSPECTOR", metadata_filter=partial(allowlisted_metadata, keys=("step",))
    )
    rows = capture(o, monkeypatch)
    usage = SimpleNamespace(input_tokens=5, output_tokens=2, total_tokens=7)
    reply = SimpleNamespace(model="m-1", id="resp_1", status="completed", usage=usage, output_text="ok")
    o.responses(lambda **kw: reply, {"model": "m-1", "input": "hi"})
    meta = terminals(rows)["provider_request"][1]
    assert meta["usage"]["total_tokens"] == 7 and meta["response_id"] == "resp_1"
    assert meta["returned_model"] == "m-1" and "filtered_metadata_keys" not in meta
    o.close(0.1)


def test_issue_and_result_decisions(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    rows = capture(o, monkeypatch)
    with o.observe("checking"):
        o.decision("checker_disagrees", "half-sample statistics differ", kind="issue")
        o.decision("concluded_inconclusive", "no candidate passed")
        o.decision("odd_kind", kind="failure")
    _, meta = terminals(rows)["checking"]
    assert meta["decisions"] == ["checker_disagrees", "concluded_inconclusive", "odd_kind"]
    assert meta["issues"] == ["checker_disagrees"]
    # An issue never fails the scope; an unknown kind is treated as a result.
    assert terminals(rows)["checking"][0].status.code == Status.STATUS_CODE_OK
    kinds = [e["decision_kind"] for e in explanations(rows)]
    assert kinds == ["issue", "result", "result"]
    o.close(0.1)


def test_metadata_profile_has_no_content_notice(monkeypatch, tmp_path, caplog):
    enabled(monkeypatch, tmp_path, APP_INSPECTOR_PROFILE="metadata")
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.notes == [] and "content capture" not in caplog.text
    o.close(0.1)


def test_dev_profile_logs_content_notice_once(monkeypatch, tmp_path, caplog):
    import logging

    import nomi.observer as observer_module

    monkeypatch.setattr(observer_module, "_capture_said", False)
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    again = Observer.from_env("app", prefix="APP_INSPECTOR")
    # Once per process, on the "nomi" logger.
    assert caplog.text.count("content capture on") == 1
    assert [r.name for r in caplog.records if "content capture on" in r.getMessage()] == ["nomi"]
    assert any("content capture on" in n for n in again.notes)  # still in the notes
    o.close(0.1)
    again.close(0.1)
    # An application that silences the logger sees nothing.
    monkeypatch.setattr(observer_module, "_capture_said", False)
    caplog.clear()
    monkeypatch.setattr(logging.getLogger("nomi"), "disabled", True)
    Observer.from_env("app", prefix="APP_INSPECTOR").close(0.1)
    assert "content capture on" not in caplog.text


def test_responses_span_is_a_model_call_without_app_metadata(monkeypatch, tmp_path):
    enabled(monkeypatch, tmp_path)
    o = Observer.from_env(
        "app", prefix="APP_INSPECTOR", metadata_filter=partial(allowlisted_metadata, keys=("step",))
    )
    rows = capture(o, monkeypatch)
    o.responses(lambda **kw: SimpleNamespace(model="m", id="r", status="completed", usage=None, output_text="ok"), {"input": "hi"})
    assert terminals(rows)["provider_request"][1]["type"] == "response"
    starts = [json.loads(p) for k, p in rows if k == "lifecycle" and json.loads(p)["kind"] == "start"]
    assert starts[0]["metadata"]["type"] == "response"
    o.close(0.1)


def test_from_env_durable_spool(monkeypatch, tmp_path):
    spool = tmp_path / "spool"
    spool.mkdir(mode=0o700)
    enabled(monkeypatch, tmp_path, APP_INSPECTOR_SPOOL_DIR=str(spool))
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "setup_failed"
    assert o.notes[-1] == "APP_INSPECTOR_SPOOL_DIR needs APP_INSPECTOR_SOURCE (the receiver's source name)"
    monkeypatch.setenv("APP_INSPECTOR_SOURCE", "local-sdk")
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    assert o.setup == "enabled" and o.diagnostics()["client_durable"] is True
    with o.observe("step"):
        o.decision("ok")
    o.close(0.5)
