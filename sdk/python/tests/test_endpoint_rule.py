"""The endpoint rule (nomi/endpoint.py) and delivery over https.

The accept/refuse cases are the ones the wire-parity test runs through both SDKs
(sdk/typescript/test/parity/endpoints.json); here they run through this SDK alone,
in this process. Delivery over https goes to a fake receiver on 127.0.0.1 with a
CA and certificates made in the test's temporary folder (tls_fixture.py).
"""

import json
import logging
from pathlib import Path

import pytest

from nomi import Client
from nomi.endpoint import parse
from nomi.journal import Journal

CASES = json.loads(
    (Path(__file__).parents[2] / "typescript/test/parity/endpoints.json").read_text()
)["cases"]
TOKEN = "t" * 40


@pytest.mark.parametrize("case", CASES, ids=lambda c: f"{c['endpoint']!r}-allow={c['allow']}")
def test_endpoint_cases(case, caplog):
    caplog.set_level(logging.WARNING, logger="nomi")
    try:
        c = Client(case["endpoint"], TOKEN, "app", allow_insecure_http=case["allow"])
    except ValueError as error:
        assert case["accept"] is None
        assert "https://HOST[:PORT]" in str(error) and "allow_insecure_http=True" in str(error)
        assert not caplog.records
        return
    try:
        assert [c.scheme, c.host, c.port] == case["accept"]
        lines = [r.getMessage() for r in caplog.records if r.getMessage().startswith("nomi: the write token")]
        assert lines == ([case["line"]] if case["line"] else [])
        assert c.diagnostics()["last_delivery_attempt_at"] is None
    finally:
        c.close(0.1)


def test_spool_identity_is_unchanged_for_loopback_http_and_has_the_scheme_for_https():
    # Existing spools are bound to exactly this text; it must not change.
    assert parse("http://127.0.0.1:5150").spool_identity == "http://127.0.0.1:5150"
    assert parse("http://[::1]:5150/").spool_identity == "http://::1:5150"
    assert parse("https://nomi.test").spool_identity == "https://nomi.test:443"
    assert parse("https://[2001:db8::10]:5151").spool_identity == "https://[2001:db8::10]:5151"
    assert parse("http://nomi:5150", True).spool_identity == "http://nomi:5150"


def test_a_durable_spool_made_before_still_matches(tmp_path):
    spool = tmp_path / "spool"
    spool.mkdir(mode=0o700)
    binding = dict(endpoint="http://127.0.0.1:5150", source="s", producer="app",
                   credential_sha256=__import__("hashlib").sha256(TOKEN.encode()).hexdigest())
    Journal(spool, binding).close()
    # The same spool and endpoint as before opens; an https endpoint is a
    # different receiver, so the same spool is refused for it.
    Client("http://127.0.0.1:5150", TOKEN, "app", delivery="durable",
           spool_directory=str(spool), source="s").close(0.1)
    with pytest.raises(ValueError):
        Client("https://127.0.0.1:5150", TOKEN, "app", delivery="durable",
               spool_directory=str(spool), source="s")


@pytest.fixture
def certificates(tmp_path):
    from tls_fixture import make_certificates

    pytest.importorskip("cryptography")
    return make_certificates(tmp_path)


def deliver(endpoint, **options):
    """One run's lifecycle events through the public route; the client's own
    account of what happened afterwards."""
    c = Client(endpoint, TOKEN, "app", retries=0, **options)
    with c.observe("turn"):
        pass
    # Wait (up to 10 s) for the first attempt's own result, so a slow handshake on a
    # busy machine is not cut short by close's wait and read as something else.
    import time

    for _ in range(200):
        d = c.diagnostics()
        if d["last_delivery_success_at"] or d["last_delivery_failure_at"]:
            break
        time.sleep(0.05)
    complete = c.close(2)
    return complete, c.diagnostics()


@pytest.mark.parametrize("leaf, host", [("ip", "127.0.0.1"), ("localhost", "localhost")])
def test_https_delivery_with_the_ca_from_ssl_cert_file(certificates, monkeypatch, leaf, host):
    from tls_fixture import Receiver

    monkeypatch.setenv("SSL_CERT_FILE", str(certificates / "ca.pem"))
    with Receiver(certificates, leaf) as receiver:
        complete, d = deliver(f"https://{host}:{receiver.port}")
    assert complete is True
    assert d["delivered"] >= 1 and d["delivery_failed"] == 0 and d["dropped"] == 0
    assert d["last_delivery_failure_category"] is None
    assert receiver.requests
    for request in receiver.requests:
        # Host is the URL's host:port; the token travels inside TLS.
        assert request["host"] == f"{host}:{receiver.port}"
        assert request["authorization"] == "Bearer " + TOKEN


@pytest.mark.parametrize("trusted, leaf", [(False, "ip"), (True, "other")],
                         ids=["ca-not-given", "name-does-not-match"])
def test_https_refused_certificate_is_not_delivered_and_never_raises(
        certificates, monkeypatch, trusted, leaf):
    from tls_fixture import Receiver

    if trusted:
        monkeypatch.setenv("SSL_CERT_FILE", str(certificates / "ca.pem"))
    else:
        monkeypatch.delenv("SSL_CERT_FILE", raising=False)
        monkeypatch.delenv("SSL_CERT_DIR", raising=False)
    with Receiver(certificates, leaf) as receiver:
        complete, d = deliver(f"https://127.0.0.1:{receiver.port}")
        # Nothing was sent: the handshake failed before any request.
        assert receiver.requests == []
    assert complete is False
    assert d["delivered"] == 0
    assert d["last_delivery_failure_category"] == "tls_error"
    # The usual not-delivered accounting: every event counted as lost, none silently.
    assert d["lost_since_boot"] == d["enqueued"] >= 1


# Adapter matching: the same cases as sdk/typescript/test/endpoint-adapters.test.mjs.
ADAPTER_CASES = [
    ("http://127.0.0.1:5150", False, "http://127.0.0.1:5150", True),
    ("http://127.0.0.1:5150", False, "http://localhost:5150", True),
    ("http://127.0.0.1:5150", False, "http://[::1]:5150", True),
    ("http://127.0.0.1:5150", False, "http://127.0.0.1:5151", False),
    ("http://127.0.0.1:5150", False, "https://127.0.0.1:5150", False),
    ("https://nomi.test:5151", False, "https://nomi.test:5151", True),
    ("https://nomi.test:5151", False, "https://NOMI.test:5151/", True),
    ("https://nomi.test:5151", False, "http://nomi.test:5151", False),
    ("https://nomi.test:5151", False, "https://nomi.test", False),
    ("https://nomi.test:5151", False, "https://other.test:5151", False),
    ("https://nomi.test:5151", False, "http://127.0.0.1:5151", False),
    ("https://Nomi.Test", False, "https://nomi.test", True),
    ("https://Nomi.Test", False, "https://nomi.test:443", True),
    ("https://[2001:db8::10]:5152", False, "https://[2001:DB8:0::10]:5152", True),
    ("http://nomi:5150", True, "http://nomi:5150", True),
    ("http://nomi:5150", True, "http://127.0.0.1:5150", False),
    ("http://nomi:5150", True, "https://nomi:5150", False),
]


@pytest.mark.parametrize("own, allow, endpoint, expected", ADAPTER_CASES)
def test_adapters_match_this_nomi(own, allow, endpoint, expected):
    from nomi.integrations.claude_agent_sdk import exports_to
    from nomi.otel_export import _to

    c = Client(own, TOKEN, "app", allow_insecure_http=allow)
    try:
        # The OTLP exporter's endpoint (Pydantic AI and ADK through the Python exporter).
        assert _to(c, endpoint) is expected
        assert _to(c, endpoint.rstrip("/") + "/v1/traces") is expected
        # Claude Code's: the shared endpoint with no path, the traces one with its path.
        base = endpoint.rstrip("/")
        assert exports_to(c, {"OTEL_EXPORTER_OTLP_ENDPOINT": endpoint}) is expected
        assert exports_to(c, {"OTEL_EXPORTER_OTLP_TRACES_ENDPOINT": base + "/v1/traces"}) is expected
        assert exports_to(c, {"OTEL_EXPORTER_OTLP_ENDPOINT": base + "/somewhere"}) is False
    finally:
        c.close(0.1)
