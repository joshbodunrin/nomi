"""Keep a framework's OpenTelemetry span exporter quiet about an unreachable nomi.

Frameworks that write OpenTelemetry GenAI spans (Pydantic AI, Google ADK) export them
with the OTLP HTTP exporter, which logs a line for every failed attempt and every
retry. With nomi down that is a stream of lines on the application's stderr. When
every OTLP span exporter in the process sends to this nomi, those failure lines are
held back and counted instead; the client's one closing notice says how many exports
failed. When any exporter sends elsewhere, or the exporters cannot be found, nothing
is held back: the application's other destinations keep their messages. Every call
fails open.
"""

import logging
import weakref

LOGGER = "opentelemetry.exporter.otlp.proto.http.trace_exporter"
_FAILURE = ("Failed to export", "Transient error", "Shutdown in progress, aborting retry")
_LOCAL = ("127.0.0.1", "localhost", "::1", "[::1]")


def _exporters():
    """The span exporters of the global tracer provider, or None when they cannot be read."""
    try:
        from opentelemetry import trace
    except Exception:
        return None
    provider = trace.get_tracer_provider()
    active = getattr(provider, "_active_span_processor", None)
    processors = getattr(active, "_span_processors", None)
    if processors is None:
        return None
    found = []
    for processor in processors:
        batch = getattr(processor, "_batch_processor", None)
        exporter = getattr(batch, "_exporter", None) or getattr(processor, "span_exporter", None)
        if exporter is None:
            return None
        found.append(exporter)
    return found


def _to(client, endpoint):
    from urllib.parse import urlsplit

    try:
        if getattr(client, "scheme", "http") == "http" and not getattr(client, "insecure_http", False):
            u = urlsplit(endpoint or "")
            return u.scheme == "http" and u.hostname in _LOCAL and u.port == client.port
    except ValueError:
        return False
    # A remote client: its own scheme, host and port.
    from .endpoint import same_receiver

    return same_receiver(client, endpoint)


class _Quiet(logging.Filter):
    def __init__(self, client):
        super().__init__()
        self.client = weakref.ref(client)

    def only_nomi(self, client):
        exporters = _exporters()
        if not exporters:
            return False
        for exporter in exporters:
            if type(exporter).__name__ != "OTLPSpanExporter" or not _to(client, getattr(exporter, "_endpoint", None)):
                return False
        return True

    def filter(self, record):
        try:
            client = self.client()
            message = record.msg if isinstance(record.msg, str) else ""
            if client is None or not message.startswith(_FAILURE) or not self.only_nomi(client):
                return True
            if message.startswith("Failed to export"):
                client.span_export_failed()
            return False
        except Exception:
            return True


def sends_to(client):
    """True when some OTLP span exporter in the process sends to `client`'s nomi."""
    try:
        return any(type(x).__name__ == "OTLPSpanExporter" and _to(client, getattr(x, "_endpoint", None))
                   for x in _exporters() or ())
    except Exception:
        return False


_installed = None


def quiet_exporter_failures(client):
    """Hold back the OTLP span exporter's failure lines for `client`'s nomi (once per process)."""
    global _installed
    try:
        logger = logging.getLogger(LOGGER)
        if _installed is not None:
            logger.removeFilter(_installed)
        _installed = _Quiet(client)
        logger.addFilter(_installed)
    except Exception:
        pass
