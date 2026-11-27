"""The OpenAI Agents adapter against the real Runner and the real OpenAI models.

Model requests go to a scripted local endpoint (openai_server.py); no provider calls.
"""

import json

import pytest
from agents import (
    Agent,
    ModelSettings,
    OpenAIChatCompletionsModel,
    OpenAIResponsesModel,
    RunHooks,
    Runner,
    function_tool,
)
from agents.tracing import TracingProcessor, set_trace_processors
from openai import AsyncOpenAI
from openai_server import FixtureServer
from opentelemetry.proto.trace.v1.trace_pb2 import Span

from nomi import Observer
from nomi.integrations.openai_agents import instrument, run_hooks


@function_tool
def lookup_order(order_id: str) -> dict:
    """Look up an order."""
    return {"order_id": order_id, "total": 64.0}


@function_tool(failure_error_function=lambda ctx, error: f"failed: {error}")
def refund(order_id: str, amount: float) -> dict:
    """Refund an order."""
    raise RuntimeError(f"processor rejected {order_id}")


class Recorder(TracingProcessor):
    """Stands in for the framework's own exporter: it must keep getting every span."""

    def __init__(self):
        self.ends = []

    def on_trace_start(self, trace):
        pass

    def on_trace_end(self, trace):
        pass

    def on_span_start(self, span):
        pass

    def on_span_end(self, span):
        self.ends.append(span.span_data.type)

    def shutdown(self):
        pass

    def force_flush(self):
        pass


@pytest.fixture
def recorder():
    r = Recorder()
    set_trace_processors([r])
    yield r
    set_trace_processors([])


@pytest.fixture
def observer(monkeypatch, tmp_path):
    token = tmp_path / "token"
    token.write_text("x" * 32)
    for key, value in {
        "APP_INSPECTOR_ENABLED": "1",
        "APP_INSPECTOR_ENDPOINT": "http://127.0.0.1:1",
        "APP_INSPECTOR_TOKEN_FILE": str(token),
    }.items():
        monkeypatch.setenv(key, value)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    obs.rows = []
    monkeypatch.setattr(
        obs.client, "_enqueue", lambda k, p: obs.rows.append((k, p)) or True
    )
    yield obs
    obs.close()


def emitted(rows):
    """Terminal spans as (span, metadata), and lifecycle events."""
    spans = []
    for kind, payload in rows:
        if kind == "traces":
            s = Span.FromString(payload)
            spans.append((s, json.loads(s.attributes[0].value.string_value)))
    events = [json.loads(p) for k, p in rows if k == "lifecycle"]
    return spans, events


def model(server, api="responses"):
    client = AsyncOpenAI(api_key="fixture", base_url=server.url, max_retries=0)
    cls = OpenAIChatCompletionsModel if api == "chat" else OpenAIResponsesModel
    return cls(model="fixture-model", openai_client=client)


def agent(server, api="responses", **settings):
    return Agent(
        name="support",
        instructions="Help the customer.",
        model=model(server, api),
        model_settings=ModelSettings(max_tokens=512, **settings),
        tools=[lookup_order, refund],
    )


STEPS = [
    {
        "calls": [
            ("lookup_order", {"order_id": "A-1"}),
            ("refund", {"order_id": "A-1", "amount": 64.0}),
        ]
    },
    {"text": "Done."},
]


async def test_model_and_tool_calls_are_observed(observer, recorder):
    with FixtureServer(STEPS) as server:
        instrument(observer)
        result = await Runner.run(agent(server), "refund A-1")
    assert result.final_output == "Done."
    spans, _ = emitted(observer.rows)
    models = [m for _, m in spans if m["type"] == "response"]
    assert [m["response_id"] for m in models] == ["resp_0", "resp_1"]
    first = models[0]
    assert first["framework"] == "openai-agents/2"
    assert first["model"] == "fixture-model-2026-01-01"
    assert first["status"] == "completed"
    assert (
        first["usage"]["input_tokens"] == 100 and first["usage"]["output_tokens"] == 10
    )
    assert first["requested_max_output_tokens"] == 512
    assert first["requested_max_output_tokens_source"] == "provider_response_echo"
    tools = {m["name"]: (s, m) for s, m in spans if m["type"] == "function"}
    lookup, failed = tools["lookup_order"][1], tools["refund"]
    assert lookup["tool_call_id"] == "call_0_0"
    assert lookup["tool_call_id_basis"] == "matched_model_response"
    assert lookup["code_location_unavailable"].startswith("tool function not reachable")
    assert "code_location" not in lookup
    assert json.loads(lookup["source_data"]["input"]) == {"order_id": "A-1"}
    # The tool raised; the framework handled it and the span says so.
    assert failed[0].status.code == 2
    assert failed[1]["tool_call_id"] == "call_0_1"
    # Recorded against Ollama: the error read only "Error running tool (non-fatal)".
    # The tool's own message is the error; the framework's span message is kept beside it.
    error = failed[1]["source_data"]["error"]
    assert error["message"]["text"] == "processor rejected A-1"
    assert error["framework_message"] == "Error running tool (non-fatal)"
    # The framework's own processor still saw every span.
    assert recorder.ends.count("function") == 2 and recorder.ends.count("response") == 2
    assert observer.diagnostics()["callback_errors"] == 0


async def test_run_hooks_give_exact_ids_and_code_location(observer, recorder):
    seen = []

    class AppHooks(RunHooks):
        async def on_tool_start(self, context, agent, tool):
            seen.append(tool.name)

    with FixtureServer(STEPS) as server:
        await Runner.run(
            agent(server), "refund A-1", hooks=run_hooks(observer, inner=AppHooks())
        )
    spans, _ = emitted(observer.rows)
    lookup = next(m for _, m in spans if m.get("name") == "lookup_order")
    assert lookup["tool_call_id"] == "call_0_0"
    assert lookup["tool_call_id_basis"] == "run_hook"
    assert lookup["code_location"] == {
        "function": "lookup_order",
        "line": 27,
        "file": "sdk/python/tests/test_openai_agents.py",
    }
    assert seen == ["lookup_order", "refund"]


async def test_runner_inside_a_scope_joins_its_run(observer, recorder):
    with FixtureServer(STEPS) as server:
        instrument(observer)
        with observer.observe(
            "support_turn", workflow="support", group="conv-1", step="reply"
        ):
            observer.decision("refund_approved", "within policy")
            await Runner.run(agent(server), "refund A-1")
    spans, events = emitted(observer.rows)
    scope = next(s for s, m in spans if m.get("name") == "support_turn")
    assert {s.trace_id for s, _ in spans} == {scope.trace_id}
    task = next(s for s, m in spans if m.get("name") == "task")
    assert task.parent_span_id == scope.span_id
    assert all(
        e["trace_id"] == scope.trace_id.hex()
        for e in events
        if e["kind"] in ("start", "producer")
    )


async def test_manual_calls_inside_a_tool_nest_under_it(observer, recorder):
    @function_tool
    def charge(order_id: str) -> dict:
        """Charge an order."""
        for attempt in ("1", "2"):
            with observer.tool(
                "http.post",
                {"order_id": order_id},
                action_id="charge:A-1",
                attempt=attempt,
            ):
                pass
        return {"ok": True}

    steps = [{"calls": [("charge", {"order_id": "A-1"})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        instrument(observer)
        shop = Agent(name="shop", model=model(server), tools=[charge])
        with observer.observe("turn", workflow="shop", group="c-1"):
            await Runner.run(shop, "charge A-1", hooks=run_hooks(observer))
            observer.decision("charged", "after the run")
    spans, _ = emitted(observer.rows)
    tool = next(s for s, m in spans if m.get("name") == "charge")
    turn = next(
        s for s, m in spans if m.get("name") == "turn" and m.get("type") == "manual"
    )
    attempts = [(s, m) for s, m in spans if m.get("name") == "http.post"]
    assert len(attempts) == 2
    assert all(s.parent_span_id == tool.span_id for s, _ in attempts)
    assert all(s.trace_id == turn.trace_id for s, _ in attempts)
    assert [m["logical_action"]["attempt_id"] for _, m in attempts] == ["1", "2"]
    # After the tool, manual work is back under the turn scope.
    assert observer.diagnostics()["callback_errors"] == 0


async def test_identical_calls_in_one_response_are_ambiguous(observer, recorder):
    steps = [
        {
            "calls": [
                ("lookup_order", {"order_id": "A-1"}),
                ("lookup_order", {"order_id": "A-1"}),
            ]
        },
        {"text": "ok"},
    ]
    with FixtureServer(steps) as server:
        instrument(observer)
        await Runner.run(agent(server), "twice")
    spans, _ = emitted(observer.rows)
    lookups = [m for _, m in spans if m.get("name") == "lookup_order"]
    assert len(lookups) == 2
    for m in lookups:
        assert "tool_call_id" not in m
        assert m["tool_call_id_basis"] == "ambiguous_model_response"
        assert m["tool_call_id_candidates"] == ["call_0_0", "call_0_1"]


async def test_chat_completions(observer, recorder):
    with FixtureServer(STEPS) as server:
        instrument(observer)
        await Runner.run(agent(server, "chat"), "refund A-1")
    spans, _ = emitted(observer.rows)
    models = [m for _, m in spans if m["type"] == "response"]
    assert len(models) == 2
    first = models[0]
    assert first["provider_span_type"] == "generation"
    assert first["requested_model"] == "fixture-model"
    assert first["requested_max_output_tokens"] == 512
    assert first["requested_max_output_tokens_source"] == "request"
    assert first["usage"]["input_tokens"] == 100
    # Chat Completions spans carry no finish reason and no returned model; the step
    # says the stop reason is not reported on this route (recorded against Ollama:
    # it was simply absent).
    assert "status" not in first and "model" not in first
    assert first["stop_reason_unavailable"].startswith("not reported on this route")
    lookup = next(m for _, m in spans if m.get("name") == "lookup_order")
    assert lookup["tool_call_id"] == "call_0_0"


async def test_chat_completions_stream_without_usage_is_unknown(observer, recorder):
    # Recorded against Ollama: a stream that carries no usage left the framework's
    # counters at zero, and nomi stored 0 tokens. Unknown is never zero.
    with FixtureServer(STEPS) as server:
        instrument(observer)
        result = Runner.run_streamed(agent(server, "chat"), "refund A-1")
        async for _ in result.stream_events():
            pass
    spans, _ = emitted(observer.rows)
    models = [m for _, m in spans if m["type"] == "response"]
    assert len(models) == 2
    for m in models:
        assert "usage" not in m and m["usage_state"] == "missing"
    # Recorded against Ollama: a streamed call's end event was over the structure
    # bound and dropped whole. It is kept, its input list as one JSON text value.
    assert "output" in models[1]["source_data"]
    kept = models[1]["source_data"]["input"]
    assert kept["state"] == "captured", models[1].get("field_limits")
    assert {"role": "user", "content": "refund A-1"} in json.loads(kept["text"])
    assert "source_data.input" not in models[1].get("field_limits", {})
    assert observer.diagnostics()["dropped"] == 0


async def test_chat_completions_stream_with_usage_is_reported(observer, recorder):
    with FixtureServer(STEPS) as server:
        instrument(observer)
        result = Runner.run_streamed(agent(server, "chat", include_usage=True), "refund A-1")
        async for _ in result.stream_events():
            pass
    spans, _ = emitted(observer.rows)
    models = [m for _, m in spans if m["type"] == "response"]
    assert models[0]["usage"]["input_tokens"] == 100 and models[0]["usage_state"] == "reported"


async def test_chat_completions_names_the_endpoint_not_openai(observer, recorder):
    # Recorded against Ollama: an OpenAI-format client pointed at another server was
    # labelled provider "openai". The provider is unknown; the endpoint is a fact.
    with FixtureServer(STEPS) as server:
        instrument(observer)
        await Runner.run(agent(server, "chat"), "refund A-1")
    spans, _ = emitted(observer.rows)
    first = [m for _, m in spans if m["type"] == "response"][0]
    assert "provider" not in first
    assert first["provider_endpoint"] == server.url.split("//")[1].split("/")[0]


async def test_runner_retry_shows_the_failed_attempt(observer, recorder):
    steps = [{"status": 500}, *STEPS]
    with FixtureServer(steps) as server:
        instrument(observer)
        retry = {
            "max_retries": 1,
            "backoff": {"initial_delay": 0.01},
            "policy": lambda context: True,
        }
        await Runner.run(agent(server, retry=retry), "refund A-1")
    spans, _ = emitted(observer.rows)
    models = [(s, m) for s, m in spans if m["type"] == "response"]
    assert len(models) == 3
    failed, retried = models[0], models[1]
    assert failed[0].status.code == 2 and "response_id" not in failed[1]
    assert retried[1]["response_id"] == "resp_1"
    assert failed[0].parent_span_id == retried[0].parent_span_id  # same turn
    # The failed call's own error, type and status code, not only "Error getting
    # response" (the real error was on the run's top step only before).
    error = failed[1]["source_data"]["error"]
    assert error["type"] == "openai.InternalServerError" and error["status_code"] == 500
    assert failed[1]["provider_attempts"] == 1  # the client's own retries: none here


async def test_adapter_failures_never_reach_the_run(observer, recorder, monkeypatch):
    with FixtureServer(STEPS) as server:
        processor = instrument(observer)

        def broken(*args, **kwargs):
            raise RuntimeError("inspector broke")

        monkeypatch.setattr(observer.client, "completed", broken)
        monkeypatch.setattr(processor, "note_tool", broken)
        result = await Runner.run(
            agent(server), "refund A-1", hooks=run_hooks(observer)
        )
    assert result.final_output == "Done."
    assert observer.diagnostics()["callback_errors"] > 0


def test_disabled_observer_is_a_no_op(monkeypatch):
    monkeypatch.delenv("APP_INSPECTOR_ENABLED", raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    inner = RunHooks()
    assert instrument(obs) is None
    assert run_hooks(obs) is None
    assert run_hooks(obs, inner=inner) is inner


def test_version_range(monkeypatch):
    from nomi import compatibility

    versions = {"openai-agents": "0.24.3", "openai": "3.99.0", "pydantic": "2.14.3"}
    monkeypatch.setattr(compatibility, "version", lambda key: versions[key])
    for key, value in (
        ("openai-agents", "0.20.0"),
        ("openai-agents", "0.25.9"),
        ("openai", "2.45.0"),
        ("openai", "3.99.0"),
    ):
        monkeypatch.setitem(versions, key, value)
        assert compatibility.openai_agents_support()["supported"], (key, value)
    for key, value in (
        ("openai-agents", "0.26.0"),
        ("openai-agents", "0.19.4"),
        ("openai-agents", "0.4.2"),
        ("openai", "2.44.0"),
        ("openai", "4.0.0"),
    ):
        monkeypatch.setitem(versions, key, value)
        assert not compatibility.openai_agents_support()["supported"], (key, value)
        monkeypatch.setitem(
            versions, key, {"openai-agents": "0.24.3", "openai": "3.99.0"}[key]
        )


def history(turns, size):
    """A later turn of a conversation: the application passes the history back in
    (`result.to_input_list()`), so the model call's input is a long list of items."""
    return [
        {"role": "assistant", "content": [{"type": "output_text", "text": f"reply {i} " + "x" * size}], "type": "message", "status": "completed"}
        if i % 2
        else {"role": "user", "content": f"question {i} " + "y" * size}
        for i in range(turns)
    ]


async def test_input_over_one_fields_size_bound_is_kept_as_json_text(observer, recorder):
    items = [*history(7, 600), {"role": "user", "content": "the latest question"}]
    with FixtureServer([{"text": "ok"}]) as server:
        instrument(observer)
        await Runner.run(agent(server), items)
    spans, _ = emitted(observer.rows)
    [call] = [m for _, m in spans if m["type"] == "response"]
    kept = call["source_data"]["input"]
    assert kept["state"] == "truncated"
    assert kept["retained"] == "start_and_end"
    assert kept["text"].startswith('[{"role":"user","content":"question 0 '), kept["text"]
    assert "the latest question" in kept["text"], kept["text"]
    limit = call["field_limits"]["source_data.input"]
    assert limit["state"] == "truncated"
    assert limit["reason"] == "field_budget"
    assert limit["original_json_bytes"] > 4000, limit
    assert call["truncated"] is True
    # The reply and the call's facts are all still there.
    assert call["source_data"]["output"][0]["content"][0]["text"] == "ok"
    assert call["usage"]["input_tokens"] == 100


async def test_input_over_the_events_structure_bound_is_kept_whole_as_json_text(observer, recorder):
    # Small items: the list is within the bound alone, the whole event is not.
    items = [*({"role": "user", "content": f"q{i}"} for i in range(29)), {"role": "user", "content": "the latest question"}]
    with FixtureServer([{"text": "ok"}]) as server:
        instrument(observer)
        await Runner.run(agent(server), items)
    spans, _ = emitted(observer.rows)
    [call] = [m for _, m in spans if m["type"] == "response"]
    kept = call["source_data"]["input"]
    assert kept["state"] == "captured", call.get("field_limits")
    sent = json.loads(kept["text"])
    assert len(sent) == 30 and sent[29]["content"] == "the latest question"
    assert "source_data.input" not in call.get("field_limits", {})
    assert call["source_data"]["output"][0]["content"][0]["text"] == "ok"


SECRET = "sk-" + "FAKE" * 6  # credential-shaped test value, not a key


async def test_captured_content_is_redacted(observer, recorder):
    steps = [{"calls": [("lookup_order", {"order_id": "api_key=" + "F" * 20})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        instrument(observer)
        await Runner.run(agent(server), f"my key is {SECRET}, refund A-1")
    stored = json.dumps([json.loads(p) if k == "lifecycle" else emitted([(k, p)])[0][0][1] for k, p in observer.rows])
    assert SECRET not in stored and "F" * 20 not in stored
    assert "[redacted]" in stored
