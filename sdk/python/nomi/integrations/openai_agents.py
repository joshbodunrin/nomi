"""OpenAI Agents SDK adapter: an additive tracing processor plus optional run hooks.

`instrument(observer)` registers a processor beside the framework's own (the default
OpenAI exporter keeps running). It records model calls and tool calls as observed
facts. `run_hooks(observer)` is optional: pass it to `Runner.run(hooks=...)` to get the
exact tool-call ID and each function tool's code location, which the tracing
interface does not expose. Without it, the tool-call ID is matched from the model
response that requested the call (name and arguments within the same turn), and the
code location is recorded as unavailable.

Every callback is guarded: the adapter only enqueues events, never raises into the
run and never stringifies application objects.
"""

import os
import sys
import threading
import weakref

from agents import RunHooks
from agents.tracing import TracingProcessor, add_trace_processor, get_current_span

from nomi.client import _context, wire_id
from nomi.code import function_location
from nomi.compatibility import openai_agents_support, untested
from nomi.content import captured_text
from nomi.manual import _error_type

from .explanations import observe
from .providers import ATTEMPTS_NOT_REPORTED, openai_client_endpoint, record_attempts

_registration = threading.Lock()
_registrations = 0

TOOL_CODE_UNAVAILABLE = (
    "tool function not reachable from tracing; pass run_hooks() to Runner.run"
)


def _plain(value):
    return type(value) in (str, int, float, bool, list, dict, type(None))


def _dump(value):
    return value.model_dump() if hasattr(value, "model_dump") else value


# The Agents SDK puts only the message on a Chat Completions generation span; the
# choice's finish reason stays inside the framework.
STOP_REASON_NOT_REPORTED = (
    "not reported on this route: the Agents SDK's Chat Completions generation span "
    "carries no finish reason"
)


def _usage_facts(usage):
    """Usage as reported, or missing. A stream that carried no usage leaves the
    framework's counters at zero; a model call always reads at least one input
    token, so zero input and zero output is recorded as missing, never as zero."""
    if usage is None:
        return {"usage_state": "missing"}
    counts = usage if isinstance(usage, dict) else usage.model_dump()
    if not counts.get("input_tokens") and not counts.get("output_tokens"):
        return {"usage_state": "missing"}
    return {"usage": counts, "usage_state": "reported"}


def _code_location(tool, root):
    """File, function and line of a function tool's own Python function, if exposed."""
    getter = getattr(
        getattr(tool, "on_invoke_tool", None), "_get_wrapped_callable", None
    )
    return function_location(getter() if callable(getter) else None, root)


def _never_raises(method):
    """The framework calls these; nothing raised in them may reach it (it would log
    its own error line per call on the application's stderr)."""

    def guarded(self, *args, **kwargs):
        try:
            return method(self, *args, **kwargs)
        except Exception:
            try:
                c = self.client()
                if c is not None:
                    c.count("callback_errors")
            except Exception:
                pass

    guarded.__name__ = method.__name__
    guarded.__doc__ = method.__doc__
    return guarded


class Processor(TracingProcessor):
    def __init__(self, client, code_root=None):
        self.client = weakref.ref(client)
        self.code_root = code_root
        self.enabled = True
        self._lock = threading.Lock()
        # Per provider trace: where its spans go, the tool calls each model response
        # requested (by parent span), and what run hooks told us about tool spans.
        self._traces = {}

    def _state(self, trace_id):
        with self._lock:
            state = self._traces.get(trace_id)
            if state is None:
                state = self._traces[trace_id] = {
                    "trace": wire_id(trace_id, 16),
                    "parent": "",
                    "calls": {},
                    "tools": {},
                    # Context tokens for manual observations nested in a tool span.
                    "scopes": {},
                }
            return state

    # Run hooks call this from inside the tool's function span.
    def note_tool(self, context, tool):
        if not self.enabled:
            return
        span = get_current_span()
        if span is None or span.span_data.type != "function":
            return
        info = {}
        call_id = getattr(context, "tool_call_id", None)
        if isinstance(call_id, str):
            info["tool_call_id"] = call_id[:128]
        location = _code_location(tool, self.code_root)
        if location:
            info["code_location"] = location
        else:
            info["code_location_unavailable"] = (
                "tool has no Python function (hosted, MCP or agent tool)"
            )
        self._state(span.trace_id)["tools"][span.span_id] = info

    def _model_calls(self, state, span, requested):
        """Remember which tool calls a model response asked for, under its parent."""
        if requested:
            state["calls"].setdefault(span.parent_id, []).extend(requested)

    def _tool_facts(self, state, span):
        sd = span.span_data
        info = state["tools"].pop(span.span_id, None)
        if info and "tool_call_id" in info:
            return {**info, "tool_call_id_basis": "run_hook"}
        facts = dict(info or {"code_location_unavailable": TOOL_CODE_UNAVAILABLE})
        calls = state["calls"].get(span.parent_id, [])
        matches = [
            c
            for c in calls
            if c[1] == sd.name and (sd.input is None or c[2] == sd.input)
        ]
        ids = sorted({c[0] for c in matches})
        if len(ids) == 1:
            facts.update(
                tool_call_id=ids[0], tool_call_id_basis="matched_model_response"
            )
        elif ids:
            facts.update(
                tool_call_id_basis="ambiguous_model_response",
                tool_call_id_candidates=ids[:16],
            )
        else:
            facts["tool_call_id_basis"] = "unknown"
        return facts

    def _span(self, span, end):
        c = self.client()
        if not self.enabled or c is None:
            return
        try:
            state = self._state(span.trace_id)
            sd = span.span_data
            response = None
            if sd.type == "function":
                # Native export calls str(output), which may invoke application code.
                data = {"type": "function", "name": sd.name}
                if c.capture_content:
                    data["input"] = sd.input
                    if _plain(sd.output):
                        data["output"] = sd.output
                    else:
                        data["output_omitted"] = "unsupported_object_no_stringification"
                if end:
                    data.update(self._tool_facts(state, span))
            elif sd.type == "response":
                data = {
                    "type": "response",
                    "provider": "openai",
                    "provider_span_type": "response",
                    # The Agents SDK's spans say nothing of the openai client's retries.
                    "provider_attempts_unavailable": ATTEMPTS_NOT_REPORTED,
                }
                response = sd.response
                if response is not None:
                    data["model"] = response.model
                    data["response_id"] = response.id
                    data["status"] = response.status
                    data.update(_usage_facts(response.usage))
                    cap = response.max_output_tokens
                    if type(cap) is int and cap > 0:
                        # The Responses span holds no request; the provider echoes the cap.
                        data["requested_max_output_tokens"] = cap
                        data["requested_max_output_tokens_source"] = (
                            "provider_response_echo"
                        )
                    output = [_dump(o) for o in response.output or []]
                    self._model_calls(
                        state,
                        span,
                        [
                            (o.get("call_id"), o.get("name"), o.get("arguments"))
                            for o in output
                            if isinstance(o, dict) and o.get("type") == "function_call"
                        ],
                    )
                    if c.capture_content:
                        data["instructions"] = response.instructions
                        data["input"] = sd.input
                        data["output"] = output
            elif sd.type == "generation":
                data = {
                    "type": "response",
                    "provider_span_type": "generation",
                    "provider_attempts_unavailable": ATTEMPTS_NOT_REPORTED,
                }
                # Chat Completions through the openai client goes to whatever base URL
                # the client was given (Ollama, vLLM, ...); the framework reports it.
                data.update(openai_client_endpoint((sd.model_config or {}).get("base_url")))
                if isinstance(sd.model, str):
                    data["requested_model"] = sd.model
                cap = (sd.model_config or {}).get("max_tokens")
                if type(cap) is int and cap > 0:
                    data["requested_max_output_tokens"] = cap
                    data["requested_max_output_tokens_source"] = "request"
                if end:
                    data.update(_usage_facts(sd.usage))
                    data["stop_reason_unavailable"] = STOP_REASON_NOT_REPORTED
                if end:
                    self._model_calls(
                        state,
                        span,
                        [
                            (
                                t.get("id"),
                                (t.get("function") or {}).get("name"),
                                (t.get("function") or {}).get("arguments"),
                            )
                            for m in sd.output or []
                            if isinstance(m, dict)
                            for t in m.get("tool_calls") or []
                            if isinstance(t, dict)
                        ],
                    )
                if c.capture_content:
                    data["input"] = sd.input
                    data["output"] = sd.output
            else:
                data = sd.export()
            data.update(
                provider_trace_id=span.trace_id,
                provider_span_id=span.span_id,
                provider_parent_id=span.parent_id,
            )
            if end and span.error and sd.type in ("response", "generation"):
                # The span ends while its exception propagates out of the model call, so
                # the exception itself is current: its type, status code and retry count
                # go on the model step (the span's own error says only "Error getting
                # response").
                failure = sys.exc_info()[1]
                if isinstance(failure, Exception):
                    record_attempts(data, failure)
                    if c.capture_content:
                        error = {"type": _error_type(failure), "message": captured_text(str(failure), 4096)}
                        status = getattr(failure, "status_code", None)
                        if type(status) is int and status > 0:
                            error["status_code"] = status
                        data["error"] = error
            if span.error and c.capture_content and "error" not in data:
                data["error"] = span.error
                # A tool error the framework handled: its span message is generic
                # ("Error running tool (non-fatal)"); the tool's own error text is in the
                # span error's data. The framework passes no exception type.
                detail = (span.error.get("data") or {}).get("error") if isinstance(span.error, dict) else None
                if sd.type == "function" and isinstance(detail, str) and detail:
                    data["error"] = {"message": captured_text(detail, 4096), "framework_message": span.error.get("message")}
            trace, operation = state["trace"], wire_id(span.span_id, 8)
            parent = wire_id(span.parent_id, 8) if span.parent_id else state["parent"]
            if end:
                data["explanation_capture"] = observe(
                    c, span, response, trace=trace, parent=parent
                )
            meta = c.metadata(data)
            if end:
                c.completed(
                    trace,
                    operation,
                    parent,
                    span.started_at,
                    span.ended_at,
                    meta,
                    error=span.error is not None,
                )
            else:
                c.lifecycle("start", trace, operation, parent, meta, span.started_at)
            if sd.type == "function":
                self._nest(c, state, span, trace, operation, end)
        except Exception:
            c.count("callback_errors")

    def _nest(self, c, state, span, trace, operation, end):
        """While a function tool runs, manual observations made inside it (such as
        `observer.tool(...)` around an HTTP attempt) nest under its span, not the turn."""
        if not end:
            state["scopes"][span.span_id] = _context.set((c, trace, operation))
            return
        token = state["scopes"].pop(span.span_id, None)
        if token is not None:
            try:
                _context.reset(token)
            except ValueError:
                # Ended in another context (a cancelled tool's span can end after its
                # task); that context is finished, so there is nothing to restore.
                pass

    @_never_raises
    def on_span_start(self, span):
        self._span(span, False)

    @_never_raises
    def on_span_end(self, span):
        self._span(span, True)

    @_never_raises
    def on_trace_start(self, trace):
        # A Runner started inside a nomi scope joins that scope's trace.
        # Trace grouping is metadata, not a synthetic timed operation.
        c = self.client()
        if self.enabled and c is not None:
            try:
                state = self._state(trace.trace_id)
                current = _context.get()
                if current and current[0] is c:
                    state["trace"], state["parent"] = current[1], current[2]
                data = trace.export() or {}
                c.lifecycle(
                    "producer",
                    state["trace"],
                    wire_id(trace.trace_id + ":group", 8),
                    metadata=c.metadata(data),
                )
            except Exception:
                c.count("callback_errors")

    @_never_raises
    def on_trace_end(self, trace):
        with self._lock:
            self._traces.pop(trace.trace_id, None)

    @_never_raises
    def force_flush(self):
        c = self.client()
        if self.enabled and c is not None:
            c.flush()

    @_never_raises
    def shutdown(self):
        c = self.client()
        if self.enabled and c is not None:
            c.close()


class InspectorRunHooks(RunHooks):
    """Run hooks that tell the processor each tool call's ID and code location.

    Wraps the application's own hooks, if any; theirs run as before, and their
    exceptions are theirs. Ours never raise.
    """

    def __init__(self, processor, inner=None):
        self._processor = processor
        self._inner = inner

    async def on_tool_start(self, context, agent, tool):
        try:
            self._processor.note_tool(context, tool)
        except Exception:
            c = self._processor.client()
            if c is not None:
                c.count("callback_errors")
        if self._inner is not None:
            await self._inner.on_tool_start(context, agent, tool)

    async def on_tool_end(self, context, agent, tool, result):
        if self._inner is not None:
            await self._inner.on_tool_end(context, agent, tool, result)

    async def on_llm_start(self, context, agent, system_prompt, input_items):
        if self._inner is not None:
            await self._inner.on_llm_start(context, agent, system_prompt, input_items)

    async def on_llm_end(self, context, agent, response):
        if self._inner is not None:
            await self._inner.on_llm_end(context, agent, response)

    async def on_agent_start(self, context, agent):
        if self._inner is not None:
            await self._inner.on_agent_start(context, agent)

    async def on_agent_end(self, context, agent, output):
        if self._inner is not None:
            await self._inner.on_agent_end(context, agent, output)

    async def on_handoff(self, context, from_agent, to_agent):
        if self._inner is not None:
            await self._inner.on_handoff(context, from_agent, to_agent)


def _target(target):
    """An Observer gives its client and code root; a nomi client gives itself."""
    if hasattr(target, "_code_root") and hasattr(target, "client"):
        return target.client, target._code_root
    return target, None


def instrument(target, *, strict=False):
    """Register the processor for an Observer (or nomi client); idempotent.

    Returns the processor, or None for a disabled Observer. When the installed
    openai-agents/openai are outside the tested range it registers nothing, returns
    None and warns once (the agent runs unchanged); strict=True raises instead.
    """
    global _registrations
    client, root = _target(target)
    if client is None:
        return None
    if os.getpid() != client.pid or client._closed:
        raise RuntimeError("create a new nomi in this process before registering")
    support = openai_agents_support()
    if not support["supported"]:
        untested("OpenAI Agents", support, target, strict=strict, check="openai_agents_support")
        return None
    with _registration:
        if client._processor is None:
            if _registrations >= 128:
                raise RuntimeError(
                    "processor registration budget exhausted; reuse a client"
                )
            _registrations += 1
            client._processor = Processor(client, root)
            add_trace_processor(client._processor)
        elif root is not None and client._processor.code_root is None:
            client._processor.code_root = root
        return client._processor


def run_hooks(target, inner=None):
    """Hooks for `Runner.run(hooks=...)`: exact tool-call IDs and tool code locations.

    `inner` is the application's own RunHooks, kept working. For a disabled Observer
    this returns `inner` unchanged.
    """
    processor = instrument(target)
    if processor is None:
        return inner
    return InspectorRunHooks(processor, inner)
