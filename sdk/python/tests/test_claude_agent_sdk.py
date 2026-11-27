"""The Claude Agent SDK adapter against the real SDK and the Claude Code program it
includes.

Model requests go to a scripted local endpoint (openai_server.py) with a placeholder
key and a throwaway Claude Code config directory; no provider calls and no built-in
tools. Claude Code's own spans go to a local capture receiver.
"""

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
import test_e2e
from claude_agent_sdk import (
    AgentDefinition,
    ClaudeAgentOptions,
    HookMatcher,
    ResultMessage,
    create_sdk_mcp_server,
    query,
    tool,
)
from openai_server import FixtureServer
from opentelemetry.proto.collector.logs.v1.logs_service_pb2 import (
    ExportLogsServiceRequest,
)
from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
)
from opentelemetry.proto.trace.v1.trace_pb2 import Span
from test_e2e import Receiver as Home

from nomi import Observer
from nomi.integrations import claude_agent_sdk as adapter
from nomi.integrations.claude_agent_sdk import instrument

LOOKUP, REFUND = "mcp__desk__lookup_order", "mcp__desk__issue_refund"


@tool("lookup_order", "Look up an order.", {"order_id": str})
async def lookup_order(args):
    return {"content": [{"type": "text", "text": json.dumps({"order_id": args["order_id"], "total": 64.0})}]}


@tool("issue_refund", "Refund an order.", {"order_id": str, "amount": float})
async def issue_refund(args):
    return {"content": [{"type": "text", "text": f"processor rejected {args['order_id']}"}], "is_error": True}


class Receiver:
    """Captures Claude Code's OTLP trace exports."""

    def __init__(self):
        self.bodies = []
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                body = self.rfile.read(int(self.headers.get("content-length") or 0))
                if self.path == "/v1/traces":
                    outer.bodies.append(body)
                self.send_response(200)
                self.send_header("content-length", "0")
                self.end_headers()

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"

    def spans(self):
        out = []
        for body in self.bodies:
            request = ExportTraceServiceRequest()
            request.ParseFromString(body)
            for rs in request.resource_spans:
                for ss in rs.scope_spans:
                    out.extend((ss.scope.name, s) for s in ss.spans)
        return out

    def close(self):
        self.server.shutdown()
        self.server.server_close()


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
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    obs.rows = []
    lock = threading.Lock()

    def enqueue(kind, payload):
        with lock:
            obs.rows.append((kind, payload))
        return True

    monkeypatch.setattr(obs.client, "_enqueue", enqueue)
    yield obs
    obs.close()


def options(server, tmp_path, receiver=None, mcp_tools=(lookup_order, issue_refund), **kw):
    env = {
        "CLAUDE_CONFIG_DIR": str(tmp_path / "claude"),
        "ANTHROPIC_BASE_URL": server.base,
        "ANTHROPIC_API_KEY": "fixture-not-a-key",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    }
    if receiver is not None:
        env.update(
            CLAUDE_CODE_ENABLE_TELEMETRY="1",
            CLAUDE_CODE_ENHANCED_TELEMETRY_BETA="1",
            OTEL_TRACES_EXPORTER="otlp",
            OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf",
            OTEL_EXPORTER_OTLP_ENDPOINT=receiver.url,
            OTEL_TRACES_EXPORT_INTERVAL="200",
        )
    (tmp_path / "work").mkdir(exist_ok=True)
    kw.setdefault("tools", [])
    kw.setdefault("allowed_tools", [LOOKUP, REFUND])
    return ClaudeAgentOptions(
        model="claude-sonnet-5-5",
        system_prompt="Help.",
        mcp_servers={"desk": create_sdk_mcp_server("desk", tools=list(mcp_tools))},
        permission_mode="dontAsk",
        setting_sources=[],
        cwd=str(tmp_path / "work"),
        env=env,
        max_turns=6,
        **kw,
    )


async def run(prompt, opts):
    messages = [m async for m in query(prompt=prompt, options=opts)]
    return messages, [m for m in messages if isinstance(m, ResultMessage)]


def emitted(rows):
    spans = []
    for kind, payload in rows:
        if kind == "traces":
            s = Span.FromString(payload)
            spans.append((s, json.loads(s.attributes[0].value.string_value)))
    return spans


def tools_of(rows):
    return {m["name"]: (s, m) for s, m in emitted(rows) if m.get("framework") == "claude-agent-sdk/1"}


STEPS = [{"calls": [(LOOKUP, {"order_id": "A-1"}), (REFUND, {"order_id": "A-1", "amount": 64.0})]}, {"text": "Done."}]


async def test_tool_names_without_the_hooks_mcp_server(observer):
    # claude-agent-sdk 0.2.150 and earlier send no `mcp_server` in the hook input; the
    # tool is then named from the servers in the options (the longest matching name).
    opts = instrument(observer, ClaudeAgentOptions(mcp_servers={
        "desk": create_sdk_mcp_server("desk", tools=[lookup_order]),
        "desk__admin": {"type": "stdio", "command": "unused"},
    }))
    pre, post = opts.hooks["PreToolUse"][-1].hooks[0], opts.hooks["PostToolUse"][-1].hooks[0]
    for n, name in enumerate(["mcp__desk__lookup_order", "mcp__desk__admin__refund", "Read"]):
        data = {"hook_event_name": "PreToolUse", "tool_name": name, "tool_input": {}, "session_id": "s", "prompt_id": "p"}
        assert await pre(data, f"toolu_{n}", None) == {}
        assert await post({**data, "hook_event_name": "PostToolUse", "tool_response": "ok"}, f"toolu_{n}", None) == {}
    tools = tools_of(observer.rows)
    assert tools["lookup_order"][1]["mcp_server"] == "desk"
    assert tools["refund"][1]["mcp_server"] == "desk__admin"
    assert tools["refund"][1]["tool_qualified_name"] == "mcp__desk__admin__refund"
    assert "mcp_server" not in tools["Read"][1]


async def test_tool_calls_are_observed_beside_the_apps_hooks(observer, tmp_path):
    seen = []

    async def app_hook(data, tool_use_id, context):
        seen.append((data["hook_event_name"], tool_use_id))
        return {}

    with FixtureServer(STEPS) as server:
        opts = options(server, tmp_path, hooks={"PreToolUse": [HookMatcher(matcher=None, hooks=[app_hook])]})
        opts = instrument(observer, opts)
        # The app's hook stays first; nomi's come after it.
        assert opts.hooks["PreToolUse"][0].hooks == [app_hook]
        with observer.observe("turn", workflow="support", group="conv-1"):
            _, results = await run("refund A-1", opts)
    assert results[-1].result == "Done."
    tools = tools_of(observer.rows)
    lookup_span, lookup = tools["lookup_order"]
    refund_span, refund = tools["issue_refund"]
    assert lookup["tool_call_id"] == "toolu_0_0" and lookup["tool_call_id_basis"] == "hook"
    assert lookup["tool_qualified_name"] == LOOKUP and lookup["mcp_server"] == "desk"
    assert json.loads(lookup["source_data"]["input"]["text"]) == {"order_id": "A-1"}
    assert json.loads(lookup["source_data"]["output"]["text"]) == {"order_id": "A-1", "total": 64.0}
    assert lookup["code_location"] == {"function": "lookup_order", "line": 42, "file": "sdk/python/tests/test_claude_agent_sdk.py"}
    assert lookup_span.status.code == 1
    # A tool that reports an error: failed, with the message.
    assert refund_span.status.code == 2
    assert "processor rejected A-1" in refund["source_data"]["error"]["message"]["text"]
    turn = next(s for s, m in emitted(observer.rows) if m.get("name") == "turn")
    assert lookup_span.trace_id == turn.trace_id and lookup_span.parent_span_id == turn.span_id
    assert [e for e, _ in seen] == ["PreToolUse", "PreToolUse"]
    assert observer.diagnostics()["callback_errors"] == 0


async def test_model_calls_are_left_to_claude_codes_spans(observer, tmp_path):
    receiver = Receiver()
    try:
        with FixtureServer(STEPS) as server:
            opts = instrument(observer, options(server, tmp_path, receiver))
            with observer.observe("turn", workflow="support", group="conv-1"):
                await run("refund A-1", opts)
    finally:
        receiver.close()
    mine = emitted(observer.rows)
    # The adapter records no model calls; Claude Code's spans report them.
    assert not [m for _, m in mine if m.get("type") == "response"]
    turn = next(s for s, m in mine if m.get("name") == "turn")
    program = [(scope, s) for scope, s in receiver.spans() if scope == "com.anthropic.claude_code.tracing"]
    names = [s.name for _, s in program]
    assert names.count("claude_code.llm_request") == 2 and names.count("claude_code.tool") == 2
    # Claude Code's spans join the scope's trace (trace context passed into the program).
    assert {s.trace_id for _, s in program} == {turn.trace_id}
    interaction = next(s for _, s in program if s.name == "claude_code.interaction")
    assert interaction.parent_span_id == turn.span_id
    # The same tool-use IDs on both sides, so the collector shows each call once.
    ids = {a.value.string_value for _, s in program if s.name == "claude_code.tool" for a in s.attributes if a.key == "gen_ai.tool.call.id"}
    assert ids == {m["tool_call_id"] for _, m in tools_of(observer.rows).values()}


async def test_manual_calls_inside_a_tool_nest_under_it(observer, tmp_path):
    @tool("charge", "Charge an order.", {"order_id": str})
    async def charge(args):
        for attempt in ("1", "2"):
            with observer.tool("http.post", {"order_id": args["order_id"]}, action_id="charge:A-1", attempt=attempt):
                pass
        return {"content": [{"type": "text", "text": "ok"}]}

    steps = [{"calls": [("mcp__desk__charge", {"order_id": "A-1"})]}, {"text": "Done."}]
    with FixtureServer(steps) as server:
        opts = instrument(observer, options(server, tmp_path, mcp_tools=[charge], allowed_tools=["mcp__desk__charge"]))
        with observer.observe("turn"):
            await run("charge A-1", opts)
            with observer.observe("after"):
                pass
    spans = emitted(observer.rows)
    owner, _ = tools_of(observer.rows)["charge"]
    attempts = [s for s, m in spans if m.get("name") == "http.post"]
    assert len(attempts) == 2 and all(s.parent_span_id == owner.span_id for s in attempts)
    turn = next(s for s, m in spans if m.get("name") == "turn")
    after = next(s for s, m in spans if m.get("name") == "after")
    assert after.parent_span_id == turn.span_id


async def test_subagent_tool_calls_carry_its_identity(observer, tmp_path):
    steps = [
        {"calls": [("Agent", {"description": "Check", "prompt": "Check A-1.", "subagent_type": "checker"})]},
        {"calls": [(LOOKUP, {"order_id": "A-1"})]},
        {"text": "A-1 is fine."},
        {"text": "The checker says A-1 is fine."},
    ]
    # In the foreground, so the scripted requests arrive in order.
    agents = {"checker": AgentDefinition(description="Checks orders.", prompt="Check orders.", tools=[LOOKUP], background=False)}
    with FixtureServer(steps) as server:
        opts = options(server, tmp_path, mcp_tools=[lookup_order], tools=["Agent"], allowed_tools=[LOOKUP, "Agent"], agents=agents)
        opts = instrument(observer, opts)
        with observer.observe("turn"):
            await run("check A-1", opts)
    tools = tools_of(observer.rows)
    assert tools["Agent"][1]["code_location_unavailable"] == adapter.TOOL_CODE_UNAVAILABLE
    lookup = tools["lookup_order"][1]
    assert lookup["subagent_type"] == "checker" and lookup["subagent_id"]


async def test_failures_inside_the_adapter_never_reach_the_agent(observer, tmp_path, monkeypatch):
    def broken(*args, **kwargs):
        raise RuntimeError("inspector bug")

    monkeypatch.setattr(adapter, "captured_text", broken)
    monkeypatch.setattr(adapter, "function_location", broken)
    with FixtureServer(STEPS) as server:
        opts = instrument(observer, options(server, tmp_path))
        _, results = await run("refund A-1", opts)
    assert results[-1].result == "Done."
    assert observer.diagnostics()["callback_errors"] > 0


async def test_a_disabled_observer_changes_nothing(tmp_path):
    with FixtureServer(STEPS) as server:
        opts = options(server, tmp_path)
        assert instrument(Observer(), opts) is opts


def test_unsupported_releases_are_refused_in_strict_mode(observer, monkeypatch, tmp_path):
    monkeypatch.setattr(adapter, "_support", {"supported": False})
    with FixtureServer(STEPS) as server, pytest.raises(RuntimeError, match="untested"):
        instrument(observer, options(server, tmp_path), strict=True)


async def test_the_apps_output_cap_reaches_claude_codes_spans(observer, tmp_path, monkeypatch):
    # The app's own resource attributes come from the inherited environment; both stay.
    monkeypatch.setenv("OTEL_RESOURCE_ATTRIBUTES", "service.namespace=shop")
    receiver = Receiver()
    try:
        with FixtureServer(STEPS) as server:
            opts = options(server, tmp_path, receiver)
            opts.env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = "1024"
            opts = instrument(observer, opts)
            with observer.observe("turn"):
                await run("refund A-1", opts)
            # Claude Code applies the setting to every request.
            assert {r["body"]["max_tokens"] for r in server.script.requests} == {1024}
        resources = []
        for body in receiver.bodies:
            request = ExportTraceServiceRequest()
            request.ParseFromString(body)
            resources += [{a.key: a.value.string_value for a in rs.resource.attributes} for rs in request.resource_spans]
    finally:
        receiver.close()
    assert resources and all(r.get(adapter.CAP_ATTRIBUTE) == "1024" and r.get("service.namespace") == "shop" for r in resources)


def test_without_a_valid_cap_setting_the_environment_is_unchanged(monkeypatch):
    monkeypatch.delenv("CLAUDE_CODE_MAX_OUTPUT_TOKENS", raising=False)
    for env in ({}, {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "0"}, {"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "abc"}):
        assert adapter._with_cap(dict(env)) == env
    # A cap already passed is replaced, not repeated.
    env = adapter._with_cap({"CLAUDE_CODE_MAX_OUTPUT_TOKENS": "512", "OTEL_RESOURCE_ATTRIBUTES": f"a=1,{adapter.CAP_ATTRIBUTE}=9"})
    assert env["OTEL_RESOURCE_ATTRIBUTES"] == f"a=1,{adapter.CAP_ATTRIBUTE}=512"


# Prompts and replies: Claude Code exports them when told to (off by default); the
# adapter tells it to when content is recorded and the program exports to this nomi.
# These runs go through the real nomi receiver.


def home_options(server, tmp_path, home, **kw):
    opts = options(server, tmp_path, **kw)
    opts.env.update(
        CLAUDE_CODE_ENABLE_TELEMETRY="1",
        CLAUDE_CODE_ENHANCED_TELEMETRY_BETA="1",
        OTEL_TRACES_EXPORTER="otlp",
        OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf",
        OTEL_EXPORTER_OTLP_ENDPOINT=home.endpoint,
        OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer " + "x" * 32,
    )
    return opts


@pytest.fixture(scope="module")
def receiver_program():
    """The nomi receiver, built from this checkout or found; skips only these tests."""
    if test_e2e._BUILD:
        test_e2e.subprocess.run(test_e2e._BUILD, cwd=test_e2e._CHECKOUT, check=True)
    if test_e2e.BINARY is None or not test_e2e.BINARY.is_file():
        pytest.skip("needs the nomi-receiver program: set NOMI_RECEIVER to its path")


@pytest.fixture
def home(tmp_path, receiver_program):
    (tmp_path / "home").mkdir()
    h = Home(tmp_path / "home")
    yield h
    h.stop()


@pytest.fixture
def home_observer(home, monkeypatch, tmp_path):
    for key, value in {
        "APP_INSPECTOR_ENABLED": "1",
        "APP_INSPECTOR_ENDPOINT": home.endpoint,
        "APP_INSPECTOR_TOKEN_FILE": str(home.token),
    }.items():
        monkeypatch.setenv(key, value)
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    yield obs
    obs.close()


def stored(home):
    """What the receiver stored: (prompts on interaction spans, request IDs of model
    calls, reply events as {attribute: value}), from its journal."""
    view = home.inspect()
    prompts, calls, replies = [], [], []
    for r in view["receipts"]:
        body = base64.b64decode(r["payload_base64"])
        if r["signal"] == "traces":
            request = ExportTraceServiceRequest()
            request.ParseFromString(body)
            for rs in request.resource_spans:
                for ss in rs.scope_spans:
                    for s in ss.spans:
                        a = {x.key: x.value.string_value for x in s.attributes}
                        if s.name == "claude_code.interaction":
                            prompts.append(a.get("user_prompt"))
                        if s.name == "claude_code.llm_request":
                            calls.append(a.get("request_id"))
        elif r["signal"] == "logs":
            request = ExportLogsServiceRequest()
            request.ParseFromString(body)
            for rl in request.resource_logs:
                for sl in rl.scope_logs:
                    events = [{x.key: getattr(x.value, x.value.WhichOneof("value")) for x in rec.attributes} for rec in sl.log_records]
                    replies += [e for e in events if e.get("event.name") == "assistant_response"]
    return prompts, calls, replies


async def test_prompts_and_replies_are_recorded_for_this_nomi(home_observer, home, tmp_path):
    with FixtureServer(STEPS) as server:
        opts = instrument(home_observer, home_options(server, tmp_path, home))
        assert {k: opts.env.get(k) for k in (adapter.PROMPTS, adapter.REPLIES, adapter.LOGS_EXPORTER)} == {
            adapter.PROMPTS: "1", adapter.REPLIES: "1", adapter.LOGS_EXPORTER: "otlp"}
        with home_observer.observe("turn"):
            _, results = await run("refund A-1", opts)
    assert results[-1].result == "Done."
    home_observer.client.flush(timeout=5)
    prompts, calls, replies = stored(home)
    assert prompts == ["refund A-1"]
    assert len(calls) == 2 and all(calls)
    # One reply event, for the call that answered in text; only its own attributes kept.
    assert [(r["response"], r["response_length"]) for r in replies] == [("Done.", 5)]
    # It names the call that answered (the last one) by its request ID.
    assert replies[0]["request_id"] == calls[-1]
    assert "user.id" not in replies[0] and "prompt" not in replies[0]


async def test_with_content_off_only_logs_are_switched_on_and_no_text_is_stored(home, tmp_path, monkeypatch):
    monkeypatch.setenv("APP_INSPECTOR_ENABLED", "1")
    monkeypatch.setenv("APP_INSPECTOR_ENDPOINT", home.endpoint)
    monkeypatch.setenv("APP_INSPECTOR_TOKEN_FILE", str(home.token))
    monkeypatch.setenv("APP_INSPECTOR_PROFILE", "metadata")
    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    try:
        with FixtureServer(STEPS) as server:
            opts = instrument(obs, home_options(server, tmp_path, home))
            # Logs carry the model calls; the text settings stay off.
            assert opts.env.get(adapter.LOGS_EXPORTER) == "otlp"
            assert not {adapter.PROMPTS, adapter.REPLIES} & set(opts.env)
            await run("refund A-1", opts)
    finally:
        obs.close()
    prompts, calls, replies = stored(home)
    assert prompts == ["<REDACTED>"] and len(calls) == 2
    assert [r["response"] for r in replies] == ["<REDACTED>"]


async def test_a_home_set_to_omit_stores_no_prompt_or_reply(home_observer, home, tmp_path):
    # The app switched everything on itself; the home's policy still drops the text.
    home.stop()
    home.process = test_e2e.subprocess.Popen(
        [str(test_e2e.BINARY), "-output", str(home.directory), "-token-file", str(home.token),
         "-listen", home.address, "-content", "omit"],
        stdout=test_e2e.subprocess.PIPE, stderr=test_e2e.subprocess.PIPE, text=True)
    test_e2e.line(home.process)
    with FixtureServer(STEPS) as server:
        opts = home_options(server, tmp_path, home)
        opts.env.update({adapter.PROMPTS: "1", adapter.REPLIES: "1", adapter.LOGS_EXPORTER: "otlp"})
        await run("refund A-1", instrument(home_observer, opts))
    prompts, calls, replies = stored(home)
    assert prompts == [None] and len(calls) == 2
    assert len(replies) == 1 and "response" not in replies[0] and replies[0]["agent_inspector.content"] == "omitted_by_home_policy"


def test_the_apps_own_settings_and_other_endpoints_are_left_alone(home_observer, home, monkeypatch):
    client = home_observer.client
    base = {"CLAUDE_CODE_ENABLE_TELEMETRY": "1", "OTEL_EXPORTER_OTLP_ENDPOINT": home.endpoint}
    for key in (adapter.PROMPTS, adapter.REPLIES, adapter.LOGS_EXPORTER, "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
                adapter.SHUTDOWN_TIMEOUT):
        monkeypatch.delenv(key, raising=False)
    # A value the app set is kept.
    env = adapter._with_content({**base, adapter.REPLIES: "0"}, client)
    assert env[adapter.REPLIES] == "0" and env[adapter.PROMPTS] == "1" and env[adapter.LOGS_EXPORTER] == "otlp"
    # Claude Code's wait for its exporters at the end of a query() is bounded, unless the app set it.
    assert env[adapter.SHUTDOWN_TIMEOUT] == "500"
    assert adapter._with_content({**base, adapter.SHUTDOWN_TIMEOUT: "4000"}, client)[adapter.SHUTDOWN_TIMEOUT] == "4000"
    monkeypatch.setenv(adapter.SHUTDOWN_TIMEOUT, "3000")
    assert adapter.SHUTDOWN_TIMEOUT not in adapter._with_content(dict(base), client)
    monkeypatch.delenv(adapter.SHUTDOWN_TIMEOUT)
    # Telemetry exported somewhere else: nothing.
    assert adapter._with_content({**base, "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:1"}, client) == {
        **base, "OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:1"}
    # The app's logs go to its own collector: nothing, or its collector gets the text.
    other = {**base, adapter.LOGS_EXPORTER: "otlp", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT": "http://127.0.0.1:1/v1/logs"}
    assert adapter._with_content(dict(other), client) == other
    # Logs switched off by the app: the prompt still comes on the span; no replies.
    env = adapter._with_content({**base, adapter.LOGS_EXPORTER: "none"}, client)
    assert env[adapter.PROMPTS] == "1" and adapter.REPLIES not in env
    # Telemetry off: nothing.
    assert adapter._with_content({"OTEL_EXPORTER_OTLP_ENDPOINT": home.endpoint}, client) == {
        "OTEL_EXPORTER_OTLP_ENDPOINT": home.endpoint}


# Nothing set at launch: `instrument` switches Claude Code's own export on for this
# nomi, with the endpoint and write token the observer's client already holds.

EXPORT = ("CLAUDE_CODE_ENABLE_TELEMETRY", "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA", "OTEL_TRACES_EXPORTER",
          "OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS")


@pytest.fixture
def launch_env(monkeypatch):
    """A launch environment with none of Claude Code's export settings."""
    for key in (*EXPORT, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL",
                "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT", adapter.LOGS_EXPORTER, adapter.PROMPTS, adapter.REPLIES,
                adapter.SHUTDOWN_TIMEOUT):
        monkeypatch.delenv(key, raising=False)


async def test_with_nothing_set_at_launch_model_calls_prompt_and_replies_are_recorded(launch_env, home_observer, home, tmp_path):
    with FixtureServer(STEPS) as server:
        opts = instrument(home_observer, options(server, tmp_path))
        assert {k: opts.env.get(k) for k in EXPORT} == {
            "CLAUDE_CODE_ENABLE_TELEMETRY": "1", "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
            "OTEL_TRACES_EXPORTER": "otlp", "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
            "OTEL_EXPORTER_OTLP_ENDPOINT": home.endpoint,
            # A literal space: Claude Code does not decode %20.
            "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer " + "x" * 32}
        assert opts.env[adapter.LOGS_EXPORTER] == "otlp" and opts.env[adapter.SHUTDOWN_TIMEOUT] == "500"
        # An app that prints its options does not print the token.
        assert "x" * 32 not in repr(opts) and "x" * 32 not in str(opts.env)
        with home_observer.observe("turn"):
            _, results = await run("refund A-1", opts)
    assert results[-1].result == "Done."
    home_observer.client.flush(timeout=5)
    prompts, calls, replies = stored(home)
    assert prompts == ["refund A-1"]
    assert len(calls) == 2 and all(calls)
    assert [r["response"] for r in replies] == ["Done."]


def test_export_settings_the_app_set_are_kept(launch_env, home_observer, home, monkeypatch):
    client = home_observer.client
    ours = adapter._with_export({}, client)
    assert set(EXPORT) == set(ours)
    # The app's own value for a setting stays; the rest is filled in.
    env = adapter._with_export({"CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "0"}, client)
    assert env["CLAUDE_CODE_ENHANCED_TELEMETRY_BETA"] == "0" and env["OTEL_EXPORTER_OTLP_ENDPOINT"] == home.endpoint
    # Its own endpoint for this nomi (loopback by name) and its own header stay.
    port = home.endpoint.rsplit(":", 1)[1]
    app = {"OTEL_EXPORTER_OTLP_ENDPOINT": f"http://localhost:{port}", "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer app"}
    env = adapter._with_export(dict(app), client)
    assert {k: env[k] for k in app} == app and env["CLAUDE_CODE_ENABLE_TELEMETRY"] == "1"
    # Set in the process environment counts as set by the app.
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")
    assert "OTEL_EXPORTER_OTLP_PROTOCOL" not in adapter._with_export({}, client)
    monkeypatch.delenv("OTEL_EXPORTER_OTLP_PROTOCOL")
    # Nothing is switched on, and the token goes nowhere, when the app's settings would
    # not export to this nomi.
    for app in (
        {"CLAUDE_CODE_ENABLE_TELEMETRY": "0"},
        {"OTEL_EXPORTER_OTLP_ENDPOINT": "http://127.0.0.1:1"},
        {"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": "https://collector.example/v1/traces"},
        {"OTEL_EXPORTER_OTLP_PROTOCOL": "grpc"},
        {"OTEL_TRACES_EXPORTER": "none"},
        {"OTEL_EXPORTER_OTLP_HEADERS": "x-api-key=app"},
    ):
        assert adapter._with_export(dict(app), client) == app, app
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    assert adapter._with_export({}, client) == {}


def _answers(code):
    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def do_POST(self):
            self.rfile.read(int(self.headers.get("content-length") or 0))
            self.send_response(code)
            self.send_header("content-length", "0")
            self.end_headers()

    server = ThreadingHTTPServer(("127.0.0.1", 0), H)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


# Headers whose values differ between any two runs of Claude Code.
PER_RUN = {"host", "x-claude-code-session-id", "x-client-request-id", "content-length"}


@pytest.mark.parametrize("state", ["up", "down", "hang", "500", "token_refused"])
async def test_the_export_settings_never_affect_the_agent(state, launch_env, home, tmp_path, monkeypatch, capfd):
    """With nothing set at launch and nomi in each state, the agent's answer, its
    messages' shape and its requests to the model provider are those of a run with
    nomi off."""
    from test_close_outage import Silent, closed_port

    monkeypatch.delenv("ANTHROPIC_API_KEY", raising=False)

    async def once(obs, name):
        (tmp_path / name).mkdir()
        with FixtureServer(STEPS) as server:
            opts = instrument(obs, options(server, tmp_path / name))
            with obs.observe("turn"):
                messages, results = await run("refund A-1", opts)
            return ([type(m).__name__ for m in messages], results[-1].result, results[-1].is_error,
                    [r["headers"] for r in server.script.requests])

    off = await once(Observer.from_env("test", prefix="APP_INSPECTOR"), "off")
    capfd.readouterr()
    silent = failing = None
    token = home.token
    if state == "up":
        endpoint = home.endpoint
    elif state == "down":
        endpoint = f"http://127.0.0.1:{closed_port()}"
    elif state == "hang":
        silent = Silent()
        endpoint = f"http://127.0.0.1:{silent.port}"
    elif state == "500":
        failing = _answers(500)
        endpoint = f"http://127.0.0.1:{failing.server_address[1]}"
    else:
        endpoint = home.endpoint
        token = tmp_path / "other-token"
        token.write_text("y" * 32)
    monkeypatch.setenv("APP_INSPECTOR_ENABLED", "1")
    monkeypatch.setenv("APP_INSPECTOR_ENDPOINT", endpoint)
    monkeypatch.setenv("APP_INSPECTOR_TOKEN_FILE", str(token))
    obs = Observer.from_env("test", prefix="APP_INSPECTOR")
    try:
        assert obs.client is not None
        on = await once(obs, "on")
    finally:
        obs.close()
        if silent:
            silent.close()
        if failing:
            failing.shutdown()
    assert on[:3] == off[:3]
    assert off[3] and len(on[3]) == len(off[3])
    for a, b in zip(off[3], on[3]):
        assert set(a) - PER_RUN == set(b) - PER_RUN
        assert {k: v for k, v in a.items() if k not in PER_RUN} == {k: v for k, v in b.items() if k not in PER_RUN}
    # Nothing on the app's stderr from Claude Code's exporters; the token is never shown.
    err = capfd.readouterr().err
    assert "x" * 32 not in err and "y" * 32 not in err
    assert not [line for line in err.splitlines() if line.strip() and not line.startswith("nomi: ")], err


def test_version_range(monkeypatch):
    from nomi import compatibility

    versions = {"claude-agent-sdk": "0.2.184", "mcp": "2.3.0"}
    monkeypatch.setattr(compatibility, "version", lambda key: versions[key])
    for key, value in (("claude-agent-sdk", "0.2.140"), ("claude-agent-sdk", "0.2.187"), ("mcp", "2.0.0"), ("mcp", "2.3.9")):
        monkeypatch.setitem(versions, key, value)
        assert compatibility.claude_agent_sdk_support()["supported"], (key, value)
    for key, value in (
        ("claude-agent-sdk", "0.2.139"),
        ("claude-agent-sdk", "0.2.188"),
        ("claude-agent-sdk", "0.3.0"),
        ("mcp", "1.30.0"),
        ("mcp", "2.4.0"),
    ):
        saved = versions[key]
        monkeypatch.setitem(versions, key, value)
        assert not compatibility.claude_agent_sdk_support()["supported"], (key, value)
        monkeypatch.setitem(versions, key, saved)
