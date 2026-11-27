"""Bounded, observation-only Codex exec JSONL bridge (source-reviewed 0.153.0).

The caller owns decoding, subprocesses and their outcomes. A daemon drains a
pre-journal queue; admission is NOT durable even when nomi is durable.
"""

import base64
import hashlib
import json
import os
import queue
import threading
from itertools import islice
from typing import Any

from ..client import now, wire_id
from ..content import _bounded_structure, field, fields

VERSION = "0.153.0"
TOOLS = {
    "command_execution",
    "file_change",
    "mcp_tool_call",
    "collab_tool_call",
    "web_search",
}
ITEMS = TOOLS | {"agent_message", "reasoning", "todo_list", "error"}


class CodexEventObserver:
    """One invocation, ordered callbacks; factory runs only on the worker.

    finish seals admission without waiting. close waits at most timeout seconds.
    Repeated finish is ignored; conflicting/late calls are counted locally.
    Pass a nomi OR a factory (owned/closed by this observer). Never share
    across fork. Application relationships are declarations, not native links.
    """

    def __init__(
        self,
        client=None,
        *,
        factory=None,
        invocation_id,
        cli_version,
        source="codex.exec.stdout",
        capture_content=False,
        application=None,
        queue_size=256,
        max_events=4096,
        close_timeout=0.5,
    ):
        if (client is None) == (factory is None):
            raise ValueError("provide client or factory")
        if not isinstance(invocation_id, str) or not 1 <= len(invocation_id) <= 256:
            raise ValueError("explicit bounded invocation_id required")
        if not 1 <= queue_size <= 4096 or not 1 <= max_events <= 16384:
            raise ValueError("invalid bounds")
        if not 0 <= close_timeout <= 5:
            raise ValueError("invalid close timeout")
        self.trace_id = wire_id("codex-invocation:" + invocation_id, 16)
        self.span_id = wire_id("codex-process:" + invocation_id, 8)
        self._pid = os.getpid()
        self._started = now()
        self._client = client
        self._factory = factory
        self._capture = bool(
            capture_content and (client is None or client.capture_content)
        )
        self._queue: queue.Queue = queue.Queue(queue_size)
        self._lock = threading.Lock()
        self._done = threading.Event()
        self._finish: dict | None = None
        self._counts = dict(
            accepted=0,
            dropped=0,
            duplicates=0,
            late=0,
            conflicting_finish=0,
            errors=0,
            unknown=0,
            high_water=0,
        )
        self._limit = max_events
        self._close_timeout = close_timeout
        self._seen: set[str] = set()
        self._semantic_seen: set[str] = set()
        self._starts: dict[str, str] = {}
        self._turn = 0
        self._active = False
        self._thread_id = None
        self._version = field(cli_version, 128)[0]
        self._base: dict[str, Any] = {
            "framework": "codex-cli/" + str(self._version),
            "source_surface": field(source, 256)[0],
            "invocation_id": invocation_id,
            "content_policy": "opt_in" if self._capture else "metadata_only",
            "timestamp_basis": "observer_wall_clock_not_native_execution_time",
        }
        app, limits = fields(
            {
                k: v
                for k, v in islice((application or {}).items(), 64)
                if k
                in {
                    "session",
                    "workflow_name",
                    "agent_name",
                    "action_relationships",
                    "group_id",
                    "parent_id",
                    "assignment_id",
                }
            },
            2048,
        )
        self._base.update(json.loads(json.dumps(app)))
        self._base["application_field_limits"] = limits
        self._worker = threading.Thread(
            target=self._run, name="inspector-codex", daemon=True
        )
        self._worker.start()

    def observe_event(self, event, *, original_bytes=None):
        """Copy bounded policy-filtered evidence; never retain the caller's objects."""
        if os.getpid() != self._pid:
            return
        try:
            with self._lock:
                if self._finish is not None:
                    self._counts["late"] += 1
                    return
                if self._counts["accepted"] >= self._limit or self._queue.full():
                    self._counts["dropped"] += 1
                    return
            # Metadata only: no arbitrary keys, names, tool arguments or env dumps.
            item = event.get("item") if type(event) is dict else None
            item = item if type(item) is dict else {}
            safe, limits = fields(
                {
                    "event_type": event.get("type"),
                    "thread_id": event.get("thread_id"),
                    "item_id": item.get("id"),
                    "item_type": item.get("type"),
                    "status": item.get("status"),
                    "exit_code": item.get("exit_code"),
                    "usage": event.get("usage"),
                },
                4096,
            )
            known_top = {"type", "item", "usage", "thread_id", "error", "message"}
            known_item = {
                "id",
                "type",
                "text",
                "command",
                "aggregated_output",
                "exit_code",
                "status",
                "changes",
                "server",
                "tool",
                "arguments",
                "result",
                "error",
                "sender_thread_id",
                "receiver_thread_ids",
                "prompt",
                "agents_states",
                "query",
                "action",
                "items",
                "message",
            }
            safe["schema_extensions"] = bool(
                any(k not in known_top for k in islice(event, 64))
                or any(k not in known_item for k in islice(item, 64))
                or len(event) > 64
                or len(item) > 64
            )
            safe["field_limits"] = limits
            safe["content"] = {"state": "omitted", "reason": "inspector_policy"}
            if self._capture:
                content, content_limits = fields(event, 8192)
                safe["source_data"] = content
                safe["content"] = {"state": "captured", "field_limits": content_limits}
                # Item independently preserves text when large tool fields are omitted.
                safe["item_content"], safe["item_content_limits"] = fields(item, 8192)
                if type(original_bytes) in (bytes, bytearray):
                    if len(original_bytes) <= 2048:
                        safe["original_base64"] = base64.b64encode(
                            original_bytes
                        ).decode("ascii")
                    else:
                        safe["original_content"] = {
                            "state": "omitted",
                            "reason": "byte_budget",
                        }
            # Reserve envelope/normalized-field nodes before the client applies its
            # own whole-record traversal bound. Preserve metadata and an omission
            # marker instead of losing a structurally large unknown event outright.
            if not _bounded_structure(
                {"base": self._base, "event": safe, "reserve": [None] * 96}, 24000
            ):
                safe.pop("source_data", None)
                safe.pop("item_content", None)
                safe.pop("item_content_limits", None)
                safe["content"] = {
                    "state": "omitted",
                    "reason": "record_structure_budget",
                }
                safe["schema_extensions"] = True
            # field() can return original nested structures: JSON roundtrip detaches
            # only already bounded policy-filtered data, never the full event.
            snapshot = json.loads(json.dumps(safe, allow_nan=False))
            with self._lock:
                if self._finish is not None:
                    self._counts["late"] += 1
                    return
                if self._counts["accepted"] >= self._limit:
                    self._counts["dropped"] += 1
                    return
                try:
                    self._queue.put_nowait((snapshot, now()))
                    self._counts["accepted"] += 1
                    self._counts["high_water"] = max(
                        self._counts["high_water"], self._queue.qsize()
                    )
                except queue.Full:
                    self._counts["dropped"] += 1
        except Exception:
            with self._lock:
                self._counts["errors"] += 1

    def finish(
        self,
        *,
        exit_code=None,
        signal=None,
        cancelled=False,
        timed_out=False,
        reader_error=False,
    ):
        if os.getpid() != self._pid:
            return
        outcome = {
            "exit_code": exit_code if type(exit_code) is int else None,
            "signal": signal if type(signal) is int and 1 <= signal <= 128 else None,
            "cancelled": bool(cancelled),
            "timed_out": bool(timed_out),
            "reader_error": bool(reader_error),
        }
        with self._lock:
            if self._finish is not None:
                self._counts["conflicting_finish"] += int(self._finish != outcome)
            else:
                self._finish = outcome

    def close(self, timeout=None):
        """Wait only; caller must finish first. A timeout does not discard the queue."""
        if os.getpid() != self._pid:
            return False
        return self._done.wait(
            min(5, max(0, self._close_timeout if timeout is None else timeout))
        )

    def diagnostics(self):
        if os.getpid() != self._pid:
            return {"fork_invalid": True}
        with self._lock:
            return {
                **self._counts,
                "queued": self._queue.qsize(),
                "worker_alive": self._worker.is_alive(),
                "pre_journal": True,
                "client": self._client.diagnostics() if self._client else None,
            }

    def _metadata(self, evidence, **extra):
        return {
            **self._base,
            "provider_trace_id": self._thread_id,
            "native_evidence": evidence,
            "origin": "native_source_event",
            **extra,
        }

    def _emit(self, e, timestamp):
        assert self._client is not None
        c = self._client
        typ = e.get("event_type")
        # turn.started has no native ID; ordinal boundaries are stream structure.
        scope = self._turn
        digest = hashlib.sha256(json.dumps(e, sort_keys=True).encode()).hexdigest()
        key = f"{scope}:{digest}"
        semantic = {
            k: v
            for k, v in e.items()
            if k not in {"original_base64", "original_content"}
        }
        semantic_key = (
            f"{scope}:"
            + hashlib.sha256(json.dumps(semantic, sort_keys=True).encode()).hexdigest()
        )
        if (typ == "turn.started" and self._active) or (
            typ != "turn.started" and key in self._seen
        ):
            self._counts["duplicates"] += 1
            return
        if typ != "turn.started":
            self._seen.add(key)
        if self._version != VERSION:
            self._counts["unknown"] += 1
            c.lifecycle(
                "producer",
                self.trace_id,
                self.span_id,
                metadata=self._metadata(e, capability="unreviewed_cli_version"),
                timestamp=timestamp,
            )
            return
        if typ == "thread.started":
            self._thread_id = e.get("thread_id")
        if typ == "turn.started" and not self._active:
            self._turn += 1
            self._active = True
        turn = wire_id(f"{self.span_id}:turn:{self._turn}", 8)
        span, parent = self.span_id, ""
        kind = "generic_span"
        if typ in {"turn.started", "turn.completed", "turn.failed"}:
            span, parent, kind = turn, self.span_id, "codex_turn"
        elif typ in {"item.started", "item.updated", "item.completed"} and isinstance(
            e.get("item_id"), str
        ):
            span = wire_id(f"{turn}:item:{e['item_id']}", 8)
            parent = turn if self._turn else self.span_id
            kind = "function" if e.get("item_type") in TOOLS else "generic_span"
        supported = typ in {
            "thread.started",
            "turn.started",
            "turn.completed",
            "turn.failed",
            "error",
        } or (
            typ in {"item.started", "item.updated", "item.completed"}
            and e.get("item_type") in ITEMS
            and isinstance(e.get("item_id"), str)
        )
        m = self._metadata(
            e,
            type=kind,
            name=e.get("item_type") or typ,
            turn_ordinal=self._turn,
            relationship_basis="invocation_and_ordered_stream_scope",
            capability="reviewed_0.153.0" if supported else "unknown_event_or_item",
        )
        if self._capture:
            item_content = e.get("item_content", {})
            m["source_data"] = {
                key: item_content[source]
                for key, source in (
                    ("input", "arguments"),
                    ("output", "aggregated_output"),
                    ("error", "error"),
                )
                if source in item_content
                and type(item_content[source]) in (str, int, bool, type(None))
            }
        if e.get("field_limits", {}).get("item_id"):
            supported = False
            m["capability"] = "bounded_identity_not_interpreted"
        if not supported or e.get("schema_extensions"):
            self._counts["unknown"] += 1
        # Every admitted representation is inspectable, including updates/unknowns.
        duplicate = typ != "turn.started" and semantic_key in self._semantic_seen
        if duplicate:
            m["duplicate_semantic_representation"] = True
        c.lifecycle("producer", self.trace_id, span, parent, m, timestamp)
        if duplicate:
            self._counts["duplicates"] += 1
            return
        if typ != "turn.started":
            self._semantic_seen.add(semantic_key)
        if not supported:
            return
        if typ in {"turn.started", "item.started"} and span not in self._starts:
            self._starts[span] = timestamp
            c.lifecycle("start", self.trace_id, span, parent, m, timestamp)
        if typ in {"turn.completed", "turn.failed", "item.completed"}:
            if typ == "turn.completed":
                m["usage"] = e.get("usage")
            error = (
                typ == "turn.failed"
                or e.get("status") == "failed"
                or (
                    e.get("item_type") == "command_execution"
                    and type(e.get("exit_code")) is int
                    and e["exit_code"] != 0
                )
            )
            success = (
                e.get("item_type")
                in {
                    "command_execution",
                    "file_change",
                    "mcp_tool_call",
                    "collab_tool_call",
                }
                and e.get("status") == "completed"
                and not error
            )
            c.completed(
                self.trace_id,
                span,
                parent,
                self._starts.get(span, timestamp),
                timestamp,
                m,
                error=error,
                success=success,
            )
            if typ.startswith("turn."):
                self._active = False
        if typ == "item.completed" and e.get("item_type") in {
            "agent_message",
            "reasoning",
        }:
            text = e.get("item_content", {}).get("text")
            # CLI 0.153.0 drops AgentMessage.phase; commentary cannot be recovered.
            details = {
                "explanation_id": span,
                "category": "provider_reasoning_summary"
                if e["item_type"] == "reasoning"
                else "assistant_output",
                "origin": "model_response",
                "source_surface": "codex.exec.stdout",
                "source_time": None,
                "action_relationships": [],
                "provider_item_id": e["item_id"],
                "upstream_content_limits": e.get("item_content_limits", {}),
            }
            info = e.get("item_content_limits", {}).get("text", {"state": "captured"})
            details.update(
                explanation_version=1, content_policy=self._base["content_policy"]
            )
            if self._capture and isinstance(text, str):
                details["content"] = {**info, "text": text}
            else:
                details["content"] = {
                    "state": "omitted",
                    "reason": "inspector_policy"
                    if not self._capture
                    else "unavailable_or_field_budget",
                }
            c.lifecycle("explanation", self.trace_id, span, parent, details, timestamp)

    def _run(self):
        try:
            if self._factory:
                self._client = self._factory()
            assert self._client is not None
            c = self._client
            if self._capture and not c.capture_content:
                raise ValueError("factory content policy does not permit capture")
            self._base["client_durable"] = bool(c.diagnostics().get("client_durable"))
            started = self._started
            c.lifecycle(
                "start",
                self.trace_id,
                self.span_id,
                metadata=self._metadata(
                    {},
                    type="generic_span",
                    name="Codex process",
                    origin="application_observed",
                ),
                timestamp=started,
            )
            while True:
                try:
                    event, timestamp = self._queue.get(timeout=0.01)
                except queue.Empty:
                    with self._lock:
                        if self._finish is not None:
                            break
                    continue
                try:
                    self._emit(event, timestamp)
                except Exception:
                    self._counts["errors"] += 1
                finally:
                    self._queue.task_done()
            facts = dict(self._finish or {})
            meta = self._metadata(
                {},
                type="generic_span",
                name="Codex process",
                origin="application_observed",
                process_outcome=facts,
                observer_diagnostics=dict(self._counts),
            )
            if self._counts["dropped"] or self._counts["errors"]:
                meta["coverage_loss"] = "pre_journal_queue_or_observation_failure"
            if facts.get("cancelled"):
                c.lifecycle("cancelled", self.trace_id, self.span_id, metadata=meta)
            else:
                # Exit 0 reports process success only, never child tool success.
                c.completed(
                    self.trace_id,
                    self.span_id,
                    "",
                    started,
                    now(),
                    meta,
                    error=bool(
                        facts.get("signal")
                        or facts.get("timed_out")
                        or facts.get("reader_error")
                        or facts.get("exit_code") not in (0, None)
                    ),
                    success=facts.get("exit_code") == 0
                    and not facts.get("signal")
                    and not facts.get("timed_out")
                    and not facts.get("reader_error"),
                )
        except Exception:
            self._counts["errors"] += 1
        finally:
            if self._factory and self._client:
                try:
                    self._client.close(self._close_timeout)
                except Exception:
                    self._counts["errors"] += 1
            self._done.set()


class CodexObservation:
    """Fail-open facade over CodexEventObserver, with per-invocation ownership.

    configuration is lazy and telemetry-only. finish never joins a worker.
    Durable journals remain isolated and destination-bound by nomi; nothing
    here recovers, reassigns, deletes or replays a pending spool.
    """

    def __init__(self, observer=None):
        self.observer = observer

    @classmethod
    def optional(cls, configuration=None, *, enabled=True):
        if not enabled:
            return cls()
        try:
            from pathlib import Path
            from uuid import uuid4

            from ..client import Client

            config = dict(configuration())
            identity = uuid4().hex
            options = dict(config.pop("client_options", {}))
            home, source = config.pop("home"), config.pop("source")
            spool = config.pop("spool_root", None)

            def factory():
                if options.get("delivery") == "durable":
                    if spool is None or not Path(spool).is_absolute():
                        raise ValueError("absolute explicit spool root required")
                    root = Path(spool)
                    root.mkdir(mode=0o700, parents=True, exist_ok=True)
                    options["spool_directory"] = root / identity
                return Client.from_home(home, source, **options)

            return cls(
                CodexEventObserver(factory=factory, invocation_id=identity, **config)
            )
        except Exception:
            return cls()

    def observe_event(self, event, *, original_bytes=None):
        try:
            if self.observer is not None:
                self.observer.observe_event(event, original_bytes=original_bytes)
        except Exception:
            pass

    def finish(self, **facts):
        try:
            if self.observer is not None:
                self.observer.finish(**facts)
        except Exception:
            pass

    def close(self, timeout=0.5):
        """Explicit verification/owner shutdown only; not called by finish."""
        try:
            return self.observer.close(timeout) if self.observer is not None else True
        except Exception:
            return False

    def diagnostics(self):
        try:
            return (
                self.observer.diagnostics()
                if self.observer is not None
                else {"setup": "disabled_or_failed"}
            )
        except Exception:
            return {"setup": "diagnostic_failed"}
