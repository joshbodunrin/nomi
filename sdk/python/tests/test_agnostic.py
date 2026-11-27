"""Provider- and domain-neutral helpers: step, model_call, provider readers, tool."""

import json
from functools import partial
from types import SimpleNamespace

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from nomi import Client, Observer
from nomi.observer import allowlisted_metadata


@pytest.fixture
def observed(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0, capture_content=True)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    # An application allowlist that knows none of the SDK's own fields.
    yield Observer(c, metadata_filter=partial(allowlisted_metadata, keys=("ticket",))), rows
    c.close(0.1)


def spans(rows):
    out = []
    for kind, payload in rows:
        if kind == "traces":
            span = Span.FromString(payload)
            out.append((span, json.loads(span.attributes[0].value.string_value)))
    return out


def by_name(rows, name):
    return [(s, m) for s, m in spans(rows) if m["name"] == name]


class ProviderDown(Exception):
    pass


def test_step_titles_without_app_metadata(observed):
    o, rows = observed
    with o.observe("handle_ticket", {"ticket": "T-1", "step": "dropped"}, step="draft reply", workflow="support", group="T-1"):
        pass
    _, meta = spans(rows)[0]
    assert meta["step"] == "draft reply" and meta["ticket"] == "T-1"


def test_model_call_any_provider(observed):
    o, rows = observed
    with o.model_call("local-llama-3", provider="ollama", input=[{"role": "user", "content": "summarise the diff"}], instructions="Be brief.") as call:
        call.finish("Two files changed.", usage={"prompt_tokens": 40, "completion_tokens": 6, "ignored": 1}, returned_model="local-llama-3")
    _, meta = spans(rows)[0]
    assert meta["type"] == "response" and meta["provider"] == "ollama"
    assert meta["requested_model"] == "local-llama-3" and meta["returned_model"] == "local-llama-3"
    assert meta["usage"] == {"input_tokens": 40, "output_tokens": 6} and meta["usage_state"] == "reported"
    source = meta["source_data"]
    assert source["output"]["text"] == "Two files changed." and source["instructions"]["text"] == "Be brief."
    assert "summarise the diff" in source["input"]["text"]


def test_model_call_error_keeps_prompt(observed):
    o, rows = observed
    with pytest.raises(ProviderDown):
        with o.model_call("m", provider="any", input="hello"):
            raise ProviderDown("503 from provider")
    span, meta = spans(rows)[0]
    assert span.status.code == Status.STATUS_CODE_ERROR
    assert meta["source_data"]["error"]["type"].endswith("ProviderDown")
    assert meta["source_data"]["input"]["text"] == "hello"


def test_anthropic_messages(observed):
    o, rows = observed
    reply = SimpleNamespace(
        id="msg_1", model="claude-test", stop_reason="tool_use",
        content=[SimpleNamespace(type="text", text="Checking the order."),
                 SimpleNamespace(type="tool_use", name="lookup_order", input={"id": "81"})],
        usage=SimpleNamespace(input_tokens=120, output_tokens=30, cache_read_input_tokens=100),
    )
    result = o.anthropic(lambda **kw: reply, {"model": "claude-test", "system": "You are support.", "messages": [{"role": "user", "content": "Where is order 81?"}]})
    assert result is reply
    _, meta = spans(rows)[0]
    assert meta["provider"] == "anthropic" and meta["response_id"] == "msg_1" and meta["status"] == "tool_use"
    assert meta["usage"] == {"input_tokens": 120, "output_tokens": 30, "input_tokens_details": {"cached_tokens": 100}}
    output = meta["source_data"]["output"]["text"]
    assert output.startswith("Checking the order.") and '"tool_use": "lookup_order"' in output
    assert meta["source_data"]["instructions"]["text"] == "You are support."


def test_chat_completions_any_compatible_endpoint(observed):
    o, rows = observed
    reply = {
        "id": "chatcmpl-1", "model": "gpt-test",
        "choices": [{"finish_reason": "stop", "message": {"content": "LGTM with one nit."}}],
        "usage": {"prompt_tokens": 500, "completion_tokens": 12, "total_tokens": 512,
                  "prompt_tokens_details": {"cached_tokens": 200}, "completion_tokens_details": {"reasoning_tokens": 4}},
    }
    o.chat_completions(lambda **kw: reply, {"model": "gpt-test", "messages": [{"role": "user", "content": "review"}]}, provider="openrouter")
    _, meta = spans(rows)[0]
    assert meta["provider"] == "openrouter" and meta["status"] == "stop"
    assert meta["usage"] == {"input_tokens": 500, "output_tokens": 12, "total_tokens": 512,
                             "input_tokens_details": {"cached_tokens": 200}, "output_tokens_details": {"reasoning_tokens": 4}}
    assert meta["source_data"]["output"]["text"] == "LGTM with one nit."


class RawResponse:
    """Shape of a `with_raw_response` result: headers, the HTTP response, and parse()."""

    def __init__(self, body):
        self.headers = {"x-ratelimit-remaining-requests": "0"}
        self.http_response = object()
        self._body, self.parsed = body, 0

    def parse(self):
        self.parsed += 1
        return self._body


def test_raw_responses_recorded_and_returned_unchanged(observed):
    o, rows = observed
    chat = RawResponse({"model": "gpt-test", "choices": [{"finish_reason": "stop", "message": {"content": "{}"}}],
                        "usage": {"prompt_tokens": 50, "completion_tokens": 2}})
    messages = RawResponse(SimpleNamespace(model="claude-test", stop_reason="end_turn", id="msg_1",
                                           content=[SimpleNamespace(type="text", text="hi")],
                                           usage=SimpleNamespace(input_tokens=9, output_tokens=1)))
    assert o.chat_completions(lambda **kw: chat, {"model": "gpt-test", "messages": []}) is chat
    assert o.anthropic(lambda **kw: messages, {"model": "claude-test", "messages": [], "max_tokens": 10}) is messages
    (_, first), (_, second) = spans(rows)[:2]
    assert first["status"] == "stop" and first["usage"]["input_tokens"] == 50
    assert first["source_data"]["output"]["text"] == "{}"
    assert second["status"] == "end_turn" and second["usage"]["output_tokens"] == 1
    assert chat.headers["x-ratelimit-remaining-requests"] == "0"


def test_tool_retry_effect_and_failure(observed):
    o, rows = observed
    with pytest.raises(TimeoutError):
        with o.tool("issue_refund", {"order": "81", "amount": 20}, action_id="refund:81", attempt="1") as t:
            t.effect("unknown", "payments:pending")
            raise TimeoutError("gateway timed out")
    with o.tool("issue_refund", {"order": "81", "amount": 20}, action_id="refund:81", attempt="2") as t:
        t.result({"refund_id": "R-9"})
        t.effect("committed", "payments:R-9")
    with pytest.raises(ValueError):
        with o.tool("lookup_order", {"id": "x"}, action_id="lookup:x"):
            raise ValueError("no such order")
    (first, a1), (second, a2) = by_name(rows, "issue_refund")
    assert a1["type"] == "function" and a1["tool"] == "issue_refund"
    assert a1["logical_action"]["result"] == "effect_unknown" and a1["logical_action"]["effect"]["state"] == "unknown"
    assert first.status.code == Status.STATUS_CODE_ERROR
    assert a2["logical_action"] == {"action_id": "refund:81", "attempt_id": "2", "role": "execution", "result": "completed",
                                    "effect": {"state": "committed", "authority": "application", "reference": "payments:R-9"}}
    assert a2["source_data"]["output"]["text"] == '{"refund_id":"R-9"}'
    assert '"order":"81"' in a2["source_data"]["input"]["text"]
    (_, failed), = by_name(rows, "lookup_order")
    assert failed["logical_action"]["result"] == "execution_failed" and failed["logical_action"]["attempt_id"]


def test_tool_reuse_and_plain_call(observed):
    o, rows = observed
    with o.tool("fetch_docs", {"q": "refund policy"}, action_id="docs:refund") as t:
        t.reused("cache", "docs", "refund-policy-v3")
    with o.tool("format_reply"):
        pass
    (_, reused), = by_name(rows, "fetch_docs")
    assert reused["logical_action"]["result"] == "reused" and "effect" not in reused["logical_action"]
    assert reused["logical_action"]["role"] == "request"
    assert reused["logical_action"]["reuse_of"] == {"namespace": "cache", "kind": "docs", "value": "refund-policy-v3"}
    (_, plain), = by_name(rows, "format_reply")
    assert plain["type"] == "function" and "logical_action" not in plain


def test_disabled_observer_runs_everything(observed):
    o = Observer()
    with o.model_call("m", provider="p", input="x") as call:
        call.finish("y", usage={"input_tokens": 1})
    with o.tool("t", {"a": 1}, action_id="a") as t:
        t.result(1)
        t.effect("completed", "ref")
    assert o.anthropic(lambda **kw: "raw", {"model": "m"}) == "raw"
    assert o.chat_completions(lambda **kw: "raw", {"model": "m"}) == "raw"
    with o.observe("s", step="x"):
        pass


def test_requested_output_cap_recorded_by_each_helper(observed):
    o, rows = observed
    o.responses(lambda **kw: SimpleNamespace(), {"model": "m", "max_output_tokens": 16384})
    o.anthropic(lambda **kw: SimpleNamespace(), {"model": "m", "max_tokens": 4096})
    o.chat_completions(lambda **kw: SimpleNamespace(), {"model": "m", "max_completion_tokens": 2048})
    o.chat_completions(lambda **kw: SimpleNamespace(), {"model": "m", "max_tokens": 1024})
    with o.model_call("m", provider="any", max_output_tokens=512):
        pass
    caps = [m.get("requested_max_output_tokens") for _, m in spans(rows)]
    assert caps == [16384, 4096, 2048, 1024, 512]


def test_no_requested_output_cap_is_not_recorded(observed):
    o, rows = observed

    class NotGiven:  # stands in for a provider client's "not given" placeholder
        pass

    o.responses(lambda **kw: SimpleNamespace(), {"model": "m"})
    o.anthropic(lambda **kw: SimpleNamespace(), {"model": "m", "max_tokens": None})
    o.chat_completions(lambda **kw: SimpleNamespace(), {"model": "m", "max_completion_tokens": NotGiven()})
    with o.model_call("m", provider="any"):
        pass
    with o.model_call("m", provider="any", max_output_tokens=0):
        pass
    assert len(spans(rows)) == 5
    assert all("requested_max_output_tokens" not in m for _, m in spans(rows))


def test_streamed_chat_completions_is_not_a_success(observed):
    # Recorded against Ollama: a streamed call was shown as a success at the moment the
    # stream opened, with no reply. The stream is returned untouched; the step has no
    # status and says its reply was not observed.
    o, rows = observed
    stream = iter(["chunk"])
    assert o.chat_completions(lambda **kw: stream, {"model": "m", "messages": [], "stream": True}) is stream
    assert list(stream) == ["chunk"]
    span, meta = spans(rows)[0]
    assert span.status.code == Status.STATUS_CODE_UNSET
    assert meta["reply_not_observed"].startswith("streamed:")
    assert "usage" not in meta and "status" not in meta


def test_reasoning_is_kept_apart_from_the_reply(observed):
    # Recorded against Ollama (deepseek-r1 through model_call): finish() had no place
    # for the model's thinking, so it was dropped with nothing saying so.
    o, rows = observed
    with o.model_call("deepseek-r1:1.5b", provider="ollama", input=[{"role": "user", "content": "refund?"}]) as call:
        call.finish("Yes, you can get a refund.", reasoning="Okay, the customer wants a refund.", usage={"input_tokens": 9, "output_tokens": 40})
    _, meta = spans(rows)[0]
    assert meta["source_data"]["output"]["text"] == "Yes, you can get a refund."
    assert meta["source_data"]["reasoning"]["text"] == "Okay, the customer wants a refund."


def test_chat_completions_records_reasoning_beside_the_reply(observed):
    o, rows = observed
    reply = {"model": "deepseek-r1:1.5b", "choices": [{"finish_reason": "stop", "message": {"content": "Four.", "reasoning": "2 plus 2 is 4."}}],
             "usage": {"prompt_tokens": 10, "completion_tokens": 20}}
    o.chat_completions(lambda **kw: reply, {"model": "deepseek-r1:1.5b", "messages": []}, provider="ollama")
    _, meta = spans(rows)[0]
    assert meta["source_data"]["output"]["text"] == "Four."
    assert meta["source_data"]["reasoning"]["text"] == "2 plus 2 is 4."


def test_reasoning_follows_the_content_rules(monkeypatch):
    # Content capture off: no reasoning text either.
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0, capture_content=False)
    rows = []
    monkeypatch.setattr(c, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    with Observer(c).model_call("m") as call:
        call.finish("reply", reasoning="private thinking")
    c.close(0.1)
    _, meta = spans(rows)[0]
    assert "private thinking" not in json.dumps(meta) and "source_data" not in meta


def test_ollama_usage_names_are_read(observed):
    # Recorded against Ollama: finish(usage=) given Ollama's own counter names
    # recorded no tokens, and said nothing.
    o, rows = observed
    with o.model_call("qwen2.5:0.5b", provider="ollama") as call:
        call.finish("ok", usage={"prompt_eval_count": 628, "eval_count": 45})
    _, meta = spans(rows)[0]
    assert meta["usage"] == {"input_tokens": 628, "output_tokens": 45} and meta["usage_state"] == "reported"
    assert "usage_keys_not_read" not in meta


def test_unknown_usage_names_are_named_not_ignored(observed):
    o, rows = observed
    with o.model_call("m") as call:
        call.finish("ok", usage={"tokens_in": 10, "tokens_out": 2})
    with o.model_call("m") as call:
        call.finish("ok", usage={"input_tokens": 10, "output_tokens": 2, "total_duration": 9})
    (_, none), (_, some) = spans(rows)[:2]
    assert "usage" not in none and none["usage_state"] == "missing"
    assert none["usage_keys_not_read"] == ["tokens_in", "tokens_out"]
    assert some["usage"] == {"input_tokens": 10, "output_tokens": 2} and some["usage_keys_not_read"] == ["total_duration"]


class FakeResource:
    """An OpenAI-format client resource: `create` is bound, the client has a base_url."""

    def __init__(self, base_url, reply):
        self._client = SimpleNamespace(base_url=base_url)
        self.reply = reply

    def create(self, **kwargs):
        return self.reply


def raw_wrapper(bound):
    """Stands in for `with_raw_response.create`: a function wrapping the bound method."""

    def create(**kwargs):
        return bound(**kwargs)

    create.__wrapped__ = bound
    return create


CHAT = {"model": "m", "choices": [{"finish_reason": "stop", "message": {"content": "ok"}}]}


@pytest.mark.parametrize("wrap", [lambda bound: bound, raw_wrapper])
def test_chat_completions_provider_comes_from_the_client(observed, wrap):
    o, rows = observed
    args = {"model": "m", "messages": []}
    o.chat_completions(wrap(FakeResource("https://api.openai.com/v1/", CHAT).create), args)
    o.chat_completions(wrap(FakeResource("http://127.0.0.1:11434/v1/", CHAT).create), args)
    o.chat_completions(wrap(FakeResource("http://127.0.0.1:11434/v1/", CHAT).create), args, provider="ollama")
    o.chat_completions(lambda **kw: CHAT, args)  # no client to read
    (_, openai), (_, local), (_, named), (_, unknown) = spans(rows)
    assert openai["provider"] == "openai" and "provider_endpoint" not in openai
    assert "provider" not in local and local["provider_endpoint"] == "127.0.0.1:11434"
    assert named["provider"] == "ollama" and "provider_endpoint" not in named
    assert "provider" not in unknown and "provider_endpoint" not in unknown


@pytest.mark.parametrize("wrap", [lambda bound: bound, raw_wrapper])
def test_responses_provider_comes_from_the_client(observed, wrap):
    o, rows = observed
    reply = SimpleNamespace(model="m", id="r", status="completed", usage=None, output_text="ok")
    o.responses(wrap(FakeResource("https://api.openai.com/v1/", reply).create), {"model": "m", "input": "hi"})
    o.responses(wrap(FakeResource("http://localhost:8000/v1", reply).create), {"model": "m", "input": "hi"})
    o.responses(lambda **kw: reply, {"model": "m", "input": "hi"})
    (_, openai), (_, local), (_, unknown) = spans(rows)
    assert openai["provider"] == "openai" and "provider_endpoint" not in openai
    assert "provider" not in local and local["provider_endpoint"] == "localhost:8000"
    assert "provider" not in unknown and "provider_endpoint" not in unknown
