"""Claude Agent SDK adapter: tool calls from the developer's process.

The SDK starts the Claude Code program as a separate process. Model calls happen
there and are recorded from that program's own OpenTelemetry export, which the
collector reads (mapping `claude-code/1`). `instrument` switches that export on for
this nomi (see `_with_export`); an app that set the export up itself keeps its values.
Each model call and the turn's prompt come from Claude Code's log events
(`api_request`, `user_prompt`, `assistant_response`), with its spans joined to them by
request ID when they arrive: Claude Code's tracing is beta, and on a warm config folder
it can start after the turn began, so the turn's first spans are never created.
This adapter records what only the developer's process sees:

    options = instrument(observer, ClaudeAgentOptions(...))

`instrument` returns a copy of the options with nomi's hooks added after the
app's own (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`; none of the app's hooks
are replaced or reordered) and the in-process SDK MCP servers' tool calls wrapped.
When the app sets `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, the setting is also passed to Claude
Code's spans as a resource attribute, so model calls carry the cap the app asked for.
With the program exporting to this nomi, OTLP logs to this nomi are switched on
(`OTEL_LOGS_EXPORTER=otlp`), and with content capture on also Claude Code's prompt and
reply settings (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`), unless the
app set them itself; the turn prompt and each model call's reply text are then
recorded. Nothing is switched on when the program's logs go to another endpoint.

Recorded as observed facts, per tool call: name, arguments, result, error text, the
tool-use ID (basis `hook`), the subagent's ID and type when a subagent made the call,
and the tool function's file and line for in-process SDK MCP tools. A manual observer
call made inside such a tool (`observer.tool(...)` around an HTTP attempt) nests
under it. Model calls are left to Claude Code's export, so each model call and its
tokens are counted once; the collector shows a tool call both report as one step.
Decisions, issues, results, effects and logical actions stay the application's to
declare.

Every hook and wrapper is guarded: it only records, returns nothing that changes the
agent's behaviour, and never raises into the agent.
"""

import dataclasses
import os
import threading
import weakref
from typing import Any
from urllib.parse import urlsplit

from nomi.client import _context, now, wire_id
from nomi.code import function_location
from nomi.compatibility import claude_agent_sdk_support, untested
from nomi.content import captured_text

FRAMEWORK = "claude-agent-sdk/1"
# Tool calls still open (for example a run the app abandoned). Oldest are dropped.
MAX_OPEN_CALLS = 4096
TOOL_CODE_UNAVAILABLE = "tool is not an in-process SDK MCP tool"
TOOL_USE_META = "claudecode/toolUseId"
_WRAPPED = "_agent_inspector_wrapped"
# Claude Code's output cap setting, passed to its spans as a resource attribute so the
# collector can put it on each model call (no span or hook carries the cap).
CAP_SETTING = "CLAUDE_CODE_MAX_OUTPUT_TOKENS"
CAP_ATTRIBUTE = "agent_inspector.claude_code.max_output_tokens"

_checked = threading.Lock()
_support: dict[str, Any] = {}


def _ident(value, size=160):
    return value[:size] if isinstance(value, str) and value else None


def _text_limit(c):
    budget = max(256, c.max_event_bytes // 2 - 512)
    return max(64, min(4096, budget // 8) - 400)


def _content(c, data, key, value):
    """Arguments, results and error messages: dev profile only, bounded and redacted."""
    if c.capture_content and value is not None:
        data[key] = captured_text(value, _text_limit(c))


def _result(response):
    """An MCP tool response as text when it is all text blocks, else as given."""
    if isinstance(response, list) and response and all(
        isinstance(b, dict) and b.get("type") == "text" and isinstance(b.get("text"), str) for b in response
    ):
        return "\n".join(b["text"] for b in response)
    return response


def _server_of(name, servers):
    """The configured MCP server whose `mcp__<server>__` prefix `name` has (the longest,
    if several match), or None. Hooks up to claude-agent-sdk 0.2.150 carry no
    `mcp_server`; Claude Code names an MCP tool `mcp__<server>__<tool>` either way."""
    matches = [s for s in servers if name.startswith(f"mcp__{s}__") and len(name) > len(s) + 7]
    return max(matches, key=len) if matches else None


def _short_name(name, server):
    prefix = f"mcp__{server}__" if server else None
    if prefix and name.startswith(prefix) and len(name) > len(prefix):
        return name[len(prefix):]
    return name


def _sdk_tools(handler, depth=0):
    """The SdkMcpTool objects behind an SDK MCP server's call handler, by name.

    `create_sdk_mcp_server` keeps them in a closure; found by shape, not by name.
    """
    found: dict[str, Any] = {}
    for cell in getattr(handler, "__closure__", None) or ():
        try:
            value = cell.cell_contents
        except ValueError:
            continue
        if isinstance(value, dict) and value and all(
            callable(getattr(v, "handler", None)) and isinstance(getattr(v, "name", None), str) for v in value.values()
        ):
            found.update({k: v for k, v in value.items() if isinstance(k, str)})
        elif callable(value) and depth < 3:
            found.update(_sdk_tools(value, depth + 1))
    return found


def _tool_use_id(ctx, params):
    for source in (params, ctx):
        meta = getattr(source, "meta", None)
        if meta is None:
            continue
        value = None
        if isinstance(meta, dict):
            value = meta.get(TOOL_USE_META)
        else:
            extra = getattr(meta, "model_extra", None) or {}
            value = extra.get(TOOL_USE_META)
        if isinstance(value, str) and value:
            return value
    return None


class ClaudeAgentRecorder:
    """Records Claude Agent SDK tool calls for one nomi client."""

    def __init__(self, client, code_root=None):
        self.client = weakref.ref(client)
        self.code_root = code_root
        self.enabled = True
        self._lock = threading.Lock()
        self._calls: dict[str, dict[str, Any]] = {}
        # Names of the MCP servers in the options instrumented (see _server_of).
        self.servers: set[str] = set()

    def _live(self):
        c = self.client()
        if not self.enabled or c is None or c._closed or os.getpid() != c.pid:
            return None
        return c

    def _guard(self, work):
        c = self._live()
        if c is None:
            return
        try:
            work(c)
        except Exception:
            try:
                c.count("callback_errors")
            except Exception:
                pass

    # -- hooks -------------------------------------------------------------------

    async def pre_tool_use(self, data, tool_use_id, context):
        def work(c):
            call_id = _ident(tool_use_id or data.get("tool_use_id"), 128)
            if call_id is None:
                return
            qualified = str(data.get("tool_name") or "tool")
            server = (data.get("mcp_server") or {}).get("name") if isinstance(data.get("mcp_server"), dict) else None
            if not server:
                server = _server_of(qualified, tuple(self.servers))
            record: dict[str, Any] = {
                "type": "function",
                "name": _short_name(qualified, server)[:128],
                "tool_qualified_name": qualified[:160],
                "tool_call_id": call_id,
                "tool_call_id_basis": "hook",
            }
            if server:
                record["mcp_server"] = str(server)[:128]
            for key, field in (("agent_id", "subagent_id"), ("agent_type", "subagent_type")):
                if _ident(data.get(key), 128):
                    record[field] = data[key][:128]
            _content(c, record, "input", data.get("tool_input"))
            current = _context.get()
            if current and current[0] is c:
                trace, parent = current[1], current[2]
            else:
                # No nomi scope open: one run per prompt of the session.
                key = f"{data.get('session_id')}:{data.get('prompt_id')}"
                trace, parent = wire_id(key, 16), ""
            call = {"trace": trace, "span": wire_id("claude-tool:" + call_id, 8), "parent": parent, "start": now(), "data": record}
            with self._lock:
                self._calls[call_id] = call
                if len(self._calls) > MAX_OPEN_CALLS:
                    self._calls.pop(next(iter(self._calls)))
                    c.count("dropped")
            c.lifecycle("start", trace, call["span"], parent, c.metadata(record, FRAMEWORK), call["start"])

        self._guard(work)
        return {}

    def _end(self, c, call_id, update, failed=False, cancelled=False):
        with self._lock:
            call = self._calls.pop(call_id, None)
        if call is None:
            return
        data = call["data"]
        data.update(update)
        if "code_location" not in data:
            data["code_location_unavailable"] = TOOL_CODE_UNAVAILABLE
        meta = c.metadata(data, FRAMEWORK)
        if cancelled:
            c.lifecycle("cancelled", call["trace"], call["span"], call["parent"], meta)
        c.completed(call["trace"], call["span"], call["parent"], call["start"], now(), meta, error=failed, success=not failed and not cancelled)

    async def post_tool_use(self, data, tool_use_id, context):
        def work(c):
            update: dict[str, Any] = {}
            _content(c, update, "output", _result(data.get("tool_response")))
            self._end(c, tool_use_id or data.get("tool_use_id"), update)

        self._guard(work)
        return {}

    async def post_tool_use_failure(self, data, tool_use_id, context):
        def work(c):
            update: dict[str, Any] = {}
            if c.capture_content and isinstance(data.get("error"), str):
                update["error"] = {"type": "tool_error", "message": captured_text(data["error"], _text_limit(c))}
            self._end(c, tool_use_id or data.get("tool_use_id"), update, failed=True, cancelled=data.get("is_interrupt") is True)

        self._guard(work)
        return {}

    # -- in-process tools -----------------------------------------------------------

    def wrap_server(self, server):
        """Wrap an SDK MCP server's `tools/call` handler (mcp 2.x); idempotent."""
        get = getattr(server, "get_request_handler", None)
        add = getattr(server, "add_request_handler", None)
        if get is None or add is None:
            return False
        entry = get("tools/call")
        if entry is None or getattr(entry.handler, _WRAPPED, False):
            return entry is not None
        original = entry.handler
        tools = _sdk_tools(original)
        recorder = self

        async def call_tool(ctx, params):
            token = None
            c = recorder._live()
            if c is not None:
                try:
                    call_id = _tool_use_id(ctx, params)
                    with recorder._lock:
                        call = recorder._calls.get(call_id) if call_id else None
                    if call is not None:
                        tool = tools.get(getattr(params, "name", None))
                        location = function_location(getattr(tool, "handler", None), recorder.code_root) if tool else None
                        if location:
                            call["data"]["code_location"] = location
                        token = _context.set((c, call["trace"], call["span"]))
                except Exception:
                    c.count("callback_errors")
            try:
                return await original(ctx, params)
            finally:
                if token is not None:
                    try:
                        _context.reset(token)
                    except ValueError:
                        pass

        setattr(call_tool, _WRAPPED, True)
        add("tools/call", entry.params_type, call_tool)
        return True


def _with_cap(env):
    """`options.env` plus the output cap setting as a resource attribute for Claude
    Code's spans, beside the app's own resource attributes; unchanged without a valid
    setting. Python's `env` is merged over the inherited environment, so both count."""
    cap = env.get(CAP_SETTING, os.environ.get(CAP_SETTING))
    if not isinstance(cap, str) or not cap.isdigit() or int(cap) <= 0:
        return env
    current = env.get("OTEL_RESOURCE_ATTRIBUTES", os.environ.get("OTEL_RESOURCE_ATTRIBUTES", ""))
    kept = [p for p in current.split(",") if p.strip() and not p.strip().startswith(CAP_ATTRIBUTE + "=")]
    return {**env, "OTEL_RESOURCE_ATTRIBUTES": ",".join([*kept, f"{CAP_ATTRIBUTE}={int(cap)}"])}


# Claude Code's settings for its log events: OTLP logs (each model call and the turn's
# prompt are read from them) and the prompt and reply text (off by default in the
# program; switched on only with content capture on). The adapter switches them on for
# a program that exports to this nomi, without replacing a value the app set itself.
PROMPTS = "OTEL_LOG_USER_PROMPTS"
REPLIES = "OTEL_LOG_ASSISTANT_RESPONSES"
LOGS_EXPORTER = "OTEL_LOGS_EXPORTER"
SHUTDOWN_TIMEOUT = "CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS"


def _to_home(url, path, client):
    """True when an OTLP endpoint is this nomi's receiver (loopback, same port; for a
    client sending to another host, its own scheme, host and port); a per-signal URL
    must name the signal's path, the shared one none."""
    try:
        u = urlsplit(url or "")
        port = u.port
    except ValueError:
        return False
    if u.path.rstrip("/") not in (("", path) if path else ("",)):
        return False
    if getattr(client, "scheme", "http") == "http" and not getattr(client, "insecure_http", False):
        return (u.scheme == "http" and u.hostname in ("127.0.0.1", "localhost", "::1")
                and port == client.port)
    from ..endpoint import same_receiver

    return same_receiver(client, url)


def exports_to(client, env):
    """True when Claude Code started with `env` would send its telemetry to `client`'s
    nomi (the adapter switches the telemetry itself on; the endpoint decides)."""
    try:
        own = env.get("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
        return _to_home(own, "/v1/traces", client) if own else _to_home(env.get("OTEL_EXPORTER_OTLP_ENDPOINT"), "", client)
    except Exception:
        return False


# What Claude Code needs at launch to export to an OTLP receiver. `instrument` sets them
# for this nomi when the app set none of them to something else.
TELEMETRY = "CLAUDE_CODE_ENABLE_TELEMETRY"
ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT"
HEADERS = "OTEL_EXPORTER_OTLP_HEADERS"
EXPORT_SETTINGS = {
    TELEMETRY: "1",
    "CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1",
    "OTEL_TRACES_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
}


class _Env(dict):
    """The program's environment with the write token in it (the OTLP header). It is
    a plain dict to the SDK; printed (an app logging its options), the token is not
    shown."""

    def __repr__(self):
        shown = dict(self)
        if HEADERS in shown:
            shown[HEADERS] = "Authorization=Bearer <nomi write token>"
        return repr(shown)

    __str__ = __repr__


def _receiver_url(client):
    host = f"[{client.host}]" if ":" in client.host else client.host
    return f"{client.scheme}://{host}:{client.port}"


def _with_export(env, client):
    """`options.env` plus what switches on Claude Code's own export to this nomi:
    telemetry and its beta tracing, the OTLP traces exporter over HTTP protobuf, this
    nomi's receiver as the endpoint and the write token the client already holds as
    the header (with a literal space: Claude Code does not decode `%20`). The token is
    only ever in the environment handed to the program; nothing is written or logged.

    A value the app set, in `env` or the process environment, is kept. Nothing is
    switched on when the app's settings would then not export to this nomi: telemetry
    it turned off, an endpoint that is another receiver, another protocol, another
    traces exporter, or headers of its own beside no endpoint (they would be sent
    here, and nomi's token cannot be added without replacing them)."""
    get = lambda k: env.get(k, os.environ.get(k))  # noqa: E731
    unset = lambda k: get(k) in (None, "")  # noqa: E731
    if not unset(TELEMETRY) and get(TELEMETRY) not in ("1", "true"):
        return env
    if not unset("OTEL_TRACES_EXPORTER") and get("OTEL_TRACES_EXPORTER") != "otlp":
        return env
    for key in ("OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"):
        if not unset(key) and get(key) != "http/protobuf":
            return env
    own_endpoint = not unset(ENDPOINT) or not unset("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")
    if own_endpoint and not exports_to(client, {k: get(k) for k in (ENDPOINT, "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT")}):
        return env
    if not own_endpoint and not unset(HEADERS):
        return env
    out = _Env(env)
    for key, value in EXPORT_SETTINGS.items():
        if unset(key):
            out[key] = value
    if not own_endpoint:
        out[ENDPOINT] = _receiver_url(client)
    if unset(HEADERS):
        out[HEADERS] = "Authorization=Bearer " + client.token
    return out


def _with_content(env, client):
    """`options.env` plus the Claude Code log settings a run is built from, when the
    program sends its telemetry to this nomi: OTLP logs to this nomi (each model call
    and the turn's prompt come from Claude Code's log events; its tracing is beta and
    can lose the start of a turn), and, when the app records content, the prompt and
    reply text settings. A value the app set is never replaced. Nothing is switched on
    when the program's telemetry is off or its logs go elsewhere, so no event reaches
    another endpoint through nomi."""
    get = lambda k: env.get(k, os.environ.get(k))  # noqa: E731
    if get(TELEMETRY) not in ("1", "true"):
        return env
    shared = get(ENDPOINT)

    def ours(signal):
        own = get(f"OTEL_EXPORTER_OTLP_{signal.upper()}_ENDPOINT")
        protocol = get(f"OTEL_EXPORTER_OTLP_{signal.upper()}_PROTOCOL") or get("OTEL_EXPORTER_OTLP_PROTOCOL")
        to_home = _to_home(own, f"/v1/{signal}", client) if own else _to_home(shared, "", client)
        return to_home and protocol in (None, "", "http/protobuf")

    if not ours("traces"):
        return env
    # Claude Code exports in batches; a turn whose process ends first loses them.
    client.batched_routes.add("claude_code")
    out = type(env)(env)
    if get(SHUTDOWN_TIMEOUT) is None:
        # Claude Code waits up to 2 s at the end of every query() for its exporters;
        # a receiver that accepts and never answers cost 3.1 s a turn. Ours answers on
        # loopback in milliseconds.
        out[SHUTDOWN_TIMEOUT] = "500"
    exporter = get(LOGS_EXPORTER)
    logs = ours("logs")
    if exporter in (None, "") and logs:
        out[LOGS_EXPORTER] = "otlp"
    elif exporter not in (None, "", "none") and not logs:
        return env  # the app's logs go elsewhere; prompts and replies would follow them
    if not getattr(client, "capture_content", False):
        return out  # model calls and prompt IDs only: Claude Code redacts the text
    replies = out.get(LOGS_EXPORTER, exporter) not in (None, "", "none")
    for key, wanted in ((PROMPTS, True), (REPLIES, replies)):
        if wanted and get(key) is None:
            out[key] = "1"
    return out


IDENTITY_ATTRIBUTES = ("agent_inspector.project", "agent_inspector.agent",
                       "agent_inspector.agent_basis", "agent_inspector.root_commits")


def _with_identity(env, identity):
    """`options.env` plus the run identity (project, agent, root commits) as resource
    attributes, so Claude Code's own spans say whose run they belong to even outside
    a nomi scope. Values the app set itself are kept, under either spelling
    (`nomi.agent` or the earlier `agent_inspector.agent`); ours replace only ours.
    We write the earlier names, which every collector reads."""
    if not identity:
        return env
    values = {"agent_inspector.agent": identity.get("agent"),
              "agent_inspector.agent_basis": identity.get("agent_basis")}
    if identity.get("project"):
        values["agent_inspector.project"] = identity["project"]
    roots = (identity.get("repository") or {}).get("root_commits")
    if roots:
        values["agent_inspector.root_commits"] = ";".join(roots)
    current = env.get("OTEL_RESOURCE_ATTRIBUTES", os.environ.get("OTEL_RESOURCE_ATTRIBUTES", ""))
    pairs = [p for p in current.split(",") if p.strip()]
    own = {p.split("=", 1)[0].strip() for p in pairs}
    own |= {"agent_inspector." + k[len("nomi."):] for k in own if k.startswith("nomi.")}
    if "agent_inspector.agent" in own:
        own.add("agent_inspector.agent_basis")  # the basis describes the app's agent, not ours
    added = [f"{k}={v}" for k, v in values.items() if v and k not in own]
    if not added:
        return env
    return {**env, "OTEL_RESOURCE_ATTRIBUTES": ",".join([*pairs, *added])}


def _target(target):
    """An Observer gives its client and code root; a nomi client gives itself."""
    if hasattr(target, "_code_root") and hasattr(target, "client"):
        return target.client, target._code_root
    return target, None


def _recorder(client, root):
    recorder = getattr(client, "_claude_agent_recorder", None)
    if recorder is None:
        recorder = ClaudeAgentRecorder(client, root)
        client._claude_agent_recorder = recorder
    elif root is not None and recorder.code_root is None:
        recorder.code_root = root
    return recorder


def _check():
    with _checked:
        if not _support:
            _support.update(claude_agent_sdk_support())
    return _support["supported"]


def instrument(target, options, *, strict=False):
    """Return a copy of `options` that reports tool calls to an Observer (or client)
    and starts Claude Code with its own export to this nomi switched on, so model
    calls are recorded with nothing set at launch.

    The app's hooks stay first and unchanged; nomi's are added after them. SDK
    MCP servers in `options.mcp_servers` have their tool calls wrapped in place (once).
    Export settings the app set itself are kept (see `_with_export`).
    A disabled Observer returns `options` unchanged. When the installed
    claude-agent-sdk or mcp is outside the tested range it also returns `options`
    unchanged and warns once (the agent runs as usual); strict=True raises instead.
    """
    client, root = _target(target)
    if client is None:
        return options
    if os.getpid() != client.pid or client._closed:
        raise RuntimeError("create a new nomi in this process before instrumenting")
    if not _check():
        untested("Claude Agent SDK", _support, target, strict=strict, check="claude_agent_sdk_support")
        return options
    from claude_agent_sdk import HookMatcher

    recorder = _recorder(client, root)
    hooks = {event: list(matchers) for event, matchers in (options.hooks or {}).items()}
    for event, callback in (
        ("PreToolUse", recorder.pre_tool_use),
        ("PostToolUse", recorder.post_tool_use),
        ("PostToolUseFailure", recorder.post_tool_use_failure),
    ):
        hooks.setdefault(event, []).append(HookMatcher(matcher=None, hooks=[callback]))
    servers = options.mcp_servers
    if isinstance(servers, dict):
        recorder.servers.update(name for name in servers if isinstance(name, str) and name)
        for config in servers.values():
            if isinstance(config, dict) and config.get("type") == "sdk" and config.get("instance") is not None:
                try:
                    recorder.wrap_server(config["instance"])
                except Exception:
                    client.count("callback_errors")
    try:
        env = _with_identity(_with_cap(dict(options.env or {})), getattr(client, "identity", None))
        env = _with_content(_with_export(env, client), client)
    except Exception:
        client.count("callback_errors")
        env = options.env
    out = dataclasses.replace(options, hooks=hooks, env=env)
    if "TRACEPARENT" not in (options.env or {}):
        try:
            out.__class__ = _traced(type(out))
            object.__setattr__(out, "_nomi_client", client)
        except Exception:
            client.count("callback_errors")
    return out


# Options classes with the traced `env`, by the application's options class.
_TRACED: dict[type, type] = {}


def _traced(cls):
    """`cls` with an `env` that carries the current nomi scope as TRACEPARENT.

    The Claude Agent SDK reads `options.env` when it starts Claude Code, and keeps a
    TRACEPARENT found there; so a query() inside an observe scope joins the scope's run
    without nomi making its scope the current OpenTelemetry span (which provider
    clients would send on to the model provider). Read at that moment, so options
    built once outside any scope work for every query. Nothing is added when the
    application's own OpenTelemetry span is current: the SDK passes that one, as
    without nomi.
    """
    if cls in _TRACED:
        return _TRACED[cls]
    from .. import otel_context
    from ..client import _context

    def get(self):
        base = self.__dict__.get("env") or {}
        try:
            env = type(base)((k, v) for k, v in base.items() if k not in ("TRACEPARENT", "TRACESTATE"))
            current = _context.get()
            client = self.__dict__.get("_nomi_client")
            if current and current[0] is client and not otel_context.foreign():
                env["TRACEPARENT"] = f"00-{current[1]}-{current[2]}-01"
            return env
        except Exception:
            return base

    def set_(self, value):
        self.__dict__["env"] = value

    traced = type(cls.__name__, (cls,), {"env": property(get, set_), "__module__": cls.__module__})
    _TRACED[cls] = traced
    return traced
