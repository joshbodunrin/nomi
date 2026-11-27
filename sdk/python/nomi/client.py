"""Explicit asynchronous or synchronized journal delivery; no global providers."""

import asyncio
import contextvars
import hashlib
import http.client
import json
import logging
import os
import queue
import re
import sys
import threading
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from typing import Any

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceRequest,
    ExportTraceServiceResponse,
)
from opentelemetry.proto.trace.v1.trace_pb2 import Span, Status

from ._version import __version__
from .content import (
    _bounded_structure,
    captured_text,
    encoded,
    field,
    fields,
    redact,
    redact_structure,
)
from .endpoint import delivery_kind, parse as parse_endpoint
from .journal import Journal

_log = logging.getLogger("nomi")
_SPANS_NOTICE = "nomi: %d exports of the framework's spans to nomi failed; those spans are not in nomi."

_context: contextvars.ContextVar[Any] = contextvars.ContextVar(
    "inspector_operation", default=None
)


# One request stays below the receiver's 1 MiB body limit, leaving room for framing.
MAX_REQUEST_BYTES = 1_000_000
# The most of nomi's answer the client reads. A lifecycle batch is acknowledged event by
# event, about 67 bytes each: 69 KB for MAX_BATCH events (measured 2026-11-22). Above
# this the answer is not trusted and the attempt fails.
MAX_RESPONSE_BYTES = 256 * 1024
# How long close() waits for nomi to answer the attempt in flight: CLOSE_ANSWER_WAIT
# plus CLOSE_ANSWER_PER_MB for each MB the attempt sent, counted from close (or from the
# attempt, if it starts later), and never past the attempt's own request timeout. Not
# from the attempt's start alone: an attempt sent while the app's threads were busy
# can be old before nomi had a chance to answer. A healthy local nomi answered a default
# batch (256 events) in at most 97 ms, 1024 events in 135 ms, 1 MB of spans in 130 ms
# and a 1 MB lifecycle batch in 587 ms (durable write; 2026-11-22).
CLOSE_ANSWER_WAIT = 0.25
CLOSE_ANSWER_PER_MB = 1.0
# A remote endpoint (https to any host, plain http off loopback with
# allow_insecure_http, or any endpoint with remote=True: nomi on another machine behind
# a loopback address, such as an SSH tunnel) gets its own timing; loopback http keeps the values above and a
# new connection per attempt, exactly as before. Measured through nomi-testnet's delay
# and TLS proxies on one computer (docs/remote-timing.md):
# - close() waits at most REMOTE_CLOSE_ANSWER_WAIT (plus CLOSE_ANSWER_PER_MB for the
#   attempt it waits on), counted from close for every attempt, not per attempt: a new
#   https connection costs about 3 round trips before nomi answers;
# - the request timeout, when not set, is REMOTE_REQUEST_TIMEOUT;
# - one connection is kept between attempts while it has been idle less than
#   REMOTE_REUSE_IDLE seconds (the receiver closes idle connections after 10 s), which
#   saves the TCP and TLS handshakes. A kept connection found closed before any answer
#   is replaced once at once; the receiver gives identical bytes the same receipt.
REMOTE_CLOSE_ANSWER_WAIT = 1.0
REMOTE_REQUEST_TIMEOUT = 2.0
REMOTE_REUSE_IDLE = 5.0
# A batch nomi refuses with 429 during close (its request slots are busy: several
# processes closing at once) is sent again inside the wait close already had for that
# attempt (_answer_by), never past it: after Retry-After when that fits with
# CLOSE_RESEND_ANSWER left for the answer, else after CLOSE_RESEND_BACKOFF when that
# fits, else not at all (lost, and said, as before).
CLOSE_RESEND_BACKOFF = 0.05
CLOSE_RESEND_ANSWER = 0.05
# Matches the receiver's lifecycle batch limit.
MAX_BATCH = 1024
DEFAULT_MAX_QUEUE_BYTES = 16 * 1024 * 1024


def _nodes(value):
    if type(value) in (list, tuple):
        return 1 + sum(_nodes(item) for item in value)
    if type(value) is dict:
        return 1 + sum(2 + _nodes(item) for item in value.values())
    return 1


def _input_text_limit(max_event_bytes):
    """The text budget for a model call's input list recorded as its JSON text: one
    content field's share of an event (as `fields` gives it), less room for the
    captured-text wrapper."""
    budget = max(256, max_event_bytes // 2 - 512)
    per_field = max(64, min(4096, (budget // 2) // 4))
    return max(64, per_field - 256)


def _input_as_text(value, limit):
    """A model call's input list (the conversation so far: OpenAI Agents' Responses
    items or Chat Completions messages) as its JSON text, start and end kept like
    other captured text, for when the list itself is over a bound. A later turn of a
    conversation is then recorded in part rather than not at all. None for anything
    but a list, or when no text can be made."""
    if type(value) not in (list, tuple):
        return None
    text = captured_text(value, limit)
    return text if type(text.get("text")) is str else None


def _without_largest_content(metadata, limit):
    """An end event over the structure bound, without its largest captured content
    fields: the model, usage, status and timing are kept and each removed field is
    named in field_limits. An input list is first tried as its JSON text (one value
    in place of many). None if removing all content is not enough."""
    source = metadata.get("source_data")
    if not isinstance(source, dict):
        return None
    source = dict(source)
    limits = dict(metadata.get("field_limits") or {})
    tried_text = False
    while True:
        keys = [k for k in source if k not in ("redactions", "_additional_fields_omitted")]
        if not keys:
            return None
        # The prompt first (usually the largest, and repeated in the next call), then
        # the largest remaining field, so the reply is the last content to go.
        key = "input" if "input" in keys else max(keys, key=lambda k: _nodes(source[k]))
        if key == "input" and not tried_text:
            tried_text = True
            text = _input_as_text(source["input"], _input_text_limit(limit))
            if text is not None:
                size = len(encoded(source["input"]))
                source["input"] = text
                trial = {**metadata, "source_data": source}
                if text["state"] == "truncated":
                    limits["source_data.input"] = {
                        "state": "truncated",
                        "reason": "structure_budget",
                        "original_json_bytes": size,
                    }
                    trial["truncated"] = True
                if limits:
                    trial["field_limits"] = dict(limits)
                # Text escapes its quotes: the event must still fit as well as fit the bound.
                if _bounded_structure(trial, limit) and len(encoded(trial)) <= limit - 4096:
                    return trial
                limits.pop("source_data.input", None)
                continue
        del source[key]
        limits["source_data." + key] = {"state": "omitted", "reason": "structure_budget"}
        trial = {**metadata, "source_data": source, "field_limits": limits}
        if _bounded_structure(trial, limit):
            return trial


def now():
    return datetime.now(timezone.utc).isoformat()


def wire_id(value, size):
    return hashlib.sha256(value.encode()).digest()[:size].hex()


def nanos(value):
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    delta = dt - datetime(1970, 1, 1, tzinfo=timezone.utc)
    return (
        delta.days * 86400 + delta.seconds
    ) * 1_000_000_000 + delta.microseconds * 1000


_NAME = re.compile(r"[A-Za-z0-9_.:-]{1,128}")
# nomi's own group names; a run declaring them would be merged into those groups.
_RESERVED = ("unknown", "conflicting")


def run_identity(producer, project=None, agent=None, repository=None):
    """What every event says about whose run it is: the project (one codebase), the
    agent in it, and the repository's root commits. An unset or invalid project is
    left out (unknown); the agent defaults to the producer name, saying so."""
    out: dict[str, Any] = {}
    if project is not None and _NAME.fullmatch(str(project)) and str(project) not in _RESERVED:
        out["project"] = str(project)
    if agent is not None and _NAME.fullmatch(str(agent)) and str(agent) not in _RESERVED:
        out["agent"], out["agent_basis"] = str(agent), "declared"
    else:
        out["agent"], out["agent_basis"] = producer, "producer_name"
    repo: dict[str, Any] = repository if isinstance(repository, dict) else {}
    roots = repo.get("root_commits")
    if (
        isinstance(roots, list)
        and 0 < len(roots) <= 8
        and all(isinstance(r, str) and re.fullmatch(r"[0-9a-f]{7,64}", r) for r in roots)
        and repo.get("source") in ("git", "release_file", "environment")
    ):
        out["repository"] = {"root_commits": list(roots), "source": repo["source"]}
    elif repo and repo.get("state") == "unknown" and _NAME.fullmatch(str(repo.get("reason", ""))):
        out["repository"] = {"state": "unknown", "reason": str(repo["reason"])[:64]}
    else:
        out["repository"] = {"state": "unknown", "reason": "not_reported"}
    return out


def _tls_failure(exc):
    # A certificate the CA store does not trust, a name that does not match, or a
    # failed handshake: counted like an unreachable nomi, named as its own category.
    import ssl

    return isinstance(exc, ssl.SSLError)


def failure_category(exc):
    """The delivery failure category of an attempt that raised `exc` (the connection
    check, nomi.check, starts from the same one)."""
    return ("connection_refused" if isinstance(exc, ConnectionRefusedError)
            else "timeout" if isinstance(exc, TimeoutError)
            else "tls_error" if _tls_failure(exc)
            else "transport_error" if isinstance(exc, OSError)
            else "invalid_response")


class Client:
    @classmethod
    def from_home(cls, home, producer, **options):
        """Use explicit managed configuration; rotation still needs rotate_token=True."""
        from .config import managed_configuration

        config = managed_configuration(home)
        if options.get("delivery", "async") != "durable":
            config.pop("source")
        return cls(producer=producer, **config, **options)

    def __init__(
        self,
        endpoint,
        token,
        producer,
        *,
        capture_content=False,
        queue_size=4096,
        max_event_bytes=32768,
        batch_size=256,
        max_queue_bytes=None,
        retries=2,
        request_timeout=None,
        delivery="async",
        spool_directory=None,
        source=None,
        journal_bytes=16 * 1024 * 1024,
        journal_records=1024,
        recovery_batch=128,
        recover_tail=False,
        rotate_token=False,
        project=None,
        agent=None,
        repository=None,
        allow_insecure_http=False,
        remote=False,
    ):
        u = parse_endpoint(endpoint, allow_insecure_http)
        # remote=True: nomi is on another machine behind a loopback address (an SSH
        # tunnel); the endpoint gets the remote timing and nothing else changes.
        is_remote = delivery_kind(u, remote=remote) == "remote"
        if request_timeout is None:
            request_timeout = REMOTE_REQUEST_TIMEOUT if is_remote else 0.5
        if not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", producer):
            raise ValueError("invalid producer identity")
        if (
            not (32 <= len(token) <= 256)
            or not token.isascii()
            or any(ord(c) < 33 for c in token)
        ):
            raise ValueError("invalid write token")
        if not (
            1 <= queue_size <= 4096
            and 1024 <= max_event_bytes <= 32768
            and 1 <= batch_size <= MAX_BATCH
            and 0 <= retries <= 5
            and 0.01 <= request_timeout <= 2
        ):
            raise ValueError("invalid delivery bounds")
        if delivery not in ("async", "durable") or not 1 <= recovery_batch <= 128:
            raise ValueError(
                "delivery must be async/durable; recovery_batch must be 1–128"
            )
        if delivery == "durable" and (
            not spool_directory
            or not source
            or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", source)
        ):
            raise ValueError(
                "durable delivery requires explicit spool_directory and receiver source"
            )
        if delivery == "async" and (
            spool_directory or source or recover_tail or rotate_token
        ):
            raise ValueError("spool options require durable delivery")
        if max_queue_bytes is None:
            max_queue_bytes = max(
                max_event_bytes, min(queue_size * max_event_bytes, DEFAULT_MAX_QUEUE_BYTES)
            )
        if (
            type(max_queue_bytes) is not int
            or not max_event_bytes <= max_queue_bytes <= 134217728
        ):
            raise ValueError("invalid queue byte bound")
        self.max_queue_bytes = max_queue_bytes
        self._queued_bytes = 0
        self.delivery, self.recovery_batch = delivery, recovery_batch
        self._journal = None
        self._last_send = "retry"
        self._retry_delay = 0.05
        self._loss_pending = 0
        # An event taken from the queue that did not fit the current request.
        self._carry = None
        # Cleared when the receiver predates the lifecycle batch endpoint.
        self._lifecycle_batch = True
        # Async mode: events dropped or undelivered since this boot, and the total
        # last reported to the receiver. Reports carry the running total, so a
        # report that is itself lost is superseded by the next one.
        self._lost_total = 0
        self._lost_reported = 0
        # One log line per boot when the receiver refuses the write token.
        self._token_warned = False
        # Attempts that found nomi unreachable; close() stops waiting after one.
        self._unavailable = 0
        self._last_result = None
        # The delivery attempt now waiting for nomi's answer: (monotonic start, bytes).
        self._attempt = None
        self._abandoned_at_close = False
        # 429 at close: when close started waiting, the 429 answers seen, whether the
        # last attempt got one and its Retry-After, the deadline for resending the
        # batch it refused (None: no 429 during close), whether that was given up, and
        # counts for the tests and the measurement (not in diagnostics()).
        self._waiting_since = None
        self._busy = 0
        self._busy_last = False
        self._busy_retry_after = 0.0
        self._busy_resend_by = None
        self._busy_gave_up = False
        self._close_busy = dict(refused=0, resent=0, given_up=0)
        # Events in the batch the worker is delivering (sent at least once).
        self._sending = 0
        # Set once close() has counted what the worker still held as lost; the worker
        # then counts none of it again, whatever its attempt still in flight returns.
        self._counted_at_close = False
        self._lost_closing_reported = 0
        # Failed exports of a framework's OpenTelemetry spans to this nomi, whose own
        # failure lines are held back (otel_export); said in the one closing notice.
        self._span_failures = 0
        # Routes in this process whose telemetry reaches nomi in batches ("claude_code").
        self.batched_routes = set()
        self._span_failures_said = 0
        self.scheme, self.host, self.port, self.token = u.scheme, u.host, u.port, token
        self.insecure_http = u.insecure
        self.remote = is_remote
        self._close_wait = REMOTE_CLOSE_ANSWER_WAIT if is_remote else CLOSE_ANSWER_WAIT
        # Remote only: the connection kept for the next attempt and when it was last
        # answered (monotonic). Used by the worker alone.
        self._reuse_idle = REMOTE_REUSE_IDLE if is_remote else 0
        self._kept = None
        # Made on the worker's first https attempt (reading the CA store is not free),
        # then reused; certificate and host name checks are never switched off.
        self._tls = None
        self.producer, self.boot = producer, uuid.uuid4().hex
        self.identity = run_identity(producer, project, agent, repository)
        self.capture_content = capture_content
        self.max_event_bytes, self.batch_size = max_event_bytes, batch_size
        self.retries, self.request_timeout = retries, request_timeout
        self.pid = os.getpid()
        self._queue: queue.Queue[tuple[str, bytes]] = queue.Queue(queue_size)
        self._lock = threading.Lock()
        self._stop = threading.Event()
        self._closed = False
        self._sequence = 0
        self._transport = dict(last_delivery_attempt_at=None,
                               last_delivery_failure_at=None,
                               last_delivery_failure_category=None,
                               last_delivery_http_status=None,
                               last_delivery_success_at=None)
        self._counts = dict(
            enqueued=0,
            delivered=0,
            dropped=0,
            delivery_failed=0,
            callback_errors=0,
            retries=0,
            partial_rejected=0,
            high_water=0,
            synchronized=0,
            not_retained=0,
            loss_summaries=0,
            journal_errors=0,
            dropped_too_large=0,
        )
        if delivery == "durable":
            self._journal = Journal(
                spool_directory,
                dict(
                    endpoint=u.spool_identity,
                    source=source,
                    producer=producer,
                    credential_sha256=hashlib.sha256(token.encode()).hexdigest(),
                ),
                max_bytes=journal_bytes,
                max_records=journal_records,
                max_payload=max_event_bytes,
                recover_tail=recover_tail,
                rotate_token=rotate_token,
            )
        self._processor: Any = None
        if u.insecure:
            # Said once per client: the token crosses the network unencrypted, which
            # the person turned on by name (allow_insecure_http).
            _log.warning("%s", u.warning())
        self._worker = threading.Thread(
            target=self._work, name="inspector-export", daemon=True
        )
        self._worker.start()

    def count(self, name, amount=1):
        if os.getpid() != self.pid:
            return
        with self._lock:
            self._counts[name] += amount
            if self._journal and name in ("dropped", "callback_errors"):
                self._counts["not_retained"] += amount
                self._loss_pending += amount
            if not self._journal and name in ("dropped", "delivery_failed"):
                self._lost_total += amount

    def diagnostics(self):
        if os.getpid() != self.pid:
            return {"fork_invalid": True, "client_durable": False}
        with self._lock:
            return {
                **self._counts,
                **self._transport,
                "queued": self._queue.qsize(),
                "queued_bytes": self._queued_bytes,
                "max_queue_bytes": self.max_queue_bytes,
                "client_durable": self._journal is not None,
                "lost_since_boot": self._lost_total,
                "producer": self.producer,
                "current_boot": self.boot,
                "journal": self._journal.status() if self._journal else None,
                "closed": self._closed,
                "worker_alive": self._worker.is_alive(),
            }

    def _enqueue(self, kind, payload):
        if os.getpid() != self.pid:
            return
        with self._lock:
            if self._journal:
                if kind == "traces":
                    request = ExportTraceServiceRequest()
                    scope = request.resource_spans.add().scope_spans.add()
                    scope.scope.name = "agent-inspector.experimental"
                    scope.scope.version = __version__
                    scope.spans.add().ParseFromString(payload)
                    payload = request.SerializeToString()
                if not self._closed and self._journal.append(kind, payload):
                    self._counts["enqueued"] += 1
                    self._counts["synchronized"] += 1
                    return True
                self._counts["dropped"] += 1
                self._counts["not_retained"] += 1
                self._loss_pending += 1
                return False
            if (
                self._closed
                or len(payload) > self.max_event_bytes
                or self._queued_bytes + len(payload) > self.max_queue_bytes
            ):
                self._counts["dropped"] += 1
                self._lost_total += 1
                return False
            try:
                self._queue.put_nowait((kind, payload))
                self._queued_bytes += len(payload)
                self._counts["enqueued"] += 1
                self._counts["high_water"] = max(
                    self._counts["high_water"], self._queue.qsize()
                )
                return True
            except queue.Full:
                self._counts["dropped"] += 1
                self._lost_total += 1
                return False

    def metadata(self, data, framework="openai-agents/2"):
        # Allowlisted metadata only. Unknown fields are content unless opted in.
        # `framework` names the adapter's wire mapping (not a package version).
        safe = {
            k: v
            for k, v in data.items()
            if k
            in (
                "type",
                "name",
                "model",
                "usage",
                "response_id",
                "from_agent",
                "to_agent",
                "provider_trace_id",
                "provider_span_id",
                "provider_parent_id",
                "group_id",
                "workflow_name",
                "explanation_capture",
                "session",
                "trigger",
                "agent_name",
                "action_relationships",
                "run_context",
                "logical_action",
                "external_ids",
                "run_relationships",
                # Framework adapter facts (openai-agents/2).
                "provider",
                # Where an OpenAI-format client sent the request, when not api.openai.com.
                "provider_endpoint",
                # A model reply whose end was not observed, or that ended without the
                # facts a reply normally carries; each names what is missing.
                "reply_not_observed",
                "reply_ended_without",
                "provider_span_type",
                "requested_model",
                "requested_max_output_tokens",
                "requested_max_output_tokens_source",
                "status",
                "tool_call_id",
                "tool_call_id_basis",
                "tool_call_id_candidates",
                "code_location",
                "code_location_unavailable",
                # LangChain / LangGraph adapter facts (langchain/1).
                "step",
                "graph_step",
                "graph_task",
                "deferred",
                "usage_state",
                # Why a model call's stop reason is unknown on this route.
                "stop_reason_unavailable",
                # Usage names an app passed that nomi does not read as token counters.
                "usage_keys_not_read",
                "run_type",
                "rejected_by_framework",
                # The provider client's attempts for one model call, or why unknown.
                "provider_attempts",
                "provider_attempts_basis",
                "provider_attempts_unavailable",
                # Claude Agent SDK adapter facts (claude-agent-sdk/1).
                "tool_qualified_name",
                "mcp_server",
                "subagent_id",
                "subagent_type",
            )
        }
        if not self.capture_content and isinstance(safe.get("trigger"), dict):
            safe["trigger"] = {
                k: v for k, v in safe["trigger"].items() if k != "excerpt"
            }
        safe["content_policy"] = "opt_in" if self.capture_content else "metadata_only"
        safe["client_durable"] = self._journal is not None
        safe["sampling"] = "no_inspector_sampling; upstream_unknown"
        # Wire mapping version, not the installed package version.
        safe["framework"] = "manual/1" if data.get("type") == "manual" else framework
        # Reserve half an entry for envelope/protobuf overhead. Bound source fields
        # separately so a huge tool output cannot erase IDs, usage or a small input.
        budget = max(256, self.max_event_bytes // 2 - 512)
        safe, limits = fields(safe, budget // 2)
        if self.capture_content:
            # An input list over one field's size bound is kept as its JSON text, start
            # and end, rather than left out whole (see _input_as_text).
            content = data
            input_limit = None
            if type(data.get("input")) in (list, tuple):
                limit = _input_text_limit(self.max_event_bytes)
                try:
                    size = (
                        len(encoded(data["input"]))
                        if _bounded_structure(data["input"], self.max_event_bytes)
                        else -1
                    )
                except Exception:
                    size = -1
                text = _input_as_text(data["input"], limit) if size > limit + 256 else None
                if text is not None:
                    content = {**data, "input": text}
                    if text["state"] == "truncated":
                        input_limit = {
                            "state": "truncated",
                            "reason": "field_budget",
                            "original_json_bytes": size,
                        }
            source, source_limits = fields(content, budget // 2)
            if input_limit is not None and "input" not in source_limits:
                source_limits["input"] = input_limit
            # Content from framework adapters is masked like manual observations.
            source, redactions = redact_structure(source)
            if redactions:
                source["redactions"] = redactions
            safe["source_data"] = source
            limits.update({"source_data." + k: v for k, v in source_limits.items()})
        else:
            safe["omitted"] = "inputs_outputs_error_details_and_unknown_fields"
        if limits:
            safe["field_limits"] = limits
            safe["truncated"] = any(v["state"] == "truncated" for v in limits.values())
        return safe

    def _explanation(
        self,
        trace,
        span,
        parent,
        details,
        text,
        *,
        allowed=True,
        capture_sensitive=None,
    ):
        """Internal wire emission; one bounded text block per observation."""
        try:
            capture = (
                self.capture_content if capture_sensitive is None else capture_sensitive
            )
            details = dict(details)
            details.update(
                explanation_version=1,
                content_policy="context_opt_in"
                if capture_sensitive
                else "opt_in"
                if capture
                else "metadata_only",
            )
            if not capture or not allowed:
                details["content"] = {
                    "state": "omitted",
                    "reason": "inspector_policy"
                    if not capture
                    else "application_policy",
                }
            else:
                masked, redactions = redact(text) if isinstance(text, str) else (text, 0)
                retained, info = field(masked, max(64, self.max_event_bytes // 2 - 1024))
                if redactions:
                    info = {**info, "redactions": redactions}
                details["content"] = {**info, "text": retained}
            # Never silently drop just because identity/relationship metadata is large.
            if (
                not _bounded_structure(details, self.max_event_bytes)
                or len(encoded(details)) > self.max_event_bytes - 512
            ):
                self.count("dropped")
                return
            self.lifecycle("explanation", trace, span, parent, details)
        except Exception:
            self.count("callback_errors")

    def explain(
        self,
        category,
        text,
        *,
        trace_id=None,
        span_id=None,
        source_time=None,
        action_ids=(),
        content_allowed=True,
        capture_sensitive=None,
        decision_kind=None,
    ):
        """Emit an application-authored plan/decision, never provider reasoning.

        Uses the current manual operation or explicitly supplied wire scope. Each
        invocation is a new event, even if its text repeats. Relationships are
        caller assertions, not inferred execution/cause. No runner state is read.
        """
        if category not in ("developer_plan", "developer_decision"):
            raise ValueError("category must be developer_plan or developer_decision")
        current = _context.get()
        if trace_id is None and span_id is None and current and current[0] is self:
            trace_id, span_id = current[1:]
        if (
            not isinstance(trace_id, str)
            or not re.fullmatch(r"[0-9a-f]{32}", trace_id)
            or int(trace_id, 16) == 0
        ):
            raise ValueError(
                "explicit wire trace_id or current manual operation required"
            )
        if (
            not isinstance(span_id, str)
            or not re.fullmatch(r"[0-9a-f]{16}", span_id)
            or int(span_id, 16) == 0
        ):
            raise ValueError(
                "explicit wire span_id or current manual operation required"
            )
        if (
            not isinstance(text, str)
            or len(action_ids) > 16
            or any(not isinstance(x, str) or not 1 <= len(x) <= 128 for x in action_ids)
        ):
            raise ValueError(
                "text must be a string; at most 16 action identifiers of 128 characters"
            )
        if source_time is not None:
            nanos(
                source_time
            )  # validate caller-supplied timestamp without substituting now
        identifier = uuid.uuid4().hex
        self._explanation(
            trace_id,
            span_id,
            "",
            {
                "explanation_id": identifier,
                "category": category,
                **(
                    {"decision_kind": decision_kind}
                    if decision_kind in ("result", "issue")
                    else {}
                ),
                "origin": "application_provided",
                "source_surface": "Inspector.explain",
                "source_time": None
                if source_time is None
                else {
                    "value": source_time,
                    "scope": "application_event",
                    "format": "RFC3339",
                },
                "action_relationships": [
                    {"kind": "application_declared", "action_id": x} for x in action_ids
                ],
            },
            text,
            allowed=content_allowed,
            capture_sensitive=capture_sensitive,
        )
        return identifier

    def lifecycle(self, kind, trace, span, parent="", metadata=None, timestamp=None):
        if os.getpid() != self.pid:
            return
        try:
            with self._lock:
                self._sequence += 1
                seq = str(self._sequence)
            data = dict(
                version=1,
                producer=self.producer,
                boot=self.boot,
                event_id=seq,
                sequence=seq,
                kind=kind,
                trace_id=trace,
                span_id=span,
                parent_span_id=parent,
                time=timestamp or now(),
                metadata=metadata or {},
                sdk_version=__version__,
                **self.identity,
            )
            if not _bounded_structure(data, self.max_event_bytes):
                self.count("dropped")
                return False
            accepted = self._enqueue_counted(
                "lifecycle", json.dumps(data, separators=(",", ":")).encode()
            )
            if accepted and kind != "producer":
                with self._lock:
                    lost = self._loss_pending
                    self._loss_pending = 0
                    report = None
                    if not self._journal and self._lost_total > self._lost_reported:
                        report = self._lost_reported = self._lost_total
                if report is not None and self.lifecycle(
                    "producer",
                    trace,
                    span,
                    metadata={
                        "coverage_loss": {
                            "lost_since_boot": report,
                            "scope": "producer_boot",
                            "accounting": "best_effort",
                            "basis": "async_dropped_or_undelivered",
                        },
                        "client_durable": False,
                    },
                ):
                    self.count("loss_summaries")
                if lost:
                    summary_accepted = self.lifecycle(
                        "producer",
                        trace,
                        span,
                        metadata={
                            "coverage_loss": {
                                "not_retained": lost,
                                "scope": "producer_boot",
                                "accounting": "best_effort",
                            },
                            "client_durable": True,
                        },
                    )
                    if summary_accepted:
                        self.count("loss_summaries")
                    else:
                        with self._lock:
                            self._loss_pending += lost
            return accepted
        except Exception:
            self.count("callback_errors")

    def completed(
        self, trace, span, parent, start, end, metadata, error=False, success=False
    ):
        try:
            if not _bounded_structure(metadata, self.max_event_bytes):
                metadata = _without_largest_content(metadata, self.max_event_bytes)
            if metadata is None:
                self.count("dropped")
                with self._lock:
                    self._counts["dropped_too_large"] += 1
                return
            s = Span(
                trace_id=bytes.fromhex(trace),
                span_id=bytes.fromhex(span),
                parent_span_id=bytes.fromhex(parent),
                name=str(metadata.get("type", "operation")),
                start_time_unix_nano=nanos(start),
                end_time_unix_nano=nanos(end),
            )
            s.status.code = (
                Status.STATUS_CODE_ERROR
                if error
                else (Status.STATUS_CODE_OK if success else Status.STATUS_CODE_UNSET)
            )
            for key, value in {
                "inspector.source_json": json.dumps(metadata, separators=(",", ":")),
                "inspector.producer": self.producer,
                "inspector.boot": self.boot,
                "inspector.sdk_version": __version__,
                **self._identity_attributes(),
            }.items():
                a = s.attributes.add(key=key)
                a.value.string_value = value
            self._enqueue_counted("traces", s.SerializeToString())
        except Exception:
            self.count("callback_errors")

    def _enqueue_counted(self, kind, payload):
        """Queue one event; one that could not be queued (a fault in nomi itself) is lost
        like an undelivered one, so the closing notice and loss reports count it."""
        try:
            return self._enqueue(kind, payload)
        except Exception:
            self.count("dropped")
            with self._lock:
                if not self._transport["last_delivery_failure_category"]:
                    self._transport["last_delivery_failure_category"] = "nomi_internal_error"
            return False

    def _identity_attributes(self):
        out = {"inspector.agent": self.identity["agent"], "inspector.agent_basis": self.identity["agent_basis"],
               "inspector.repository_json": json.dumps(self.identity["repository"], separators=(",", ":"))}
        if "project" in self.identity:
            out["inspector.project"] = self.identity["project"]
        return out

    def _transport_result(self, category, status=None):
        # Fixed-size state only. Never retain payloads, exception text or bodies.
        with self._lock:
            self._last_result = category
            self._transport["last_delivery_http_status"] = status
            if category == "accepted":
                self._transport["last_delivery_success_at"] = now()
            else:
                self._transport["last_delivery_failure_at"] = now()
                self._transport["last_delivery_failure_category"] = category

    def _connection(self):
        """The connection for one attempt and whether it was kept from an earlier one.
        Loopback: a new connection for every attempt. Remote: the kept connection while
        it has been idle less than REMOTE_REUSE_IDLE, else a new one (over https a new
        TCP connection and TLS handshake). Proxy settings (HTTPS_PROXY) are not used,
        for either scheme."""
        kept, self._kept = self._kept, None
        if kept is not None:
            connection, answered = kept
            if time.monotonic() - answered < self._reuse_idle and connection.sock is not None:
                return connection, True
            connection.close()
        return self._new_connection(), False

    def _timing(self):
        """The delivery timing this client uses (for the tests and the wire-parity
        test, which compares it with the TypeScript client's)."""
        return dict(remote=self.remote, request_timeout=float(self.request_timeout),
                    close_wait=float(self._close_wait), reuse_idle=float(self._reuse_idle))

    def _drop_kept(self):
        kept, self._kept = self._kept, None
        if kept is not None:
            kept[0].close()

    def _new_connection(self):
        if self.scheme != "https":
            return http.client.HTTPConnection(
                self.host, self.port, timeout=self.request_timeout
            )
        if self._tls is None:
            import ssl

            # The system's CA store, or SSL_CERT_FILE / SSL_CERT_DIR when set.
            self._tls = ssl.create_default_context()
        return http.client.HTTPSConnection(
            self.host, self.port, timeout=self.request_timeout, context=self._tls
        )

    def _send(self, kind, payload):
        self._last_send = "retry"
        self._retry_delay = 0.05
        path = {
            "traces": "/v1/traces",
            "lifecycle": "/inspector/v1/lifecycle",
            "lifecycle_batch": "/inspector/v1/lifecycle/batch",
        }[kind]
        for attempt in range(self.retries + 1):
            self._last_send = "retry"
            if self._stop.is_set():
                return False
            connection, reused = self._connection()
            with self._lock:
                self._transport["last_delivery_attempt_at"] = now()
            status = None
            retry = True
            retry_after = 0.0
            response = None
            self._busy_last = False
            # The answer was read whole: the connection may serve the next attempt.
            answered = False
            try:
                self._attempt = (time.monotonic(), len(payload))
                headers = {
                    "Authorization": "Bearer " + self.token,
                    "Content-Type": "application/x-protobuf"
                    if kind == "traces"
                    else "application/json",
                }
                if self._journal is not None:
                    # The spooled copy is deleted on this answer, so ask the receiver
                    # to have the request on disk before it answers.
                    headers["Nomi-Sync"] = "required"
                try:
                    connection.request("POST", path, payload, headers)
                    response = connection.getresponse()
                except (ConnectionResetError, BrokenPipeError, http.client.BadStatusLine):
                    if not reused or self._stop.is_set():
                        raise
                    # The kept connection was closed by nomi (or on the way) before
                    # any answer: once, at once, on a new connection.
                    connection.close()
                    connection, reused = self._new_connection(), False
                    self._attempt = (time.monotonic(), len(payload))
                    connection.request("POST", path, payload, headers)
                    response = connection.getresponse()
                status = response.status
                if (
                    status == 200
                    and self._journal is not None
                    and response.getheader("Nomi-Synced-To-Disk") == "false"
                ):
                    # Answered before its sync: keep the spooled copy and send again.
                    # A receiver that predates this header synced before every answer.
                    response.read(MAX_RESPONSE_BYTES + 1)
                    answered = True
                    self._transport_result("not_synced_to_disk", status)
                    self._last_send = "unavailable"
                    if attempt == self.retries:
                        break
                    self.count("retries")
                    if self._pause(0.05 * (2**attempt)):
                        break
                    continue
                body = response.read(MAX_RESPONSE_BYTES + 1)
                answered = True
                if len(body) > MAX_RESPONSE_BYTES:
                    self._transport_result("response_too_large", status)
                    return False
                if response.status == 200:
                    if kind == "traces":
                        ack = ExportTraceServiceResponse.FromString(body)
                        self.count(
                            "partial_rejected", ack.partial_success.rejected_spans
                        )
                        if (
                            ack.partial_success.rejected_spans
                            or ack.partial_success.error_message
                        ):
                            self._transport_result("partial_rejection", status)
                            self._last_send = "partial"
                            return True
                    else:
                        if json.loads(body).get("durable") is not True:
                            self._transport_result("invalid_acknowledgement", status)
                            return False
                    self._transport_result("accepted", status)
                    self._last_send = "accepted"
                    return True
                self._transport_result("http_rejection", status)
                if status == 429:
                    self._note_busy()
                if status in (401, 403) and not self._token_warned:
                    self._token_warned = True
                    _log.warning(
                        "nomi: the receiver rejected the write token (HTTP %d); "
                        "nothing from this process is being recorded. Check the token file "
                        "belongs to this nomi home.", status)
                retry = response.status in (429, 502, 503, 504)
                self._last_send = "unavailable" if retry else "rejected"
                if retry or (self.remote and 500 <= response.status < 600):
                    # Remote: any 5xx stops close's wait, as a refused connection does
                    # (a healthy receiver never answers 500). Loopback: retryable only.
                    self._unavailable += 1
                header = response.getheader("Retry-After")
                if retry and header:
                    from email.utils import parsedate_to_datetime

                    try:
                        retry_after = (
                            float(header)
                            if header.isdigit()
                            else max(
                                0.0,
                                parsedate_to_datetime(header).timestamp() - time.time(),
                            )
                        )
                    except (ValueError, TypeError, OverflowError):
                        retry_after = 0.0
                    if status == 429:
                        self._busy_retry_after = retry_after
                    self._retry_delay = max(0.05, retry_after)
                    # Do not retry earlier than requested.
                    if retry_after > 5:
                        # The worker pauses until the requested time (durable mode
                        # keeps the journal, async mode holds the batch); the wait
                        # is interruptible.
                        self._retry_delay = retry_after
                        return False
            except Exception as exc:
                self._transport_result(failure_category(exc), status)
                if isinstance(exc, OSError):
                    # nomi is not reachable right now; async delivery holds the batch.
                    self._last_send = "unavailable"
                    self._unavailable += 1
            finally:
                self._attempt = None
                if (
                    self._reuse_idle
                    and answered
                    and response.isclosed()
                    and not response.will_close
                    and connection.sock is not None
                    and not self._stop.is_set()
                ):
                    self._kept = (connection, time.monotonic())
                else:
                    connection.close()
            if not retry or attempt == self.retries:
                break
            self.count("retries")
            if self._pause(max(retry_after, 0.05 * (2**attempt))):
                break
        return False

    def _note_busy(self):
        """nomi answered 429 (its request slots are busy). During close, the batch
        is sent again within the wait close already had for this attempt."""
        self._busy += 1
        self._busy_last = True
        self._busy_retry_after = 0.0
        if self._closed and self._waiting_since is not None and self._attempt is not None:
            self._close_busy["refused"] += 1
            if self._busy_resend_by is None:
                # Never later than close would have waited for this attempt's answer.
                self._busy_resend_by = self._answer_by(self._attempt, self._waiting_since)

    def _close_resend_wait(self):
        """Closing, after a 429: seconds to wait before sending the batch again, or
        None when no resend fits in the wait left."""
        remaining = self._busy_resend_by - time.monotonic()
        for wait in (self._busy_retry_after, CLOSE_RESEND_BACKOFF):
            if wait + CLOSE_RESEND_ANSWER <= remaining:
                return wait
        return None

    def _durable_work(self):
        assert self._journal is not None
        failures = 0
        try:
            while not self._stop.is_set():
                progressed = False
                delay = 0.05
                items, names = [], set()
                for _ in range(self.recovery_batch):
                    item = self._journal.next()
                    if item is None or item[0] in names:
                        break
                    names.add(item[0])
                    items.append(item)
                for kind, group in self._requests(
                    [(kind, payload, name) for name, (kind, payload) in items]
                ):
                    if self._stop.is_set():
                        break
                    sent = self._send_group(kind, [p for p, _ in group])
                    group_names = [n for _, n in group]
                    for count, result in sent:
                        done, group_names = group_names[:count], group_names[count:]
                        if result in ("accepted", "rejected", "partial"):
                            ok = self._journal.finish_many(
                                done,
                                "partial" if result == "partial" else result == "accepted",
                            )
                            self.count(
                                "delivered"
                                if result == "accepted" and ok
                                else "delivery_failed",
                                count,
                            )
                            progressed = True
                            failures = 0
                        else:
                            self.count("delivery_failed", count)
                            failures = min(7, failures + 1)
                            delay = max(self._retry_delay, min(5.0, 0.05 * 2**failures))
                    if delay > 0.05:
                        break
                if not progressed or delay > 0.05:
                    self._stop.wait(delay)
        except Exception:
            self.count("journal_errors")
            self._journal.poisoned = True
        finally:
            self._drop_kept()
            # Keep ownership until the worker has finished using the spool.
            self._journal.close()

    @staticmethod
    def _requests(items):
        """Group (kind, payload, tag) items into requests of one kind within MAX_REQUEST_BYTES."""
        groups = []
        for kind in ("traces", "lifecycle"):
            current, size = [], 0
            for k, payload, tag in items:
                if k != kind:
                    continue
                if current and size + len(payload) > MAX_REQUEST_BYTES:
                    groups.append((kind, current))
                    current, size = [], 0
                current.append((payload, tag))
                size += len(payload)
            if current:
                groups.append((kind, current))
        return groups

    def _send_group(self, kind, payloads):
        """Durable mode: send payloads in one request; returns [(count, result)]."""
        if kind == "traces":
            # Serialized ExportTraceServiceRequests concatenate into one valid request.
            self._send("traces", b"".join(payloads))
            return [(len(payloads), self._last_send)]
        if len(payloads) > 1 and self._lifecycle_batch:
            self._send("lifecycle_batch", self._batch_body(payloads))
            if self._last_send != "rejected" or self._transport["last_delivery_http_status"] != 404:
                return [(len(payloads), self._last_send)]
            self._lifecycle_batch = False
        results = []
        for payload in payloads:
            self._send("lifecycle", payload)
            results.append((1, self._last_send))
            if self._last_send not in ("accepted", "rejected", "partial"):
                results.append((len(payloads) - len(results), self._last_send))
                break
        return results

    @staticmethod
    def _batch_body(events):
        # Each event keeps its exact bytes, so its receipt matches a single send.
        return b'{"version":1,"events":[' + b",".join(events) + b"]}"

    def _next_batch(self):
        """Take queued events for one delivery round, within batch_size and MAX_REQUEST_BYTES."""
        if self._carry is not None:
            first, self._carry = self._carry, None
        else:
            try:
                first = self._queue.get(timeout=0.05)
            except queue.Empty:
                return None
        items, size = [first], len(first[1])
        while len(items) < self.batch_size:
            try:
                item = self._queue.get_nowait()
            except queue.Empty:
                break
            if size + len(item[1]) > MAX_REQUEST_BYTES:
                self._carry = item
                break
            items.append(item)
            size += len(item[1])
        return items

    def _work(self):
        if self._journal:
            self._durable_work()
            return
        while not self._stop.is_set() and not self._busy_gave_up:
            items = self._next_batch()
            if items is None:
                continue
            spans = [p for k, p in items if k == "traces"]
            events = [p for k, p in items if k == "lifecycle"]
            self._sending = len(items)
            results = []
            if spans:
                request = ExportTraceServiceRequest()
                scope = request.resource_spans.add().scope_spans.add()
                scope.scope.name = "agent-inspector.experimental"
                scope.scope.version = __version__
                for payload in spans:
                    scope.spans.add().ParseFromString(payload)
                results.append(
                    (len(spans), self._deliver("traces", request.SerializeToString()))
                )
            if events:
                results.extend(self._deliver_lifecycle(events))
            if not self._counted_at_close:
                for count, ok in results:
                    self.count("delivered" if ok else "delivery_failed", count)
            self._sending = 0
            with self._lock:
                self._queued_bytes -= sum(len(p) for _, p in items)
            for _ in items:
                self._queue.task_done()
        self._drop_kept()
        # Stopped: whatever is still queued will not be sent, so it counts as lost.
        leftover = [self._carry] if self._carry is not None else []
        self._carry = None
        while True:
            try:
                leftover.append(self._queue.get_nowait())
            except queue.Empty:
                break
        for _, payload in leftover:
            if not self._counted_at_close:
                self.count("delivery_failed")
            with self._lock:
                self._queued_bytes -= len(payload)
            self._queue.task_done()

    def _deliver_lifecycle(self, events):
        if len(events) > 1 and self._lifecycle_batch:
            ok = self._deliver("lifecycle_batch", self._batch_body(events))
            if ok or self._transport["last_delivery_http_status"] != 404:
                return [(len(events), ok)]
            # Older receiver without the batch endpoint: send one at a time from now on.
            self._lifecycle_batch = False
        return [(1, self._deliver("lifecycle", e)) for e in events]

    def _deliver(self, kind, payload):
        # Async delivery: while nomi is unreachable (refused, timed out, or
        # 429/502/503/504), hold this batch and retry, backing off 0.5s to 5s. New
        # events keep queuing within the existing count and byte bounds; events that
        # do not fit are dropped and counted as lost when they arrive. The agent's
        # threads never wait on this: only the export worker does.
        delay = 0.5
        if self._busy_gave_up:
            # Close gave up on a batch nomi refused with 429: the rest of this round
            # (spans before events) is not sent either, so close holds no longer.
            return False
        try:
            while True:
                if self._send(kind, payload):
                    return True
                if self._last_send != "unavailable" or self._stop.is_set():
                    return False
                if self._pause(max(delay, self._retry_delay)):
                    return False
                delay = min(5.0, delay * 2)
        finally:
            # A resend deadline belongs to the batch nomi refused.
            self._busy_resend_by = None

    def _pause(self, seconds):
        """Wait between attempts; True when stopped. Once closing, retry at once."""
        end = time.monotonic() + seconds
        while True:
            if self._closed and self._busy_last and self._busy_resend_by is not None:
                # Refused with 429 during close: again only inside close's wait.
                wait = self._close_resend_wait()
                if wait is None:
                    self._busy_gave_up = True
                    self._close_busy["given_up"] += 1
                    return True
                if self._stop.wait(wait):
                    return True
                self._close_busy["resent"] += 1
                return False
            if self._closed:
                return self._stop.wait(0.05)
            remaining = end - time.monotonic()
            if remaining <= 0:
                return False
            if self._stop.wait(min(0.05, remaining)):
                return True

    def flush(self, timeout=5, *, until_unreachable=False):
        """Wait for queued events to be delivered, at most `timeout` seconds.

        With `until_unreachable` (used by close), async delivery also stops waiting as
        soon as one attempt made after the call finds nomi unreachable, at once when the
        last attempt timed out (nomi accepts and never answers), and when the attempt in
        flight has gone unanswered longer than a healthy nomi needs for its size
        (_answer_wait): the agent's exit is not held for the whole timeout, and what is
        left counts as lost.
        """
        if os.getpid() != self.pid:
            return False
        if not 0 <= timeout <= 300:
            raise ValueError("flush timeout must be between 0 and 300 seconds")
        deadline = time.monotonic() + timeout
        if self._journal:
            while True:
                state = self._journal.status()
                if not state["pending"]:
                    return not (
                        state["rejected"]
                        or state["uncertain"]
                        or state["partial"]
                        or state["poisoned"]
                        or self._counts["dropped"]
                        or self._counts["callback_errors"]
                        or self._counts["journal_errors"]
                    )
                if (
                    state["poisoned"]
                    or not self._worker.is_alive()
                    or time.monotonic() >= deadline
                ):
                    return False
                time.sleep(0.005)
        unreachable = self._unavailable
        busy = self._busy
        waiting_since = time.monotonic()
        if until_unreachable:
            self._waiting_since = waiting_since
        if until_unreachable and self._queue.unfinished_tasks and self._abandoned_at_close:
            # An earlier close stopped waiting for nomi's answer (an atexit close after
            # the app's own): what it left is already lost.
            return False
        if until_unreachable and self._queue.unfinished_tasks and self._last_result == "timeout":
            # The last attempt waited out its timeout: nomi accepts and never answers.
            # Another attempt would hold the agent's exit for a full request timeout.
            return False
        while self._queue.unfinished_tasks:
            if time.monotonic() >= deadline:
                if until_unreachable and self.remote and self._attempt is not None:
                    # Remote: close's own limit (1 s at exit for from_env) can end before
                    # its 1 s wait does; the attempt in flight is just as unanswered.
                    self._abandoned_at_close = True
                return False
            if until_unreachable and (
                self._busy_gave_up or self._unavailable - unreachable > self._busy - busy
            ):
                # Unreachable, or a batch refused with 429 that no resend fits.
                return False
            # Refused with 429 only: the worker sends it again, within the wait close
            # already had for the refused attempt.
            resend_by = self._busy_resend_by if until_unreachable else None
            if resend_by is not None and time.monotonic() >= resend_by:
                if self._attempt is not None:
                    self._abandoned_at_close = True
                return False
            attempt = self._attempt
            if until_unreachable and attempt is not None and time.monotonic() >= self._answer_by(attempt, waiting_since):
                # nomi has not answered this attempt in the time a healthy nomi needs.
                self._abandoned_at_close = True
                return False
            time.sleep(0.005)
        # A batch refused with 429 that no resend fitted was given up, not emptied.
        return not (until_unreachable and self._busy_gave_up)

    def _answer_by(self, attempt, waiting_since):
        """When close() stops waiting for `attempt` (start, bytes) to be answered."""
        started, size = attempt
        wait = self._close_wait + CLOSE_ANSWER_PER_MB * size / 1_000_000
        # Loopback: from close, or from the attempt if it starts later. Remote: from
        # close for every attempt, so one wait bounds the whole of close's hold.
        since = waiting_since if self.remote else max(started, waiting_since)
        return min(since + wait, started + self.request_timeout)

    async def aflush(self, timeout=5):
        return await asyncio.to_thread(self.flush, timeout)

    def close(self, timeout=5):
        if os.getpid() != self.pid:
            return False
        if not 0 <= timeout <= 300:
            raise ValueError("close timeout must be between 0 and 300 seconds")
        with self._lock:
            self._closed = True
        if self._processor:
            self._processor.enabled = False
        deadline = time.monotonic() + max(0, timeout)
        flushed = self.flush(timeout, until_unreachable=True)
        self._stop.set()
        # A worker still waiting on a nomi that never answers is not waited for (it is
        # a daemon thread); what it holds counts as lost below.
        hanging = not self._journal and (self._last_result == "timeout" or self._abandoned_at_close)
        self._worker.join(0 if hanging else max(0, deadline - time.monotonic()))
        report = False
        if not self._journal:
            # Events still held by a worker that has not stopped yet are lost too, and
            # counted so (the worker counts none of them again).
            held = self._queue.unfinished_tasks if self._worker.is_alive() else 0
            sent = min(self._sending, held)
            if held and not self._counted_at_close:
                self._counted_at_close = True
                self.count("delivery_failed", held)
            with self._lock:
                lost, category = self._lost_total, self._transport["last_delivery_failure_category"]
                abandoned = bool(self._abandoned_at_close and held)
                if abandoned:
                    category = "no answer within close's wait"
                # A status belongs to the last failure; without one, the last HTTP
                # status seen was a success and says nothing about the loss. The
                # attempt close gave up on had no answer, so no status is its.
                status = self._transport["last_delivery_http_status"] if category and not abandoned else None
                too_large = self._counts["dropped_too_large"]
                report, self._lost_closing_reported = lost > self._lost_closing_reported, lost
        with self._lock:
            spans = self._span_failures - self._span_failures_said
            self._span_failures_said = self._span_failures
        if report:
            if too_large and too_large >= lost:
                reason = f"{too_large} too large to send"
            elif too_large:
                reason = (f"{too_large} too large to send; last delivery failure: "
                          f"{category or 'unknown'}{f', HTTP {status}' if status else ''}")
            else:
                reason = f"last failure: {category or 'unknown'}{f', HTTP {status}' if status else ''}"
            if not sent:
                where = "they are not in nomi"
            elif sent >= lost:
                where = "they were sent and nomi may or may not have stored them"
            else:
                where = (f"the {sent} in the attempt nomi did not answer may or may not be stored "
                         f"there, the other {lost - sent} are not in nomi")
            _log.warning(
                "nomi: %d events from this process were not delivered "
                "(%s)%s; %s.", lost, reason,
                f", and {spans} exports of the framework's spans failed" if spans else "", where)
        elif spans:
            _log.warning(_SPANS_NOTICE, spans)
        return flushed and (not self._journal or not self._worker.is_alive())

    def with_batched(self, meta, mine):
        """A root scope's start metadata, naming the routes in this process whose
        telemetry reaches nomi in batches after the fact (Claude Code's exporters, a
        framework's OpenTelemetry span exporter). The start event arrives at once, so a
        run whose process ended before the batches were sent can say model calls may
        be missing even when nothing else of it arrived."""
        if mine is not None:
            return meta
        try:
            from . import otel_export

            routes = set(self.batched_routes)
            claude = sys.modules.get("nomi.integrations.claude_agent_sdk")
            if claude is not None and claude.exports_to(self, os.environ):
                routes.add("claude_code")
            if otel_export.sends_to(self):
                routes.add("opentelemetry_spans")
            return {**meta, "batched_telemetry": sorted(routes)} if routes else meta
        except Exception:
            return meta

    def span_export_failed(self):
        """A framework's span export to this nomi failed; its own log line was held back.

        Counted for the closing notice. After close (a framework flushing its spans
        later), said once at that point instead.
        """
        with self._lock:
            self._span_failures += 1
            say = self._closed and not self._span_failures_said
            if say:
                self._span_failures_said = self._span_failures
        if say:
            _log.warning(_SPANS_NOTICE, 1)

    async def aclose(self, timeout=5):
        return await asyncio.to_thread(self.close, timeout)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await asyncio.to_thread(self.close)

    def idle(self, reason, until=None):
        """Declare that this producer is idle on purpose, and why.

        `reason` is a short label (at most 64 characters), such as "rate_limited",
        "daily_quota" or "no_work"; `until` is an optional datetime when the
        application expects to resume. This is a declared fact: nomi shows the
        latest declaration beside the time it last heard from this producer, and
        never infers idle (or hung) from silence. Each call sends one event outside
        any run; call it on entering an intentional wait, and again while waiting if
        "last heard from" should stay current. Never blocks or raises.
        """
        try:
            label = " ".join(str(reason).split())[:64]
            if not label:
                return False
            declared = {"reason": label}
            if isinstance(until, datetime):
                declared["until"] = until.astimezone(timezone.utc).isoformat()
            # Its own trace, so a declaration is never part of an application run.
            return bool(
                self.lifecycle(
                    "producer",
                    uuid.uuid4().hex,
                    uuid.uuid4().hex[:16],
                    metadata={"idle": declared, "client_durable": self._journal is not None},
                )
            )
        except Exception:
            self.count("callback_errors")
            return False

    def observe(self, name, metadata=None):
        """Manual, metadata-only observation. Caller must allowlist metadata.

        Unlike operation(), yields a mutable terminal-metadata dictionary. Never
        include content, secrets or unreviewed user strings in this interface.
        """
        from .manual import observation

        return observation(self, name, metadata)

    @contextmanager
    def operation(
        self,
        name,
        *,
        run_context=None,
        logical_action=None,
        external_ids=None,
        run_relationships=None,
        workflow_name=None,
        trigger=None,
        session=None,
        agent_name=None,
        action_relationships=(),
    ):
        from . import otel_context

        current = _context.get()
        mine = (current[1], current[2]) if current and current[0] is self else None
        trace, parent = mine or (uuid.uuid4().hex, "")
        trace, parent = otel_context.parent(*(mine or ())) or (trace, parent)
        span, start = uuid.uuid4().hex[:16], now()
        token = _context.set((self, trace, span))
        otel_token = otel_context.attach(trace, span)
        data = {"type": "manual", "name": name}
        for key, value in (
            ("run_context", run_context),
            ("logical_action", logical_action),
            ("external_ids", external_ids),
            ("run_relationships", run_relationships),
            ("workflow_name", workflow_name),
            ("trigger", trigger),
            ("session", session),
            ("agent_name", agent_name),
        ):
            if value is not None:
                data[key] = value
        if action_relationships:
            data["action_relationships"] = list(action_relationships)
        meta = self.metadata(data)
        self.lifecycle("start", trace, span, parent, self.with_batched(meta, mine), start)
        error = False
        try:
            yield span
        except BaseException as exc:
            error = True
            if isinstance(exc, asyncio.CancelledError):
                self.lifecycle("cancelled", trace, span, parent, meta)
            raise
        finally:
            self.completed(
                trace, span, parent, start, now(), meta, error=error, success=not error
            )
            otel_context.detach(otel_token)
            _context.reset(token)
