"""Send a framework's own OpenTelemetry GenAI spans to this nomi, in one call.

Pydantic AI and Google ADK write their model and tool calls as OpenTelemetry spans
and export them with the standard OTLP exporter. `export_spans(observer)` sets that
exporter up for the observer's nomi, so nothing has to be set where the process is
launched:

- the endpoint is the receiver's traces address (`/v1/traces` only: no metrics or logs
  exporter is started, which the receiver would answer with 404);
- the authorization is the write token the observer's client already holds. It is
  given to the exporter object and nowhere else: not to the process environment, not
  to a file, not to a log;
- the export timeout is the client's own request timeout (0.5 s on this machine), so
  a nomi that is down or hanging costs under a second, not the exporter's 10 s;
- no compression (the receiver rejects compressed bodies);
- when this call creates the tracer provider, its resource carries the commit
  (`vcs.ref.head.revision`) and the run identity (`nomi.project`, `nomi.agent`,
  `nomi.root_commits`), beside whatever `OTEL_RESOURCE_ATTRIBUTES` says, which wins.

What the app set is kept. An application that already has a tracer provider keeps it,
with its resource and its own exporters; nomi's exporter is added to it. An
application whose exporter already sends to this nomi (the `OTEL_EXPORTER_OTLP_*`
variables, set at launch) gets no second one.

The tracer provider is there whether nomi is on or off. A framework whose spans are
recorded makes provider clients (anthropic, openai) add a `traceparent` header to
their requests; with the provider created in both states, the agent's requests to
its model provider are the same with nomi on, off, down or hanging. With nomi off the
spans are created and dropped: no exporter is added and nothing is sent anywhere.

Every step fails open: on any error the application runs as it would have, and the
observer's notes say what was not set up.
"""

import logging
import os

REVISION = "vcs.ref.head.revision"
_log = logging.getLogger("nomi")
_said: set[str] = set()


def _note(observer, text):
    notes = getattr(observer, "notes", None)
    if isinstance(notes, list) and text not in notes:
        notes.append(text)
    if text not in _said:
        _said.add(text)
        _log.warning("nomi: %s", text)


def _resource_attributes(observer, client):
    """The commit and run identity, without the names OTEL_RESOURCE_ATTRIBUTES sets."""
    values = {}
    version = getattr(observer, "_code_version", None) or {}
    if isinstance(version.get("commit"), str) and version["commit"]:
        values[REVISION] = version["commit"]
    identity = getattr(client, "identity", None) or {}
    if identity.get("project"):
        values["nomi.project"] = identity["project"]
    if identity.get("agent"):
        values["nomi.agent"] = identity["agent"]
    roots = (identity.get("repository") or {}).get("root_commits")
    if roots:
        values["nomi.root_commits"] = ";".join(roots)
    own = {p.split("=", 1)[0].strip() for p in os.environ.get("OTEL_RESOURCE_ATTRIBUTES", "").split(",") if p.strip()}
    own |= {"nomi." + k[len("agent_inspector."):] for k in own if k.startswith("agent_inspector.")}
    return {k: v for k, v in values.items() if k not in own}


def _provider(observer, client):
    """The application's tracer provider, or a new global one when it has none."""
    from opentelemetry import trace
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider

    current = trace.get_tracer_provider()
    if callable(getattr(current, "add_span_processor", None)):
        return current
    provider = TracerProvider(resource=Resource.create(_resource_attributes(observer, client) if client else {}))
    trace.set_tracer_provider(provider)
    # Another provider set meanwhile wins (OpenTelemetry keeps the first).
    current = trace.get_tracer_provider()
    return current if callable(getattr(current, "add_span_processor", None)) else None


def _exporter(client):
    from opentelemetry.exporter.otlp.proto.http import Compression
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

    host = f"[{client.host}]" if ":" in client.host else client.host
    timeout = None
    if not (os.environ.get("OTEL_EXPORTER_OTLP_TRACES_TIMEOUT") or os.environ.get("OTEL_EXPORTER_OTLP_TIMEOUT")):
        timeout = float(client.request_timeout)
    return OTLPSpanExporter(
        endpoint=f"{client.scheme}://{host}:{client.port}/v1/traces",
        headers={"Authorization": "Bearer " + client.token},
        timeout=timeout,
        compression=Compression.NoCompression,
    )


def export_spans(observer):
    """Set up the OpenTelemetry tracer provider and, with nomi on, its export to this
    nomi. Returns True when spans are exported to this nomi. Call it once at startup,
    after `Observer.from_env(...)` and before the framework runs."""
    client = getattr(observer, "client", None)
    try:
        from opentelemetry.sdk.trace.export import BatchSpanProcessor

        from ..otel_export import sends_to

        provider = _provider(observer, client)
        if client is None:
            return False
        if os.getpid() != client.pid or client._closed:
            return False
        if sends_to(client):
            return True  # the app's own exporter (or an earlier call) already does
        if provider is None:
            _note(observer, "framework spans not exported: the tracer provider in this process takes no span processor")
            return False
        provider.add_span_processor(BatchSpanProcessor(_exporter(client)))
        return True
    except ImportError:
        if client is not None:
            _note(observer, "framework spans not exported: install opentelemetry-sdk and "
                            "opentelemetry-exporter-otlp-proto-http beside the framework")
        return False
    except Exception as error:
        if client is not None:
            try:
                client.count("callback_errors")
            except Exception:
                pass
            _note(observer, "framework spans not exported: setup failed: " + type(error).__name__)
        return False
