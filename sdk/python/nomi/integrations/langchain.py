"""LangChain and LangGraph adapter: one callback handler, attached once per process.

`instrument(observer)` registers the handler through langchain-core's configure hook,
so every LangChain or LangGraph run in the process reports to nomi: sync, async
and streaming, in any thread, with no change at the app's `invoke`/`stream` calls.
It is added beside the callbacks the app passes and beside LangSmith; it replaces
nothing.

Recorded as observed facts: model calls (requested and returned model, the output
cap the request carried, stop reason, usage, provider response ID, prompts and
replies under the dev profile), tool calls (name, arguments, result, error, the
provider's tool-call ID and the tool function's file and line), chains, and LangGraph
nodes as steps. A field the callback doesn't give is left out, never filled in.
Decisions, issues, results, effects and logical actions stay the application's to
declare. Manual observer calls made inside a tool (such as `observer.tool(...)` around
an HTTP attempt) nest under that tool.

Every callback is guarded: the handler only enqueues events, never raises into the
run, and never stringifies application objects other than exceptions.
"""

import asyncio
import os
import sys
import threading
import weakref
from contextvars import ContextVar
from typing import Any

from langchain_core.callbacks import BaseCallbackHandler
from langchain_core.tools import BaseTool
from langchain_core.tracers.context import register_configure_hook

from nomi.client import _context, now, wire_id
from nomi.code import function_location
from nomi.compatibility import langchain_support, untested
from nomi.content import captured_text
from nomi.integrations.providers import (
    ATTEMPTS_NOT_REPORTED,
    openai_client_endpoint,
    record_attempts,
)

FRAMEWORK = "langchain/1"
REJECTED = "the framework answered this tool call with an error without running any tool"
# Runs still open (for example a stream the app stopped reading). Oldest are dropped.
MAX_OPEN_RUNS = 4096
TOOL_CODE_UNAVAILABLE = "tool has no Python function reachable from the callback"

_TOOL_RUNS = {BaseTool.run.__code__, BaseTool.arun.__code__}
# LangGraph raises these to pause (interrupt) or to route (Command to a parent
# graph); they end a run early without failing it.
_CONTROL_FLOW = ("GraphInterrupt", "NodeInterrupt", "ParentCommand", "GraphBubbleUp")

_registration = threading.Lock()
_dispatcher = None


def _plain(value):
    return type(value) in (str, int, float, bool, list, dict, type(None))


def _int(value):
    return value if type(value) is int and 0 < value < 2**63 else None


def _ident(value, size=160):
    return value[:size] if isinstance(value, str) and value else None


def _error_type(error):
    kind = type(error)
    name = kind.__qualname__
    if kind.__module__ not in ("builtins", "__main__"):
        name = kind.__module__ + "." + name
    return name[:160]


def _is_control_flow(error):
    return any(k.__name__ in _CONTROL_FLOW for k in type(error).__mro__)


def _message(message):
    """A chat message as plain role/content (and tool fields), or None."""
    item = {"role": getattr(message, "type", None), "content": getattr(message, "content", None)}
    if not _plain(item["content"]):
        item["content"] = None
    for key in ("tool_calls", "tool_call_id", "name", "status"):
        value = getattr(message, key, None)
        if value and _plain(value):
            item[key] = value
    return item


def _usage(message):
    """Counters the message reports, in canonical names; None when it reports none."""
    usage = getattr(message, "usage_metadata", None)
    if not isinstance(usage, dict):
        return None
    counts = {}
    for key in ("input_tokens", "output_tokens", "total_tokens"):
        if type(usage.get(key)) is int and usage[key] >= 0:
            counts[key] = usage[key]
    cached = (usage.get("input_token_details") or {}).get("cache_read")
    if type(cached) is int and cached >= 0:
        counts["input_tokens_details"] = {"cached_tokens": cached}
    reasoning = (usage.get("output_token_details") or {}).get("reasoning")
    if type(reasoning) is int and reasoning >= 0:
        counts["output_tokens_details"] = {"reasoning_tokens": reasoning}
    return counts or None


def _text_limit(c):
    """Characters per content field so it fits the client's per-field budget."""
    budget = max(256, c.max_event_bytes // 2 - 512)
    return max(64, min(4096, budget // 8) - 400)


def _content(c, data, key, value):
    """Prompts, replies, arguments, results and error messages: dev profile only,
    bounded and redacted like manual observations, keeping start and end."""
    if c.capture_content and value is not None:
        data[key] = captured_text(value, _text_limit(c))


def _calling_tool(name):
    """The BaseTool whose run()/arun() is invoking this callback, if on the stack."""
    frame: Any = sys._getframe(2)
    for _ in range(64):
        if frame is None:
            return None
        if frame.f_code in _TOOL_RUNS:
            tool = frame.f_locals.get("self")
            if isinstance(tool, BaseTool) and tool.name == name:
                return tool
            return None
        frame = frame.f_back
    return None


def _tool_function(tool):
    for attr in ("func", "coroutine"):
        function = getattr(tool, attr, None)
        if callable(function):
            return function
    run = getattr(type(tool), "_run", None)
    if run is not None and run is not BaseTool._run:
        return run
    return None


class InspectorCallbackHandler(BaseCallbackHandler):
    """Records LangChain runs for one nomi client. Use `instrument` to attach."""

    run_inline = True  # same context as the run: needed to nest manual calls in tools
    raise_error = False

    def __init__(self, client, code_root=None):
        self.client = weakref.ref(client)
        self.code_root = code_root
        self.enabled = True
        self._lock = threading.Lock()
        self._runs: dict[str, dict[str, Any]] = {}
        # Tool-call IDs a tool ran with (insertion-ordered, bounded).
        self._ran: dict[str, None] = {}
        self._locations: weakref.WeakKeyDictionary[Any, dict] = weakref.WeakKeyDictionary()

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

    # -- run bookkeeping -------------------------------------------------------

    def _begin(self, c, run_id, parent_run_id, data, metadata=None):
        key = str(run_id)
        with self._lock:
            parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
        root = parent["root"] if parent is not None else key
        if parent is not None:
            trace, parent_span = parent["trace"], parent["span"]
        else:
            current = _context.get()
            if current and current[0] is c:
                trace, parent_span = current[1], current[2]
            else:
                trace, parent_span = wire_id(key, 16), ""
        step = (metadata or {}).get("langgraph_node")
        if isinstance(step, str) and step == data.get("name"):
            data["step"] = step[:64]
            if _int((metadata or {}).get("langgraph_step")):
                data["graph_step"] = metadata["langgraph_step"]
            task = _ident((metadata or {}).get("langgraph_checkpoint_ns"), 256)
            if task:
                data["graph_task"] = task
        data.update(
            provider_trace_id=root,
            provider_span_id=key,
            provider_parent_id=str(parent_run_id) if parent_run_id else None,
        )
        run = {"trace": trace, "span": wire_id(key, 8), "parent": parent_span, "root": root, "start": now(), "data": data}
        with self._lock:
            self._runs[key] = run
            if len(self._runs) > MAX_OPEN_RUNS:
                self._runs.pop(next(iter(self._runs)))
                c.count("dropped")
        c.lifecycle("start", trace, run["span"], parent_span, c.metadata(data, FRAMEWORK), run["start"])
        return run

    def _rejected_tool_calls(self, c, run, outputs):
        """Tool calls the framework answered with an error without running a tool.

        LangGraph's ToolNode answers a call naming no tool it has (or one it cannot
        parse) with an error ToolMessage and runs nothing, so no tool callback fires;
        the message is in the node's output. Each such message whose tool-call ID no
        tool ran with is a failed tool step under the node. Nothing else is inferred.
        """
        messages = outputs.get("messages") if isinstance(outputs, dict) else outputs
        if not isinstance(messages, (list, tuple)):
            return
        for m in messages:
            if getattr(m, "type", None) != "tool" or getattr(m, "status", None) != "error":
                continue
            call_id = _ident(getattr(m, "tool_call_id", None), 128)
            with self._lock:
                # Enclosing graphs pass the same message on in their outputs: once only.
                ran = call_id is None or call_id in self._ran
                if not ran:
                    self._ran[call_id] = None
            if ran:
                continue
            data = {"type": "function", "name": str(getattr(m, "name", None) or "unknown tool")[:128], "run_type": "tool",
                    "tool_call_id": call_id, "tool_call_id_basis": "callback",
                    "rejected_by_framework": REJECTED, "code_location_unavailable": REJECTED}
            if c.capture_content:
                content = getattr(m, "content", None)
                data["error"] = {"type": "tool_call_rejected"}
                if isinstance(content, str) and content:
                    data["error"]["message"] = captured_text(content, _text_limit(c))
            at, span, meta = now(), wire_id(call_id + ":rejected", 8), c.metadata(data, FRAMEWORK)
            c.lifecycle("start", run["trace"], span, run["span"], meta, at)
            c.completed(run["trace"], span, run["span"], at, at, meta, error=True)

    def _end(self, c, run_id, error=None, failed=False, update=None):
        with self._lock:
            run = self._runs.pop(str(run_id), None)
        if run is None:
            return
        data = run["data"]
        data.update(update or {})
        if error is not None:
            if _is_control_flow(error):
                data["deferred"] = {"type": _error_type(error)}
                error = None
            elif isinstance(error, asyncio.CancelledError):
                c.lifecycle("cancelled", run["trace"], run["span"], run["parent"], c.metadata(data, FRAMEWORK))
            else:
                failed = True
                if c.capture_content:
                    try:
                        text = str(error)
                    except Exception:
                        text = None
                    data["error"] = {"type": _error_type(error)}
                    if text:
                        data["error"]["message"] = captured_text(text, _text_limit(c))
        c.completed(
            run["trace"],
            run["span"],
            run["parent"],
            run["start"],
            now(),
            c.metadata(data, FRAMEWORK),
            error=failed,
            success=not failed and error is None and "deferred" not in data,
        )
        scope = run.get("scope")
        if scope is not None:
            try:
                _context.reset(scope)
            except ValueError:
                # Ended in another context (a cancelled tool can end after its task);
                # that context is finished, so there is nothing to restore.
                pass

    # -- chains and graph nodes --------------------------------------------------

    def on_chain_start(self, serialized, inputs, *, run_id, parent_run_id=None, tags=None, metadata=None, **kwargs):
        def work(c):
            if "langsmith:hidden" in (tags or ()):
                # Internal plumbing: its children report to its parent.
                with self._lock:
                    parent = self._runs.get(str(parent_run_id)) if parent_run_id else None
                    if parent is not None:
                        self._runs[str(run_id)] = {**parent, "alias": True}
                return
            name = kwargs.get("name") or (serialized or {}).get("name")
            data = {"type": "chain", "name": str(name or "chain")[:128], "run_type": "chain"}
            self._begin(c, run_id, parent_run_id, data, metadata)

        self._guard(work)

    def on_chain_end(self, outputs, *, run_id, **kwargs):
        def work(c):
            with self._lock:
                run = self._runs.get(str(run_id))
                if run is not None and run.get("alias"):
                    self._runs.pop(str(run_id))
                    return
            if run is not None:
                self._rejected_tool_calls(c, run, outputs)
            self._end(c, run_id)

        self._guard(work)

    def on_chain_error(self, error, *, run_id, **kwargs):
        def work(c):
            with self._lock:
                run = self._runs.get(str(run_id))
                if run is not None and run.get("alias"):
                    self._runs.pop(str(run_id))
                    return
            self._end(c, run_id, error=error)

        self._guard(work)

    # -- model calls ---------------------------------------------------------------

    def _model_start(self, c, serialized, messages, run_id, parent_run_id, metadata, kwargs):
        metadata = metadata or {}
        params = kwargs.get("invocation_params") or {}
        ident = (serialized or {}).get("id") or []
        name = kwargs.get("name") or (ident[-1] if ident else None) or "model"
        data = {"type": "response", "name": str(name)[:128], "run_type": "llm", "provider_span_type": "chat_model"}
        provider = _ident(metadata.get("ls_provider")) or (_ident(ident[2]) if len(ident) > 2 else None)
        if provider:
            data["provider"] = provider
        # ChatOpenAI pointed at another server (Ollama, vLLM, ...) still says "openai";
        # its serialized base URL says where the request went.
        base = ((serialized or {}).get("kwargs") or {}).get("openai_api_base")
        if provider == "openai" and isinstance(base, str) and base:
            data.pop("provider", None)
            data.update(openai_client_endpoint(base))
        model = _ident(params.get("model")) or _ident(params.get("model_name")) or _ident(metadata.get("ls_model_name"))
        if model:
            data["requested_model"] = model
        for key in ("max_tokens", "max_completion_tokens", "max_output_tokens"):
            cap = _int(params.get(key))
            if cap:
                data["requested_max_output_tokens"] = cap
                data["requested_max_output_tokens_source"] = "request"
                break
        _content(c, data, "input", messages)
        self._begin(c, run_id, parent_run_id, data, metadata)

    def on_chat_model_start(self, serialized, messages, *, run_id, parent_run_id=None, metadata=None, **kwargs):
        def work(c):
            batch = [[_message(m) for m in group] for group in messages or []]
            self._model_start(c, serialized, batch[0] if len(batch) == 1 else batch, run_id, parent_run_id, metadata, kwargs)

        self._guard(work)

    def on_llm_start(self, serialized, prompts, *, run_id, parent_run_id=None, metadata=None, **kwargs):
        def work(c):
            data_prompts = [p for p in prompts or [] if isinstance(p, str)]
            self._model_start(c, serialized, data_prompts, run_id, parent_run_id, metadata, kwargs)
            with self._lock:
                run = self._runs.get(str(run_id))
            if run is not None:
                run["data"]["provider_span_type"] = "llm"

        self._guard(work)

    def on_llm_end(self, response, *, run_id, **kwargs):
        def work(c):
            update = {}
            generations = getattr(response, "generations", None) or [[]]
            generation = generations[0][0] if generations and generations[0] else None
            message = getattr(generation, "message", None)
            meta = getattr(message, "response_metadata", None) or {}
            info = getattr(generation, "generation_info", None) or {}
            model = _ident(meta.get("model_name")) or _ident(meta.get("model"))
            if model:
                update["model"] = model
            response_id = _ident(meta.get("id"))
            if response_id:
                update["response_id"] = response_id
            stop = (
                _ident(meta.get("stop_reason"), 64)
                or _ident(meta.get("finish_reason"), 64)
                or _ident(meta.get("done_reason"), 64)  # ChatOllama
                or _ident(info.get("finish_reason"), 64)
            )
            if stop:
                update["status"] = stop
            usage = _usage(message)
            if usage:
                update["usage"] = usage
            update["usage_state"] = "reported" if usage else "missing"
            # A reply that reports no finish reason and carries no content and no tool
            # call: recorded as what it lacks (a stream that ended early looks like this).
            content = getattr(message, "content", None) if message is not None else getattr(generation, "text", None)
            if not stop and not content and not getattr(message, "tool_calls", None):
                update["reply_ended_without"] = ["finish_reason", "content", "tool_calls"] + ([] if usage else ["usage"])
            if message is not None:
                _content(c, update, "output", _message(message))
                # Reasoning text where the chat model passes it on (ChatOllama with
                # reasoning=True); kept apart from the reply, under the same rules.
                reasoning = (getattr(message, "additional_kwargs", None) or {}).get("reasoning_content")
                if isinstance(reasoning, str) and reasoning:
                    _content(c, update, "reasoning", reasoning)
            elif isinstance(getattr(generation, "text", None), str):
                _content(c, update, "output", getattr(generation, "text"))
            # A reply carries no request, so the provider client's retries are unknown.
            update["provider_attempts_unavailable"] = ATTEMPTS_NOT_REPORTED
            self._end(c, run_id, update=update)

        self._guard(work)

    def on_llm_error(self, error, *, run_id, **kwargs):
        # anthropic and openai errors (and langchain's, which subclass them) carry the last
        # request, whose x-stainless-retry-count gives the client's attempts.
        def work(c):
            update = {}
            record_attempts(update, error)
            self._end(c, run_id, error=error, update=update)

        self._guard(work)

    # -- tool calls ------------------------------------------------------------------

    def on_tool_start(self, serialized, input_str, *, run_id, parent_run_id=None, metadata=None, inputs=None, **kwargs):
        def work(c):
            name = str(kwargs.get("name") or (serialized or {}).get("name") or "tool")[:128]
            data: dict[str, Any] = {"type": "function", "name": name, "run_type": "tool"}
            call_id = _ident(kwargs.get("tool_call_id"), 128)
            if call_id:
                with self._lock:
                    self._ran[call_id] = None
                    if len(self._ran) > MAX_OPEN_RUNS:
                        self._ran.pop(next(iter(self._ran)))
                data["tool_call_id"] = call_id
                data["tool_call_id_basis"] = "callback"
            else:
                data["tool_call_id_basis"] = "unknown"
            tool = _calling_tool(name)
            location = None
            if tool is not None:
                try:
                    location = self._locations.get(tool)
                except TypeError:
                    location = None
                if location is None:
                    location = function_location(_tool_function(tool), self.code_root)
                    if location:
                        try:
                            self._locations[tool] = location
                        except TypeError:
                            pass
            if location:
                data["code_location"] = location
            else:
                data["code_location_unavailable"] = TOOL_CODE_UNAVAILABLE
            _content(c, data, "input", inputs if _plain(inputs) else (input_str if isinstance(input_str, str) else None))
            run = self._begin(c, run_id, parent_run_id, data, metadata)
            run["scope"] = _context.set((c, run["trace"], run["span"]))

        self._guard(work)

    def on_tool_end(self, output, *, run_id, **kwargs):
        def work(c):
            update, failed = {}, False
            content = getattr(output, "content", output)
            call_id = _ident(getattr(output, "tool_call_id", None), 128)
            if call_id:
                update["tool_call_id"] = call_id
                update["tool_call_id_basis"] = "callback"
            # A tool error the tool handled itself comes back as an error message: its
            # text is the error (the framework passes no exception type).
            if getattr(output, "status", None) == "error":
                failed = True
                if c.capture_content and isinstance(content, str) and content:
                    update["error"] = {"message": captured_text(content, _text_limit(c))}
            if _plain(content):
                _content(c, update, "output", content)
            elif c.capture_content:
                update["output_omitted"] = "unsupported_object_no_stringification"
            self._end(c, run_id, failed=failed, update=update)

        self._guard(work)

    def on_tool_error(self, error, *, run_id, **kwargs):
        def work(c):
            call_id = _ident(kwargs.get("tool_call_id"), 128)
            update = {"tool_call_id": call_id, "tool_call_id_basis": "callback"} if call_id else None
            self._end(c, run_id, error=error, update=update)

        self._guard(work)


class _Dispatcher(BaseCallbackHandler):
    """The one handler LangChain sees; forwards to each instrumented client's handler."""

    run_inline = True
    raise_error = False

    def __init__(self):
        self.handlers: list[InspectorCallbackHandler] = []

    def _forward(self, name, args, kwargs):
        # Nothing raised here may reach LangChain: it would log "Error in ... callback"
        # on the application's stderr for every call.
        for handler in list(self.handlers):
            try:
                getattr(handler, name)(*args, **kwargs)
            except Exception:
                try:
                    c = handler.client()
                    if c is not None:
                        c.count("callback_errors")
                except Exception:
                    pass

    def on_chain_start(self, *args, **kwargs):
        self._forward("on_chain_start", args, kwargs)

    def on_chain_end(self, *args, **kwargs):
        self._forward("on_chain_end", args, kwargs)

    def on_chain_error(self, *args, **kwargs):
        self._forward("on_chain_error", args, kwargs)

    def on_chat_model_start(self, *args, **kwargs):
        self._forward("on_chat_model_start", args, kwargs)

    def on_llm_start(self, *args, **kwargs):
        self._forward("on_llm_start", args, kwargs)

    def on_llm_end(self, *args, **kwargs):
        self._forward("on_llm_end", args, kwargs)

    def on_llm_error(self, *args, **kwargs):
        self._forward("on_llm_error", args, kwargs)

    def on_tool_start(self, *args, **kwargs):
        self._forward("on_tool_start", args, kwargs)

    def on_tool_end(self, *args, **kwargs):
        self._forward("on_tool_end", args, kwargs)

    def on_tool_error(self, *args, **kwargs):
        self._forward("on_tool_error", args, kwargs)


def _target(target):
    """An Observer gives its client and code root; a nomi client gives itself."""
    if hasattr(target, "_code_root") and hasattr(target, "client"):
        return target.client, target._code_root
    return target, None


def instrument(target, *, strict=False):
    """Attach the handler for an Observer (or nomi client), once; idempotent.

    Returns the handler, or None for a disabled Observer. When the installed
    langchain-core/langgraph/langchain are outside the tested range it attaches nothing,
    returns None and warns once (the agent runs unchanged); strict=True raises instead.
    """
    global _dispatcher
    client, root = _target(target)
    if client is None:
        return None
    if os.getpid() != client.pid or client._closed:
        raise RuntimeError("create a new nomi in this process before registering")
    support = langchain_support()
    if not support["supported"]:
        untested("LangChain", support, target, strict=strict, check="langchain_support")
        return None
    with _registration:
        if _dispatcher is None:
            _dispatcher = _Dispatcher()
            # A ContextVar's default holds in every thread and task, so runs started
            # from the app's own threads are recorded too.
            register_configure_hook(
                ContextVar("agent_inspector_langchain", default=_dispatcher), inheritable=True
            )
        handler = getattr(client, "_langchain_handler", None)
        if handler is None:
            handler = InspectorCallbackHandler(client, root)
            client._langchain_handler = handler
            _dispatcher.handlers = [h for h in _dispatcher.handlers if h._live() is not None] + [handler]
        elif root is not None and handler.code_root is None:
            handler.code_root = root
        return handler
