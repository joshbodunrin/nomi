"""A framework's span exporter is quiet about an unreachable nomi, and only about nomi."""

import logging

import pytest
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import (
    BatchSpanProcessor,
    SpanExporter,
    SpanExportResult,
)

from nomi import otel_export
from nomi.client import Client


class OTLPSpanExporter(SpanExporter):
    """Stands in for opentelemetry-exporter-otlp-proto-http's exporter (same name, same field)."""

    def __init__(self, endpoint):
        self._endpoint = endpoint

    def export(self, spans):
        return SpanExportResult.FAILURE


@pytest.fixture
def client():
    c = Client("http://127.0.0.1:9/", "x" * 32, "test")
    yield c
    c.close(timeout=0)


def provider_with(monkeypatch, *endpoints):
    provider = TracerProvider()
    for endpoint in endpoints:
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint)))
    monkeypatch.setattr(trace, "get_tracer_provider", lambda: provider)
    return provider


def emit(caplog):
    logger = logging.getLogger(otel_export.LOGGER)
    with caplog.at_level(logging.WARNING):
        logger.warning("Transient error %s encountered while exporting %s batch, retrying in %.2fs.", "refused", "spans", 1.0)
        logger.error("Failed to export %s batch due to timeout, max retries or shutdown.", "spans")
    return [r for r in caplog.records if r.name == otel_export.LOGGER]


def test_failures_to_this_nomi_are_held_back_and_said_once_at_close(client, monkeypatch, caplog):
    provider_with(monkeypatch, "http://127.0.0.1:9/v1/traces")
    otel_export.quiet_exporter_failures(client)
    assert emit(caplog) == []
    client.close(timeout=0)
    said = [r.getMessage() for r in caplog.records if r.name == "nomi"]
    assert said == ["nomi: 1 exports of the framework's spans to nomi failed; those spans are not in nomi."]


def test_after_close_a_failure_is_said_once(client, monkeypatch, caplog):
    provider_with(monkeypatch, "http://127.0.0.1:9/v1/traces")
    otel_export.quiet_exporter_failures(client)
    client.close(timeout=0)
    emit(caplog)
    emit(caplog)
    assert len([r for r in caplog.records if r.name == "nomi"]) == 1


def test_an_exporter_to_anywhere_else_keeps_its_lines(client, monkeypatch, caplog):
    provider_with(monkeypatch, "http://127.0.0.1:9/v1/traces", "https://collector.example/v1/traces")
    otel_export.quiet_exporter_failures(client)
    assert len(emit(caplog)) == 2


def test_unknown_exporters_keep_their_lines(client, monkeypatch, caplog):
    monkeypatch.setattr(otel_export, "_exporters", lambda: None)
    otel_export.quiet_exporter_failures(client)
    assert len(emit(caplog)) == 2


def test_a_root_scope_names_the_batched_routes_that_send_to_this_nomi(client, monkeypatch):
    # Its start event arrives at once, so a run whose batches never came can still say
    # model calls may be missing.
    provider_with(monkeypatch, "http://127.0.0.1:9/v1/traces")
    assert client.with_batched({"name": "turn"}, None)["batched_telemetry"] == ["opentelemetry_spans"]
    assert "batched_telemetry" not in client.with_batched({"name": "child"}, ("a" * 32, "b" * 16))
    provider_with(monkeypatch, "https://collector.example/v1/traces")
    assert "batched_telemetry" not in client.with_batched({"name": "turn"}, None)
