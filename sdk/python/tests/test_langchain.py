"""The LangChain adapter against real LangChain, LangGraph and provider wrappers.

Model requests go to a scripted local endpoint (openai_server.py); no provider calls.
"""

import asyncio
import json
import operator
import re
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Annotated, TypedDict

import pytest
from langchain.agents import create_agent
from langchain_anthropic import ChatAnthropic
from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.tools import ToolException, tool
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.graph import END, START, StateGraph
from langgraph.types import Command, RetryPolicy, interrupt
from openai_server import FixtureServer
from opentelemetry.proto.trace.v1.trace_pb2 import Span

from nomi import Observer
from nomi.integrations.langchain import instrument


@tool
def lookup_order(order_id: str) -> dict:
    """Look up an order."""
    return {"order_id": order_id, "total": 64.0}


@tool
def refund(order_id: str, amount: float) -> dict:
    """Refund an order."""
    raise ToolException(f"processor rejected {order_id}")


refund.handle_tool_error = True


@tool
def broken(order_id: str) -> str:
    """Fails with an exception the tool does not handle."""
    raise RuntimeError(f"backoffice down for {order_id}")


STEPS = [
    {
        "calls": [
            ("lookup_order", {"order_id": "A-1"}),
            ("refund", {"order_id": "A-1", "amount": 64.0}),
        ]
    },
    {"text": "Done."},
]
QUESTION = {"messages": [{"role": "user", "content": "refund A-1"}]}


class AppCallbacks(BaseCallbackHandler):
    """Stands in for the app's own callbacks: they must keep getting every event."""

    def __init__(self):
        self.tools, self.models = [], 0

    def on_tool_start(self, serialized, input_str, **kwargs):
        self.tools.append(serialized["name"])

    def on_llm_end(self, response, **kwargs):
        self.models += 1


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
    for key in ("LANGSMITH_TRACING", "LANGCHAIN_TRACING_V2", "LANGSMITH_API_KEY"):
        monkeypatch.delenv(key, raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    obs.rows = []
    lock = threading.Lock()

    def enqueue(kind, payload):
        with lock:
            obs.rows.append((kind, payload))
        return True

    monkeypatch.setattr(obs.client, "_enqueue", enqueue)
    instrument(obs)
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


def anthropic(server, **kw):
    kw.setdefault("max_retries", 0)
    return ChatAnthropic(
        model="claude-sonnet-5-5", api_key="fixture", base_url=server.base, max_tokens=512, **kw
    )


def openai(server, **kw):
    return ChatOpenAI(
        model="gpt-5", api_key="fixture", base_url=server.url, max_tokens=512, max_retries=0, **kw
    )


def by_type(spans, kind):
    return [(s, m) for s, m in spans if m.get("type") == kind]


def text(field):
    return field["text"]


def test_model_and_tool_calls_are_observed(observer):
    app = AppCallbacks()
    with FixtureServer(STEPS) as server:
        agent = create_agent(anthropic(server), [lookup_order, refund], system_prompt="Help.")
        result = agent.invoke(QUESTION, {"callbacks": [app]})
    assert result["messages"][-1].content == "Done."
    spans, _ = emitted(observer.rows)
    assert {m["framework"] for _, m in spans} == {"langchain/1"}
    models = [m for _, m in by_type(spans, "response")]
    assert [m["response_id"] for m in models] == ["msg_0", "msg_1"]
    first = models[0]
    assert first["provider"] == "anthropic"
    assert first["requested_model"] == "claude-sonnet-5-5"
    assert first["model"] == "fixture-model-2026-01-01"
    assert first["status"] == "tool_use" and models[1]["status"] == "end_turn"
    assert first["usage"] == {"input_tokens": 100, "output_tokens": 10, "total_tokens": 110}
    assert first["requested_max_output_tokens"] == 512
    assert first["requested_max_output_tokens_source"] == "request"
    assert "Help." in text(first["source_data"]["input"])
    assert "toolu_0_1" in text(first["source_data"]["output"])
    tools = {m["name"]: (s, m) for s, m in by_type(spans, "function")}
    lookup, rejected = tools["lookup_order"], tools["refund"]
    assert lookup[1]["tool_call_id"] == "toolu_0_0"
    assert lookup[1]["tool_call_id_basis"] == "callback"
    assert lookup[1]["code_location"] == {
        "function": "lookup_order",
        "line": 30,
        "file": "sdk/python/tests/test_langchain.py",
    }
    assert json.loads(text(lookup[1]["source_data"]["input"])) == {"order_id": "A-1"}
    assert json.loads(text(lookup[1]["source_data"]["output"])) == {
        "order_id": "A-1",
        "total": 64.0,
    }
    assert lookup[0].status.code == 1
    # The tool handled its own error; the framework reports it as an error result.
    assert rejected[0].status.code == 2
    assert rejected[1]["tool_call_id"] == "toolu_0_1"
    assert "processor rejected A-1" in text(rejected[1]["source_data"]["output"])
    # Recorded against Ollama: the error message was empty. The tool's error text is it.
    assert "processor rejected A-1" in rejected[1]["source_data"]["error"]["message"]["text"]
    # The app's own callbacks still saw everything.
    assert sorted(app.tools) == ["lookup_order", "refund"] and app.models == 2
    assert observer.diagnostics()["callback_errors"] == 0


def test_graph_structure_and_steps(observer):
    with FixtureServer(STEPS) as server:
        agent = create_agent(anthropic(server), [lookup_order, refund])
        agent.invoke(QUESTION)
    spans, _ = emitted(observer.rows)
    ids = {s.span_id: (s, m) for s, m in spans}
    root = [(s, m) for s, m in spans if not s.parent_span_id]
    assert len(root) == 1 and root[0][1]["name"] == "LangGraph"
    assert {s.trace_id for s, _ in spans} == {root[0][0].trace_id}
    steps = [m["step"] for _, m in spans if "step" in m]
    assert sorted(steps) == ["model", "model", "tools", "tools"]
    for s, m in by_type(spans, "response"):
        assert ids[s.parent_span_id][1]["step"] == "model"
    for s, m in by_type(spans, "function"):
        parent = ids[s.parent_span_id][1]
        assert parent["step"] == "tools" and parent["graph_step"] == 2
        assert parent["graph_task"].startswith("tools:")


def test_openai_chat_model(observer):
    with FixtureServer(STEPS) as server:
        create_agent(openai(server), [lookup_order, refund]).invoke(QUESTION)
    spans, _ = emitted(observer.rows)
    first = by_type(spans, "response")[0][1]
    # ChatOpenAI pointed at a server other than api.openai.com: provider unknown, and
    # where the request went (recorded against Ollama: it was labelled "openai").
    assert "provider" not in first
    assert first["provider_endpoint"] == server.url.split("//")[1].split("/")[0]
    assert first["requested_model"] == "gpt-5"
    assert first["status"] == "tool_calls"
    assert first["response_id"] == "chatcmpl_0"
    assert first["usage"]["input_tokens"] == 100
    assert first["requested_max_output_tokens"] == 512
    lookup = next(m for _, m in spans if m.get("name") == "lookup_order")
    assert lookup["tool_call_id"] == "call_0_0"


def test_streaming(observer):
    with FixtureServer(STEPS + STEPS) as server:
        agent = create_agent(anthropic(server), [lookup_order, refund])
        for _ in agent.stream(QUESTION, stream_mode="messages"):
            pass
        agent = create_agent(openai(server), [lookup_order, refund])
        for _ in agent.stream(QUESTION, stream_mode="messages"):
            pass
    spans, _ = emitted(observer.rows)
    models = [m for _, m in by_type(spans, "response")]
    claude, gpt = models[:2], models[2:]
    assert [m["status"] for m in claude] == ["tool_use", "end_turn"]
    assert claude[0]["usage"]["output_tokens"] == 10
    # Streamed Anthropic messages carry no provider message ID: left out, not guessed.
    assert all("response_id" not in m for m in claude)
    # OpenAI streams carry no usage unless the app asks for it (stream_usage).
    assert all(m["usage_state"] == "missing" and "usage" not in m for m in gpt)
    assert [m["status"] for m in gpt] == ["tool_calls", "stop"]
    assert len(by_type(spans, "function")) == 4


async def test_async_and_astream(observer):
    with FixtureServer(STEPS + STEPS) as server:
        agent = create_agent(anthropic(server), [lookup_order, refund])
        await agent.ainvoke(QUESTION)
        async for _ in agent.astream(QUESTION, stream_mode="messages"):
            pass
    spans, _ = emitted(observer.rows)
    assert len(by_type(spans, "response")) == 4
    tools = [m for _, m in by_type(spans, "function")]
    assert len(tools) == 4
    assert all(m["code_location"]["file"] == "sdk/python/tests/test_langchain.py" for m in tools)
    assert len({s.trace_id for s, _ in spans}) == 2
    assert observer.diagnostics()["callback_errors"] == 0


def test_runs_inside_a_scope_join_it(observer):
    with FixtureServer(STEPS) as server:
        agent = create_agent(anthropic(server), [lookup_order, refund])
        with observer.observe("support_turn", workflow="support", group="conv-1", step="reply"):
            agent.invoke(QUESTION)
            observer.decision("refund_declined", "processor rejected")
    spans, events = emitted(observer.rows)
    scope = next(s for s, m in spans if m.get("name") == "support_turn")
    assert {s.trace_id for s, _ in spans} == {scope.trace_id}
    graph = next(s for s, m in spans if m.get("name") == "LangGraph")
    assert graph.parent_span_id == scope.span_id
    assert all(e["trace_id"] == scope.trace_id.hex() for e in events if e["kind"] == "start")


def _manual_tool(observer):
    @tool
    def charge(order_id: str) -> dict:
        """Charge an order."""
        for attempt in ("1", "2"):
            with observer.tool("http.post", {"order_id": order_id}, action_id="charge:A-1", attempt=attempt):
                pass
        return {"ok": True}

    @tool
    async def acharge(order_id: str) -> dict:
        """Charge an order (async)."""
        for attempt in ("1", "2"):
            with observer.tool("http.post", {"order_id": order_id}, action_id="charge:A-2", attempt=attempt):
                await asyncio.sleep(0)
        return {"ok": True}

    return charge, acharge


def _check_nested(observer, name, action):
    spans, _ = emitted(observer.rows)
    owner = next(s for s, m in spans if m.get("name") == name and m["type"] == "function")
    turn = next(s for s, m in spans if m.get("name") == "turn")
    attempts = [(s, m) for s, m in spans if m.get("name") == "http.post" and m["logical_action"]["action_id"] == action]
    assert len(attempts) == 2
    assert all(s.parent_span_id == owner.span_id for s, _ in attempts)
    assert all(s.trace_id == turn.trace_id for s, _ in attempts)
    # After the tool, manual work is back under the turn scope.
    after = next(s for s, m in spans if m.get("name") == "after")
    assert after.parent_span_id == turn.span_id


@pytest.mark.parametrize("mode", ["sync", "stream"])
def test_manual_calls_inside_a_tool_nest_under_it(observer, mode):
    charge, _ = _manual_tool(observer)
    steps = [{"calls": [("charge", {"order_id": "A-1"})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        agent = create_agent(anthropic(server), [charge])
        with observer.observe("turn", workflow="shop", group="c-1"):
            if mode == "sync":
                agent.invoke(QUESTION)
            else:
                for _ in agent.stream(QUESTION, stream_mode="messages"):
                    pass
            with observer.observe("after"):
                pass
    _check_nested(observer, "charge", "charge:A-1")
    assert observer.diagnostics()["callback_errors"] == 0


async def test_manual_calls_inside_an_async_tool_nest_under_it(observer):
    _, acharge = _manual_tool(observer)
    steps = [{"calls": [("acharge", {"order_id": "A-2"})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        agent = create_agent(anthropic(server), [acharge])
        with observer.observe("turn", workflow="shop", group="c-1"):
            await agent.ainvoke(QUESTION)
            with observer.observe("after"):
                pass
    _check_nested(observer, "acharge", "charge:A-2")


def test_unhandled_tool_error(observer):
    steps = [{"calls": [("broken", {"order_id": "A-1"})]}, {"text": "x"}]
    with FixtureServer(steps) as server, pytest.raises(RuntimeError, match="backoffice down"):
        create_agent(anthropic(server), [broken]).invoke(QUESTION)
    spans, _ = emitted(observer.rows)
    s, m = next((s, m) for s, m in spans if m.get("name") == "broken")
    assert s.status.code == 2
    assert m["tool_call_id"] == "toolu_0_0"
    assert m["source_data"]["error"]["type"] == "RuntimeError"
    assert "backoffice down for A-1" in text(m["source_data"]["error"]["message"])
    root = next(s for s, m in spans if not s.parent_span_id)
    assert root.status.code == 2


def test_model_retries(observer):
    with FixtureServer([{"status": 500}, {"text": "ok"}, {"status": 529}, {"text": "ok"}]) as server:
        # A retry LangChain runs is a separate failed call; one inside the provider's
        # client is one longer call.
        anthropic(server).with_retry(stop_after_attempt=2, wait_exponential_jitter=False).invoke("hi")
        anthropic(server, max_retries=2).invoke("hi")
        assert len(server.script.requests) == 4
    spans, _ = emitted(observer.rows)
    models = by_type(spans, "response")
    assert [s.status.code for s, _ in models] == [2, 1, 1]
    assert models[0][0].parent_span_id == models[1][0].parent_span_id
    # The error class the provider package raised: langchain-anthropic 1.7 wraps a 500
    # in its own AnthropicAPIError, 1.4 lets anthropic's InternalServerError through.
    assert re.fullmatch(r"(langchain_)?anthropic\.(\w+\.)*\w*Error", models[0][1]["source_data"]["error"]["type"])


class Counter(TypedDict):
    n: Annotated[list, operator.add]


def test_node_retry_interrupt_and_resume(observer):
    calls = {"flaky": 0}

    def flaky(state):
        calls["flaky"] += 1
        if calls["flaky"] == 1:
            raise ConnectionError("transient")
        return {"n": ["flaky"]}

    def approve(state):
        return {"n": [f"approve:{interrupt('approve?')}"]}

    graph = StateGraph(Counter)
    graph.add_node("flaky", flaky, retry_policy=RetryPolicy(max_attempts=2, initial_interval=0.01, retry_on=ConnectionError))
    graph.add_node("approve", approve)
    graph.add_edge(START, "flaky")
    graph.add_edge("flaky", "approve")
    graph.add_edge("approve", END)
    app = graph.compile(checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t1"}}
    assert "__interrupt__" in app.invoke({"n": []}, config)
    assert app.invoke(Command(resume="yes"), config)["n"] == ["flaky", "approve:yes"]
    spans, _ = emitted(observer.rows)
    flakes = [(s, m) for s, m in spans if m.get("step") == "flaky"]
    assert [s.status.code for s, _ in flakes] == [2, 1]
    assert flakes[0][1]["graph_task"] == flakes[1][1]["graph_task"]
    approvals = [(s, m) for s, m in spans if m.get("step") == "approve"]
    paused, resumed = approvals
    # An interrupt pauses the run; it is not a failure.
    assert paused[0].status.code == 0
    assert paused[1]["deferred"]["type"] == "langgraph.errors.GraphInterrupt"
    assert resumed[0].status.code == 1
    assert paused[1]["graph_task"] == resumed[1]["graph_task"]
    assert paused[0].trace_id != resumed[0].trace_id  # the resume is a new run
    roots = [s for s, _ in spans if not s.parent_span_id]
    assert [s.status.code for s in roots] == [1, 1]


def test_runs_from_app_threads_are_recorded(observer):
    with FixtureServer([{"text": "a"}, {"text": "b"}]) as server:
        model = anthropic(server)
        worker = threading.Thread(target=lambda: model.invoke("x"))
        worker.start()
        worker.join()
        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(1) as pool:
            pool.submit(model.invoke, "y").result()
    spans, _ = emitted(observer.rows)
    assert len(by_type(spans, "response")) == 2


class LangSmithRecorder(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        self.server.paths.append(self.path)
        self._reply()

    def do_POST(self):
        self.rfile.read(int(self.headers.get("content-length") or 0))
        self.server.paths.append(self.path)
        self._reply()

    do_PATCH = do_POST

    def _reply(self):
        body = b"{}"
        self.send_response(200)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def test_beside_langsmith(observer):
    from langchain_core.tracers.context import tracing_v2_enabled
    from langchain_core.tracers.langchain import wait_for_all_tracers
    from langsmith import Client

    smith = ThreadingHTTPServer(("127.0.0.1", 0), LangSmithRecorder)
    smith.paths = []
    threading.Thread(target=smith.serve_forever, daemon=True).start()
    try:
        client = Client(api_url=f"http://127.0.0.1:{smith.server_address[1]}", api_key="fixture")
        with FixtureServer(STEPS) as server, tracing_v2_enabled(project_name="fixture", client=client):
            create_agent(anthropic(server), [lookup_order, refund]).invoke(QUESTION)
        wait_for_all_tracers()
        client.flush()
    finally:
        smith.shutdown()
        smith.server_close()
    assert any("runs" in p for p in smith.paths)
    spans, _ = emitted(observer.rows)
    assert len(by_type(spans, "response")) == 2 and len(by_type(spans, "function")) == 2


def test_adapter_failures_never_reach_the_run(observer, monkeypatch):
    def broken_client(*args, **kwargs):
        raise RuntimeError("inspector broke")

    monkeypatch.setattr(observer.client, "completed", broken_client)
    monkeypatch.setattr(observer.client, "lifecycle", broken_client)
    with FixtureServer(STEPS) as server:
        result = create_agent(anthropic(server), [lookup_order, refund]).invoke(QUESTION)
    assert result["messages"][-1].content == "Done."
    assert observer.diagnostics()["callback_errors"] > 0


def test_metadata_profile_records_no_content(monkeypatch, tmp_path):
    token = tmp_path / "token"
    token.write_text("x" * 32)
    for key, value in {
        "APP_INSPECTOR_ENABLED": "1",
        "APP_INSPECTOR_ENDPOINT": "http://127.0.0.1:1",
        "APP_INSPECTOR_TOKEN_FILE": str(token),
        "APP_INSPECTOR_PROFILE": "metadata",
    }.items():
        monkeypatch.setenv(key, value)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    rows = []
    monkeypatch.setattr(obs.client, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    instrument(obs)
    try:
        with FixtureServer(STEPS) as server:
            create_agent(anthropic(server), [lookup_order, refund]).invoke(QUESTION)
    finally:
        obs.close()
    spans, _ = emitted(rows)
    assert spans and all("source_data" not in m for _, m in spans)
    lookup = next(m for _, m in spans if m.get("name") == "lookup_order")
    assert lookup["tool_call_id"] == "toolu_0_0" and "code_location" in lookup


def test_disabled_observer_is_a_no_op(monkeypatch):
    monkeypatch.delenv("APP_INSPECTOR_ENABLED", raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    assert instrument(obs) is None


def test_instrument_is_idempotent(observer):
    assert instrument(observer) is instrument(observer)


def test_version_range(monkeypatch):
    from nomi import compatibility

    versions = {
        "langchain-core": "1.8.4",
        "langgraph": "1.2.30",
        "langchain": "1.5.2",
        "langchain-anthropic": "1.7.10",
        "langchain-openai": None,
    }

    def fake(name):
        if versions.get(name) is None:
            raise compatibility.PackageNotFoundError(name)
        return versions[name]

    monkeypatch.setattr(compatibility, "version", fake)
    assert compatibility.langchain_support()["supported"]
    # langgraph and langchain are optional; langchain-core is required.
    monkeypatch.setitem(versions, "langgraph", None)
    monkeypatch.setitem(versions, "langchain", None)
    assert compatibility.langchain_support()["supported"]
    for key, value in (("langchain-core", "1.1.2"), ("langgraph", "1.0.2"), ("langchain", "1.1.0")):
        monkeypatch.setitem(versions, key, value)
        assert compatibility.langchain_support()["supported"], (key, value)
    for key, value in (
        ("langchain-core", None),
        ("langchain-core", "1.9.0"),
        ("langchain-core", "1.1.1"),
        ("langchain-core", "1.0.7"),
        ("langchain-core", "0.3.80"),
        ("langgraph", "1.3.0"),
        ("langgraph", "1.0.1"),
        ("langgraph", "0.6.11"),
        ("langchain", "1.6.0"),
        ("langchain", "1.0.8"),
    ):
        saved = versions[key]
        monkeypatch.setitem(versions, key, value)
        assert not compatibility.langchain_support()["supported"], (key, value)
        monkeypatch.setitem(versions, key, saved)


def test_a_tool_call_the_framework_rejected_is_a_failed_tool_step(observer):
    # The model names a tool the agent doesn't have: the ToolNode answers it with an
    # error message and runs nothing, so no tool callback fires (failure recording
    # 2026-11-21, case 9a). The node's output says so; it is recorded once.
    steps = [{"calls": [("delete_all_orders", {"order_id": "A-1"})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        result = create_agent(anthropic(server), [lookup_order, refund]).invoke(QUESTION)
    assert result["messages"][-1].content == "Done."
    spans, _ = emitted(observer.rows)
    rejected = [(s, m) for s, m in by_type(spans, "function") if m.get("rejected_by_framework")]
    assert len(rejected) == 1
    span, meta = rejected[0]
    assert span.status.code == 2 and meta["name"] == "delete_all_orders"
    assert meta["source_data"]["error"]["type"] == "tool_call_rejected"
    assert "not a valid tool" in meta["source_data"]["error"]["message"]["text"]
    # A tool that ran is never also reported as rejected.
    assert not [m for _, m in by_type(spans, "function") if m.get("name") == "lookup_order" and m.get("rejected_by_framework")]


def test_reply_without_finish_content_or_tool_call(observer):
    # Recorded against Ollama: a stream cut off partway reached the app as an empty
    # reply with no finish reason, shown as an ordinary success. What it lacked is
    # recorded as facts.
    from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    GenericFakeChatModel(messages=iter([AIMessage(content="")])).invoke("hi")
    spans, _ = emitted(observer.rows)
    reply = by_type(spans, "response")[0][1]
    assert reply["reply_ended_without"] == ["finish_reason", "content", "tool_calls", "usage"]
    assert "status" not in reply


def test_ollama_done_reason_is_the_stop_reason(observer):
    from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    message = AIMessage(content="Done.", response_metadata={"done_reason": "stop", "model_provider": "ollama"})
    GenericFakeChatModel(messages=iter([message])).invoke("hi")
    spans, _ = emitted(observer.rows)
    reply = by_type(spans, "response")[0][1]
    assert reply["status"] == "stop" and "reply_ended_without" not in reply


def test_reasoning_where_the_chat_model_passes_it_on(observer):
    # ChatOllama with reasoning=True passes the model's thinking as reasoning_content;
    # it is recorded apart from the reply.
    from langchain_core.language_models.fake_chat_models import GenericFakeChatModel
    from langchain_core.messages import AIMessage

    message = AIMessage(content="Four.", additional_kwargs={"reasoning_content": "2 plus 2 is 4."}, response_metadata={"done_reason": "stop"})
    GenericFakeChatModel(messages=iter([message])).invoke("hi")
    spans, _ = emitted(observer.rows)
    reply = by_type(spans, "response")[0][1]
    assert reply["source_data"]["reasoning"]["text"] == "2 plus 2 is 4."
    assert "2 plus 2" not in json.dumps(reply["source_data"]["output"])
