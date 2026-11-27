"""Fail-open manual observations over the core lifecycle/completed primitives.

Metadata is an explicit application policy boundary, not automatic redaction.
Only bounded JSON scalars/containers are admitted; no application object encoding.
"""

import asyncio
import time
import uuid
from contextlib import contextmanager

from . import otel_context
from .client import _context, now
from .content import _bounded_structure, captured_text, encoded

# SDK-owned raw content for one observation (e.g. a model request and its reply).
# Bypasses application metadata filters; bounded and redacted at completion.
SOURCE_KEY = "_inspector_source"
ERROR_MESSAGE_CHARACTERS = 512


def _error_type(error):
    kind = type(error)
    name = kind.__qualname__
    if kind.__module__ not in ("builtins", "__main__"):
        name = kind.__module__ + "." + name
    return name[:160]


def _source(client, raw, error, budget):
    """Error type always; message and request/reply text only when content is opted in."""
    capture = getattr(client, "capture_content", False)
    source = {}
    if error is not None:
        failure = {"type": _error_type(error)}
        if capture:
            try:
                message = str(error)
            except Exception:
                message = None
            if message:
                failure["message"] = captured_text(
                    message, min(ERROR_MESSAGE_CHARACTERS, max(64, budget // 4))
                )
        else:
            failure["message"] = {"state": "omitted", "reason": "inspector_policy"}
        source["error"] = failure
        budget -= len(encoded(failure))
    if capture and raw:
        # Smallest fields first; each takes an equal share of what remains, so a
        # long prompt cannot crowd out a short reply.
        items = sorted(
            ((k, v) for k, v in raw.items() if v is not None),
            key=lambda kv: len(kv[1]) if isinstance(kv[1], str) else 0,
        )
        for index, (key, value) in enumerate(items):
            share = max(64, budget // (len(items) - index) - 160)
            source[key] = captured_text(value, share)
            budget -= len(encoded(source[key])) + len(key) + 4
    return source


def _count_error(client):
    try:
        client.count("callback_errors")
    except Exception:
        pass


def _metadata(client, name, data):
    if not isinstance(data, dict) or not _bounded_structure(
        data, client.max_event_bytes // 2
    ):
        raise ValueError("metadata exceeds structure budget")
    # JSON encoder rejects custom objects; callers must supply reviewed values.
    if len(encoded(data)) > client.max_event_bytes // 2:
        raise ValueError("metadata exceeds byte budget")
    return {
        **data,
        "name": name,
        "framework": "manual/1",
        "type": data.get("type", "manual"),
        "content_policy": "metadata_only",
        "client_durable": client.delivery == "durable",
        "sampling": "no_inspector_sampling; upstream_unknown",
    }


@contextmanager
def observation(client, name, metadata=None):
    data = {}
    token = otel_token = None
    active = False
    failed = False
    raised = None
    try:
        data = dict((metadata() if callable(metadata) else metadata) or {})
        current = _context.get()
        mine = current[1:] if current and current[0] is client else None
        trace, parent = mine or (uuid.uuid4().hex, "")
        # A framework's OpenTelemetry span in this trace (or a GenAI span with no
        # scope open) is the parent, so both land in one run.
        trace, parent = otel_context.parent(*(mine or ())) or (trace, parent)
        span, start, tick = uuid.uuid4().hex[:16], now(), time.monotonic_ns()
        meta = _metadata(client, name, data)
        token = _context.set((client, trace, span))
        otel_token = otel_context.attach(trace, span)
        client.lifecycle("start", trace, span, parent, client.with_batched(meta, mine), start)
        active = True
    except Exception:
        _count_error(client)
    try:
        yield data
    except BaseException as error:
        failed = True
        raised = error
        if active and (
            isinstance(error, (asyncio.CancelledError, KeyboardInterrupt))
            or data.get("status") == "cancelled"
        ):
            try:
                client.lifecycle("cancelled", trace, span, parent, meta)
            except Exception:
                _count_error(client)
        raise
    finally:
        try:
            if active:
                raw = data.pop(SOURCE_KEY, None)
                data["duration_monotonic_ns"] = max(0, time.monotonic_ns() - tick)
                meta = _metadata(client, name, data)
                try:
                    budget = client.max_event_bytes // 2 - len(encoded(meta)) - 256
                    source = _source(
                        client, raw if isinstance(raw, dict) else None, raised, budget
                    )
                except Exception:
                    _count_error(client)
                    source = {}
                if source:
                    meta["source_data"] = source
                    if any("text" in v for v in source.values() if isinstance(v, dict)) or (
                        "text" in source.get("error", {}).get("message", {})
                    ):
                        meta["content_policy"] = "opt_in"
                client.completed(
                    trace,
                    span,
                    parent,
                    start,
                    now(),
                    meta,
                    error=failed,
                    # A step whose reply was not observed has no status, not success.
                    success=not failed and not data.get("reply_not_observed"),
                )
        except Exception:
            _count_error(client)
        finally:
            otel_context.detach(otel_token)
            if token is not None:
                try:
                    _context.reset(token)
                except Exception:
                    _count_error(client)
