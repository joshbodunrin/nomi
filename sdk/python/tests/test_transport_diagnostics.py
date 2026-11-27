import http.client
import json

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
    ExportTraceServiceResponse,
)

from nomi import Client


def test_bounded_safe_transport_diagnostics(monkeypatch):
    class Response:
        status = 503
        def read(self, limit):
            return ExportTraceServiceResponse().SerializeToString()
        def getheader(self, name):
            return None
    class Connection:
        failure = ConnectionRefusedError('secret payload credential')
        def __init__(self, *args, **kwargs): pass
        def request(self, *args, **kwargs):
            if self.failure:
                raise self.failure
        def getresponse(self): return Response()
        def close(self): pass
    monkeypatch.setattr(http.client, 'HTTPConnection', Connection)
    c = Client('http://127.0.0.1:1', 'x'*32, 'test', retries=0)
    try:
        assert not c._send('traces', b'')
        d = c.diagnostics()
        assert d['last_delivery_failure_category'] == 'connection_refused'
        assert d['last_delivery_attempt_at'] and d['last_delivery_failure_at']
        assert d['last_delivery_success_at'] is None
        assert 'secret' not in json.dumps(d)
        Connection.failure = None
        assert not c._send('traces', b'')
        assert c.diagnostics()['last_delivery_http_status'] == 503
        assert c.diagnostics()['last_delivery_failure_category'] == 'http_rejection'
        Response.status = 200
        assert c._send('traces', b'')
        d = c.diagnostics()
        assert d['last_delivery_success_at'] and d['last_delivery_http_status'] == 200
        assert d['last_delivery_failure_category'] == 'http_rejection'
        for _ in range(100):
            assert c._send('traces', b'')
        assert c.diagnostics().keys() == d.keys()
    finally:
        c.close()


def test_async_failure_is_not_a_recoverable_queue():
    c = Client('http://127.0.0.1:1', 'x'*32, 'synthetic-diagnostics', retries=0)
    try:
        with c.observe('isolated-failure'):
            pass
        # Held in memory while nomi is unreachable, not journaled.
        assert not c.flush(timeout=0.3)
        d = c.diagnostics()
        assert d['delivery_failed'] == 0 and d['queued_bytes'] > 0
        assert d['client_durable'] is False and d['journal'] is None
        assert d['last_delivery_failure_category'] == 'connection_refused'
        assert d['last_delivery_success_at'] is None
    finally:
        c.close(0.3)
        c._worker.join(2)
    # Nothing survives close: the held events count as lost.
    d = c.diagnostics()
    assert d['delivery_failed'] == 2 and d['lost_since_boot'] == 2
    assert d['queued'] == d['queued_bytes'] == 0
