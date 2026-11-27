"""Explicitly owned, fail-open observations. No default client or execution loop.

Pass metadata as a zero-argument callable when constructing it can fail. Only
telemetry callbacks are guarded: the application body is never caught and rerun.
"""

import contextvars
import hashlib
import os
import re
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any

_CURRENT = object()

# Before 0.2.0 the product was Agent Inspector: settings were AGENT_INSPECTOR_*
# and the systemd credential inspector-write-token. Neither is read now; finding
# them is said once per process, by name only, never by value.
_OLD_PREFIX = "AGENT_INSPECTOR_"
_OLD_CREDENTIAL = "inspector-write-token"
_old_names_said = False


_capture_said = False


def _old_names_notice(prefix, credential):
    """A plain-words notice naming old settings found, or None. Reads no values."""
    if prefix != "NOMI":
        return None
    found = sorted(
        name for name in os.environ
        if name.startswith(_OLD_PREFIX) and len(name) > len(_OLD_PREFIX)
    )
    parts = []
    if found:
        renamed = ", ".join("NOMI_" + name[len(_OLD_PREFIX):] for name in found)
        parts.append(
            f"found {', '.join(found)}, which nomi no longer reads "
            f"(Agent Inspector setting names); set {renamed} instead"
        )
    directory = os.environ.get("CREDENTIALS_DIRECTORY")
    if (directory and credential == "nomi-write-token"
            and not os.environ.get(prefix + "_TOKEN_FILE")):
        try:
            old = (Path(directory) / _OLD_CREDENTIAL).exists()
            new = (Path(directory) / credential).exists()
        except OSError:
            old = new = False
        if old and not new:
            parts.append(
                f"found credential {_OLD_CREDENTIAL!r}, which nomi no longer reads; "
                f"load it as {credential!r} instead"
            )
    return "; ".join(parts) or None


def _say_old_names(prefix, credential):
    global _old_names_said
    notice = _old_names_notice(prefix, credential)
    if notice and not _old_names_said:
        _old_names_said = True
        import logging

        logging.getLogger("nomi").warning("nomi: %s", notice)
    return notice


def environment(prefix="NOMI", credential="nomi-write-token"):
    """The delivery settings an agent's environment names, read as Observer.from_env
    reads them (the connection check, nomi.check, reports on the same values).
    Nothing is opened: token_file is the path from {prefix}_TOKEN_FILE, else
    $CREDENTIALS_DIRECTORY/<credential>."""
    env = os.environ
    return dict(
        endpoint=env.get(prefix + "_ENDPOINT"),
        token_file=env.get(prefix + "_TOKEN_FILE") or (
            str(Path(env["CREDENTIALS_DIRECTORY"]) / credential)
            if env.get("CREDENTIALS_DIRECTORY")
            else None
        ),
        spool_dir=env.get(prefix + "_SPOOL_DIR"),
        source=env.get(prefix + "_SOURCE"),
        allow_insecure_http=env.get(prefix + "_ALLOW_INSECURE_HTTP") == "1",
        # nomi on another machine behind a loopback address (an SSH tunnel), named by
        # the person: the remote timing; nothing is printed. Only "1" turns it on.
        remote=env.get(prefix + "_REMOTE") == "1",
        profile=env.get(prefix + "_PROFILE"),
    )


def _delivery_settings(prefix, profile, credential, client_options, notes):
    """from_env's client settings: (endpoint, token, settings), or None after adding
    the note that says why. Raises what reading the token file raises."""
    env = environment(prefix, credential)
    chosen = env["profile"] or profile
    if chosen not in PROFILES:
        notes.append(f"unknown profile {chosen[:32]!r}; used 'metadata'")
        chosen = "metadata"
    settings = {**PROFILES[chosen], **client_options}
    size = settings["max_event_bytes"]
    bounded = min(32768, max(1024, int(size)))
    if bounded != size:
        notes.append(f"max_event_bytes {size} clamped to {bounded}")
    settings["max_event_bytes"] = bounded
    settings["max_queue_bytes"] = max(
        bounded, int(settings.get("max_queue_bytes") or bounded)
    )
    endpoint = env["endpoint"]
    if not endpoint:
        notes.append(prefix + "_ENDPOINT is not set")
        return None
    path = env["token_file"]
    if not path:
        notes.append(
            f"no token: set {prefix}_TOKEN_FILE or load credential {credential!r}"
        )
        return None
    token = Path(path).read_text().strip()
    spool = env["spool_dir"]
    if spool:
        # Durable: events are written to a private local spool before sending,
        # so a nomi outage delays them instead of losing them.
        source = env["source"]
        if not source:
            notes.append(prefix + "_SPOOL_DIR needs " + prefix + "_SOURCE (the receiver's source name)")
            return None
        settings.update(delivery="durable", spool_directory=spool, source=source)
        for key in ("queue_size", "max_queue_bytes"):
            settings.pop(key, None)
    if env["allow_insecure_http"]:
        # Plain http to a host that is not this machine, named by the person.
        settings["allow_insecure_http"] = True
    if env["remote"]:
        settings["remote"] = True
    if "request_timeout" not in client_options:
        from .endpoint import delivery_kind

        if delivery_kind(endpoint, remote=settings.get("remote", False),
                         allow_insecure_http=settings.get("allow_insecure_http", False)) == "remote":
            # A profile's request timeout is the loopback one; a remote
            # endpoint gets the client's remote default.
            settings.pop("request_timeout", None)
    return endpoint, token, settings


DECISION_KINDS = ("result", "issue")

# Client settings per profile; from_env applies these, explicit options override. The
# request timeout is for a loopback endpoint; a remote one (https, or insecure http)
# gets client.REMOTE_REQUEST_TIMEOUT unless request_timeout is passed.
# Queues hold a burst while one request is in flight; requests carry up to ~1 MB.
PROFILES = {
    "dev": dict(
        capture_content=True,
        max_event_bytes=32768,
        max_queue_bytes=16 * 1024 * 1024,
        queue_size=4096,
        batch_size=256,
        retries=1,
        request_timeout=1.0,
    ),
    "metadata": dict(
        capture_content=False,
        max_event_bytes=8192,
        max_queue_bytes=4 * 1024 * 1024,
        queue_size=4096,
        batch_size=256,
        retries=1,
        request_timeout=1.0,
    ),
}


def _merge(target, values):
    """Update a scope; filtered-key notes accumulate instead of replacing."""
    dropped = values.pop("filtered_metadata_keys", None)
    target.update(values)
    if dropped:
        keys = set(target.get("filtered_metadata_keys", ())) | set(dropped)
        target["filtered_metadata_keys"] = sorted(keys)[:16]


def guarded(callback, default=None):
    """Evaluate telemetry-only work, never an application/provider/tool call."""
    try:
        return callback()
    except Exception:
        return default


class Observer:
    """One owner/process; nested scopes are local to this instance and task.

    Callbacks (metadata, update, on_error, on_finish) must only declare facts.
    They may fail without affecting the body. close is explicitly bounded.
    """

    def __init__(
        self,
        client=None,
        *,
        setup=None,
        metadata_filter=None,
        build_modules=(),
        expected=(),
        notes=(),
        code=None,
    ):
        self.metadata_filter = metadata_filter
        self.client = client
        self.pid = os.getpid()
        self.setup = setup or ("enabled" if client is not None else "disabled")
        # Exceptions that mean "not now" (a pause, a budget wait), not failure.
        self.expected = tuple(expected)
        self.notes = list(notes)[:16]
        self._filtered: dict[str, int] = {}
        # Which code ran: (version, root). Detected once; never per scope.
        if code is None and client is not None:
            from .code import detect

            code = detect("NOMI")
        version, root = code or (None, None)
        self._code_version: dict | None = version
        self._code_root: Path | None = root
        self._scope: contextvars.ContextVar[tuple[tuple[str, dict, int], ...]] = (
            contextvars.ContextVar("inspector_owned_scope", default=())
        )
        self._build = {}
        for name in ("nomi.client", __name__, *tuple(build_modules)[:16]):
            module = sys.modules.get(name)
            path = getattr(module, "__file__", None)
            if path:
                self._build[name] = guarded(
                    lambda: dict(
                        path=str(Path(path).resolve()),
                        sha256=hashlib.sha256(Path(path).read_bytes()).hexdigest(),
                    ),
                    {},
                )

    @classmethod
    def optional(cls, factory=None, *, enabled=True, **options):
        if not enabled or factory is None:
            return cls(**options)
        try:
            return cls(factory(), **options)
        except Exception:
            return cls(setup="setup_failed", **options)

    @classmethod
    def from_env(
        cls,
        producer,
        *,
        project=None,
        agent=None,
        prefix="NOMI",
        profile="dev",
        credential="nomi-write-token",
        metadata_filter=None,
        build_modules=(),
        expected=(),
        **client_options,
    ):
        """One-call setup from the environment; always returns a usable observer.

        {prefix}_ENABLED=1 turns it on; {prefix}_ENDPOINT is the receiver URL; the
        write token comes from {prefix}_TOKEN_FILE, else $CREDENTIALS_DIRECTORY/
        <credential> (systemd LoadCredential). {prefix}_ALLOW_INSECURE_HTTP=1 allows a
        plain http endpoint on another host (the token then crosses the network
        unencrypted; https needs no setting). {prefix}_REMOTE=1 says nomi is on another
        machine behind a loopback endpoint (an SSH tunnel): the remote delivery timing,
        nothing else changes. {prefix}_SPOOL_DIR (an absolute, private
        0700 directory) plus {prefix}_SOURCE switch to durable delivery, which survives
        nomi outages. {prefix}_PROFILE overrides `profile`:
        "dev" records prompts/replies, "metadata" records no content. When disabled or
        misconfigured the observer does nothing; `setup` and `notes` say why.

        `project` names the codebase and `agent` the agent in it; every run carries
        both, with the repository's root commit, so one home can hold many agents.
        {prefix}_PROJECT and {prefix}_AGENT override them. Without a project the
        runs' project is unknown; without an agent the producer name is used.
        """
        options = dict(
            metadata_filter=metadata_filter,
            build_modules=build_modules,
            expected=expected,
        )
        old_names = _say_old_names(prefix, credential)
        if os.environ.get(prefix + "_ENABLED") != "1":
            return cls(notes=[old_names] if old_names else [], **options)

        def failed(notes):
            # Said once, so a misconfigured setup is never silent.
            import logging

            logging.getLogger("nomi").warning(
                "nomi: not recording (%s)", "; ".join(notes))
            return cls(setup="setup_failed", notes=notes, **options)

        from .code import detect

        options["code"] = detect(prefix)
        notes = [old_names] if old_names else []
        from .code import repository

        project = os.environ.get(prefix + "_PROJECT") or project
        agent = os.environ.get(prefix + "_AGENT") or agent
        for label, value in (("project", project), ("agent", agent)):
            if value is not None and (not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", str(value)) or value in ("unknown", "conflicting")):
                notes.append(f"invalid {label} name {str(value)[:32]!r}: recorded as unknown")
        identity = dict(project=project, agent=agent,
                        repository=repository(prefix, (options["code"] or (None, None))[1]))
        try:
            from .client import Client

            found = _delivery_settings(prefix, profile, credential, client_options, notes)
            if found is None:
                return failed(notes)
            endpoint, token, settings = found
            client = Client(endpoint, token, producer, **identity, **settings)
            from .otel_export import quiet_exporter_failures

            quiet_exporter_failures(client)
        except Exception as error:
            from .journal import SpoolRefused

            # A spool another SDK wrote says so (its message names no path or content).
            notes.append("setup failed: " + ("durable spool: " + str(error) if isinstance(error, SpoolRefused)
                                             else type(error).__name__))
            return failed(notes)
        import atexit
        import logging

        if settings.get("capture_content"):
            # Said once at startup, so nobody records prompts without knowing it.
            notes.append(
                "content capture on: prompts, replies and error messages are recorded "
                f"(redacted, bounded); set {prefix}_PROFILE=metadata to turn it off"
            )
            global _capture_said
            if not _capture_said:
                # Through the "nomi" logger, so an application can silence it.
                _capture_said = True
                logging.getLogger("nomi").warning("nomi: %s", notes[-1])
        observer = cls(client, notes=notes, **options)
        atexit.register(observer.close, timeout=1)
        return observer

    @property
    def current(self):
        return (
            self._scope.get()[-1][1]
            if self.pid == os.getpid() and self._scope.get()
            else None
        )

    def find(self, name):
        if self.pid == os.getpid():
            return next(
                (
                    data
                    for label, data, tick in reversed(self._scope.get())
                    if label == name
                ),
                None,
            )

    def metadata(self, values):
        data = values() if callable(values) else values or {}
        if not self.metadata_filter:
            return dict(data)
        result = self.metadata_filter(data)
        # A filter drops keys and values it doesn't accept; count them so an
        # integration can see what never arrived instead of losing it silently.
        dropped = [k for k in data if k not in result]
        for key in dropped:
            key = str(key)[:64]
            if key in self._filtered or len(self._filtered) < 32:
                self._filtered[key] = self._filtered.get(key, 0) + 1
        if dropped:
            result["filtered_metadata_keys"] = sorted(str(k)[:64] for k in dropped)[:16]
        return result

    def elapsed_ns(self):
        return (
            max(0, time.monotonic_ns() - self._scope.get()[-1][2])
            if self.current is not None
            else 0
        )

    def declare(self, callback, *, scope=_CURRENT):
        """Guard application declarations that update a selected scope in place."""
        target = self.current if scope is _CURRENT else scope
        if target is not None and self.pid == os.getpid():
            guarded(lambda: callback(target))

    def update(self, values=None, *, scope=_CURRENT):
        """Guard construction and update an explicit or current scope."""
        target = self.current if scope is _CURRENT else scope
        if target is not None and self.pid == os.getpid():
            guarded(lambda: _merge(target, self.metadata(values)))

    def decision(self, outcome, reason=None, *, kind="result", scope=_CURRENT):
        """Record an application decision on a scope: a short outcome, optional reason.

        `kind` says what the decision means, never whether the run failed:
        "result" is a domain outcome ("refund_declined" is still a successful run);
        "issue" is a problem the agent's own process caught ("validator_rejected_draft",
        "tests_failed_after_patch").
        The outcome label is kept on the span, outside any metadata filter, at most
        64 characters and 16 per scope; issues are also listed under "issues". The
        reason is content: recorded as a developer_decision explanation, redacted, and
        only with content capture on. Never raises.
        """
        target = self.current if scope is _CURRENT else scope
        if target is None or self.pid != os.getpid():
            return

        def record():
            label = " ".join(str(outcome).split())[:64]
            meaning = kind if kind in DECISION_KINDS else "result"
            decisions = target.setdefault("decisions", [])
            if len(decisions) < 16:
                decisions.append(label)
            if meaning == "issue":
                issues = target.setdefault("issues", [])
                if len(issues) < 16:
                    issues.append(label)
            if self.client is not None:
                from .content import redact

                text = label + (": " + str(reason) if reason else "")
                self.client.explain(
                    "developer_decision", redact(text)[0], decision_kind=meaning
                )

        guarded(record)

    @contextmanager
    def observe(
        self,
        name,
        metadata=None,
        *,
        workflow=None,
        group=None,
        step=None,
        scope_key=None,
        declarations=None,
        on_error=None,
        on_finish=None,
        _defaults=None,
    ):
        """Observe one scope. `workflow` names the kind of work ("support-triage",
        "code-review"); `group` joins scopes from separate runs of one piece of work
        (a ticket, a pull request, a conversation) into a session; `step` names which
        stage this scope is ("classify", "draft_reply") and titles the run. All three
        are kept outside any metadata filter."""
        data, manager, token = {}, None, None
        if self.client is not None and self.pid == os.getpid():
            try:
                initial = {
                    **(_defaults or {}),
                    **guarded(lambda: self.metadata(metadata), {}),
                }
                if workflow is not None:
                    initial["workflow_name"] = guarded(lambda: str(workflow)[:128])
                if step is not None:
                    initial["step"] = guarded(lambda: " ".join(str(step).split())[:64])
                from .client import _context
                from .code import location

                where = location(self._code_root, sys._getframe(1))
                if where:
                    initial["code_location"] = where
                current = _context.get()
                if self._code_version and not (current and current[0] is self.client):
                    initial["code_version"] = dict(self._code_version)
                if group is not None:
                    from .profile import declared_session

                    session = guarded(
                        lambda: declared_session(
                            str(workflow or "default")[:128], str(group)[:128]
                        )
                    )
                    if session:
                        initial["session"] = session
                if declarations:
                    initial.update(guarded(lambda: declarations(initial), {}))
                label = name(initial) if callable(name) else name
                manager = self.client.observe(label, initial)
                data = manager.__enter__()
                token = self._scope.set(
                    (
                        *self._scope.get(),
                        (scope_key or label, data, time.monotonic_ns()),
                    )
                )
            except Exception:
                manager = None
        try:
            yield data
        except BaseException as error:
            if manager is not None and self.expected and isinstance(error, self.expected):
                # Expected: the scope ends without failure, and says why it stopped.
                from .manual import _error_type

                guarded(lambda error=error: data.__setitem__("deferred", {"type": _error_type(error)}))
                guarded(lambda: on_finish(data) if on_finish else None)
                guarded(lambda: manager.__exit__(None, None, None))
                raise
            if manager is not None:
                guarded(lambda error=error: on_error(data, error) if on_error else None)
                guarded(lambda: on_finish(data) if on_finish else None)
                # __exit__ cannot suppress or replace the application exception.
                try:
                    manager.__exit__(type(error), error, error.__traceback__)
                except BaseException:
                    pass
            raise
        else:
            if manager is not None:
                guarded(lambda: on_finish(data) if on_finish else None)
                guarded(lambda: manager.__exit__(None, None, None))
        finally:
            if token is not None:
                self._scope.reset(token)

    @staticmethod
    def _client_endpoint(call):
        """Who an OpenAI-format client's `call` sends to: {"provider": "openai"} for
        api.openai.com, else {"provider_endpoint": "host:port"} (integrations/providers.py,
        openai_client_endpoint), or {} when the client cannot be found. `call` is a bound
        `create` or its `with_raw_response.create` wrapper."""
        from .integrations.providers import openai_client_endpoint

        for _ in range(3):
            client = getattr(getattr(call, "__self__", None), "_client", None)
            if client is not None and getattr(client, "base_url", None) is not None:
                return openai_client_endpoint(client.base_url)
            call = getattr(call, "__wrapped__", None)
            if call is None:
                break
        return {}

    def responses(
        self,
        call,
        arguments,
        *,
        metadata=None,
        declarations=None,
        on_error=None,
        on_finish=None,
    ):
        """Observe exactly one synchronous, non-streaming Responses create call.

        Streaming/async results are returned untouched, without consuming them;
        they are not qualified response observations. No retries or usage totals.
        With client content capture on, instructions, input and reply text are
        attached (bounded and redacted); application metadata filters don't apply.
        """
        from .integrations.providers import raw_body, record_attempts
        from .integrations.responses import response_metadata, response_text
        from .manual import SOURCE_KEY

        capture = getattr(self.client, "capture_content", False)
        # SDK-owned facts: this span is a model call, whatever the app's filter keeps,
        # and where the client sent it ("openai" only for api.openai.com).
        defaults = {"type": "response", **guarded(lambda: self._client_endpoint(call), {})}
        cap = guarded(lambda: output_cap(arguments.get("max_output_tokens")))
        if cap is not None:
            defaults["requested_max_output_tokens"] = cap
        with self.observe(
            "provider_request",
            metadata,
            declarations=declarations,
            on_error=on_error,
            on_finish=on_finish,
            _defaults=defaults,
        ) as data:
            if capture:
                guarded(
                    lambda: data.__setitem__(
                        SOURCE_KEY,
                        {
                            "instructions": arguments.get("instructions"),
                            "input": arguments.get("input"),
                        },
                    )
                )
            try:
                result = call(**arguments)
            except BaseException as error:
                guarded(lambda e=error: record_attempts(data, e))
                raise
            guarded(lambda: record_attempts(data, result))
            if guarded(lambda: not arguments.get("stream"), False):
                # SDK-derived facts (model, usage, response ID) are not application
                # metadata, so the application's filter does not apply to them.
                body = guarded(lambda: raw_body(result), result)
                guarded(lambda: _merge(data, response_metadata(body)))
                if capture:
                    guarded(
                        lambda: data[SOURCE_KEY].__setitem__(
                            "output", response_text(body)
                        )
                    )
            return result

    @contextmanager
    def model_call(
        self,
        model=None,
        *,
        provider=None,
        input=None,
        instructions=None,
        metadata=None,
        name="model_call",
        max_output_tokens=None,
    ):
        """Observe one model call with any provider or client; yields a ModelCall.

        `max_output_tokens` is the output-token cap the application requested, if
        any; without one the call records no cap (unknown, not zero).

        Call `finish(output=, usage=, returned_model=, response_id=, status=)` once the
        reply is in (after a stream ends, or after `await` in async code). Usage accepts
        OpenAI, Anthropic or plain counter names. With content capture on, instructions,
        input and output are recorded, bounded and redacted. Errors are recorded by the
        scope as usual; the application's exception is never changed.
        """
        from .manual import SOURCE_KEY

        defaults = {"type": "response"}
        for key, value in (("provider", provider), ("requested_model", model)):
            if guarded(lambda value=value: identifier_or_none(value)):
                defaults[key] = value
        cap = guarded(lambda: output_cap(max_output_tokens))
        if cap is not None:
            defaults["requested_max_output_tokens"] = cap
        capture = getattr(self.client, "capture_content", False)
        with self.observe(name, metadata, _defaults=defaults) as data:
            if capture:
                guarded(
                    lambda: data.__setitem__(
                        SOURCE_KEY, {"instructions": instructions, "input": input}
                    )
                )
            yield ModelCall(data, capture)

    def anthropic(self, call, arguments, *, metadata=None):
        """Observe one non-streaming Anthropic `messages.create(**arguments)` call."""
        from .integrations.providers import anthropic_result, raw_body, record_attempts

        with self.model_call(
            arguments.get("model"),
            provider="anthropic",
            input=arguments.get("messages"),
            instructions=arguments.get("system"),
            metadata=metadata,
            max_output_tokens=guarded(lambda: arguments.get("max_tokens")),
        ) as handle:
            try:
                result = call(**arguments)
            except BaseException as error:
                guarded(lambda e=error: record_attempts(handle._data, e))
                raise
            guarded(lambda: record_attempts(handle._data, result))
            if not arguments.get("stream"):
                handle.finish(**guarded(lambda: anthropic_result(raw_body(result)), {}))
            return result

    def chat_completions(self, call, arguments, *, provider=None, metadata=None):
        """Observe one non-streaming Chat Completions `create(**arguments)` call.

        Works with any OpenAI-compatible endpoint; pass `provider` to name it. Without
        one, the provider is "openai" only when the client sends to api.openai.com;
        otherwise it is unknown and the endpoint (host:port) is recorded. `call` may
        be `with_raw_response.create`: the raw response is returned unchanged (headers
        and all) and its parsed body is recorded. With `stream=True` the stream is
        returned untouched and the step records that its reply was not observed (no
        status, no tokens); to record a stream, use `model_call()` and `finish()`.
        """
        from .integrations.providers import (
            chat_completion_result,
            raw_body,
            record_attempts,
        )

        endpoint = {} if provider else guarded(lambda: self._client_endpoint(call), {})
        with self.model_call(
            arguments.get("model"),
            provider=provider or endpoint.get("provider"),
            input=arguments.get("messages"),
            metadata=metadata,
            max_output_tokens=guarded(lambda: _chat_cap(arguments)),
        ) as handle:
            if endpoint.get("provider_endpoint"):
                guarded(lambda: handle._data.__setitem__("provider_endpoint", endpoint["provider_endpoint"]))
            try:
                result = call(**arguments)
            except BaseException as error:
                guarded(lambda e=error: record_attempts(handle._data, e))
                raise
            guarded(lambda: record_attempts(handle._data, result))
            if not arguments.get("stream"):
                handle.finish(**guarded(lambda: chat_completion_result(raw_body(result)), {}))
            else:
                # The stream is read by the caller after this step ends; nothing of the
                # reply is seen here. Use model_call() and finish() to record a stream.
                guarded(lambda: handle._data.__setitem__("reply_not_observed", STREAM_NOT_OBSERVED))
            return result

    @contextmanager
    def tool(self, name, arguments=None, *, action_id=None, attempt=None, metadata=None):
        """Observe one tool call; yields a ToolCall.

        `action_id` names the logical action ("refund:order-81") and `attempt` this try
        of it (default: a new ID each call), so retries of one action are told apart from
        new actions. On the handle: `result(value)` records the output, `effect(state,
        reference)` what the call did to the outside world ("committed", "completed",
        "not_applied", "unknown"), and `reused(namespace, kind, value)` that an earlier
        result was reused instead of running again. An exception ends the attempt as
        "execution_failed", or "effect_unknown" if an unknown effect was declared.
        """
        import uuid

        from .manual import SOURCE_KEY

        tool_name = guarded(lambda: " ".join(str(name).split())[:128], "tool")
        capture = getattr(self.client, "capture_content", False)
        with self.observe(
            tool_name, metadata, _defaults={"type": "function", "tool": tool_name}
        ) as data:
            if capture and arguments is not None:
                guarded(lambda: data.__setitem__(SOURCE_KEY, {"input": arguments}))
            handle = ToolCall(data, capture)
            try:
                yield handle
            except BaseException:
                if action_id is not None:
                    handle._declare(
                        action_id,
                        attempt or uuid.uuid4().hex,
                        "effect_unknown" if handle._effect_state == "unknown" else "execution_failed",
                    )
                raise
            if action_id is not None:
                handle._declare(
                    action_id, attempt or uuid.uuid4().hex, handle._result or "completed"
                )

    def idle(self, reason, until=None):
        """Declare this producer idle on purpose: a short reason, optional resume time.

        See nomi.idle. Never raises; returns whether the event was queued.
        """
        if self.client is not None and self.pid == os.getpid():
            return guarded(lambda: self.client.idle(reason, until), False)
        return False

    def explain(self, *args, **kwargs):
        if self.client is not None and self.pid == os.getpid():
            return guarded(lambda: self.client.explain(*args, **kwargs))

    def diagnostics(self):
        return {
            "setup": self.setup,
            "fork_invalid": self.pid != os.getpid(),
            "build": self._build,
            "capabilities": [
                "owned-scopes/1",
                "responses-sync/1",
                "decisions/1",
                "groups/1",
                "expected-exceptions/1",
            ],
            "setup_notes": list(self.notes),
            "code_version": self._code_version,
            "filtered_metadata": dict(self._filtered),
            **(
                guarded(lambda: self.client.diagnostics(), {})
                if self.client is not None
                else {}
            ),
        }

    def close(self, timeout=1):
        if self.client is not None and self.pid == os.getpid():
            return guarded(lambda: self.client.close(timeout=timeout), False)
        return True


def allowlisted_metadata(values, *, keys, identifier_pattern=r"[A-Za-z0-9_.:-]{1,160}"):
    """Explicit scalar/usage policy, not a secret detector. Unknown keys omitted."""
    import re

    result: dict[str, Any] = {}
    for key in keys:
        value = values.get(key)
        if key == "usage" and isinstance(value, dict):
            usage: dict[str, Any] = {}
            for key_name in ("input_tokens", "output_tokens", "total_tokens"):
                count = value.get(key_name)
                if type(count) is int and 0 <= count < 2**63:
                    usage[key_name] = count
            for group, category in (
                ("input_tokens_details", "cached_tokens"),
                ("output_tokens_details", "reasoning_tokens"),
            ):
                v = (
                    value.get(group, {}).get(category)
                    if isinstance(value.get(group), dict)
                    else None
                )
                if type(v) is int and 0 <= v < 2**63:
                    usage[group] = {category: v}
            result[key] = usage
        elif type(value) is bool or type(value) is int and 0 <= value < 2**63:
            result[key] = value
        elif isinstance(value, str) and re.fullmatch(identifier_pattern, value):
            result[key] = value
    return result


def identifier_or_none(value):
    from .integrations.providers import identifier

    return identifier(value)


def _chat_cap(arguments):
    # Chat Completions: max_completion_tokens, or the older max_tokens.
    cap = output_cap(arguments.get("max_completion_tokens"))
    return cap if cap is not None else arguments.get("max_tokens")


def output_cap(value):
    """The output-token cap the application requested, or None when it set none."""
    return value if type(value) is int and 0 < value < 2**63 else None


STREAM_NOT_OBSERVED = (
    "streamed: the reply was read after this step ended, so its text, tokens, stop reason "
    "and end were not observed; this step's time covers only opening the stream"
)


class ModelCall:
    """Handle for one observed model call. Every method is fail-safe."""

    def __init__(self, data, capture):
        self._data, self._capture = data, capture

    def finish(self, output=None, *, reasoning=None, usage=None, returned_model=None, response_id=None, status=None):
        from .integrations.providers import (
            identifier,
            usage_counts,
            usage_keys_not_read,
        )
        from .manual import SOURCE_KEY

        def record():
            facts = {}
            counts = usage_counts(usage) if usage is not None else None
            if counts:
                facts["usage"] = counts
            facts["usage_state"] = "reported" if counts else "missing"
            # Names in the usage the app passed that are not counters nomi reads: said,
            # not dropped. With none read, tokens are unknown, never zero.
            unread = usage_keys_not_read(usage)
            if unread:
                facts["usage_keys_not_read"] = unread
            for key, value in (("returned_model", returned_model), ("model", returned_model), ("response_id", response_id), ("status", status)):
                if identifier(value):
                    facts[key] = value
            _merge(self._data, facts)
            if self._capture and output is not None and SOURCE_KEY in self._data:
                self._data[SOURCE_KEY]["output"] = output
            # The model's reasoning (thinking) text, kept apart from the reply under the
            # same content rules: recorded only with content capture on.
            if self._capture and reasoning is not None and SOURCE_KEY in self._data:
                self._data[SOURCE_KEY]["reasoning"] = reasoning

        guarded(record)


class ToolCall:
    """Handle for one observed tool call. Every method is fail-safe."""

    def __init__(self, data, capture):
        self._data, self._capture = data, capture
        self._effect = None
        self._effect_state = None
        self._result = None
        self._reuse = None

    def result(self, value):
        from .manual import SOURCE_KEY

        if self._capture:
            guarded(lambda: self._data.setdefault(SOURCE_KEY, {}).__setitem__("output", value))

    def effect(self, state, reference, *, authority="application"):
        if state in ("committed", "completed", "not_applied", "unknown"):
            self._effect_state = state
            self._effect = {"state": state, "authority": str(authority)[:128], "reference": str(reference)[:512]}

    def reused(self, namespace, kind, value):
        self._result = "reused"
        self._effect = self._effect_state = None
        self._reuse = {"namespace": str(namespace)[:128], "kind": str(kind)[:128], "value": str(value)[:512]}

    def _declare(self, action_id, attempt, result):
        def record():
            action = {
                "action_id": str(action_id)[:128],
                "attempt_id": str(attempt)[:128],
                # A reused result means nothing executed: it answers the request.
                "role": "request" if result == "reused" else "execution",
                "result": result,
            }
            if self._effect and result != "reused":
                action["effect"] = self._effect
            if self._reuse and result == "reused":
                action["reuse_of"] = self._reuse
            self._data["logical_action"] = action

        guarded(record)
