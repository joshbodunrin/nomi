"""The connection check: `python -m nomi.check [--prefix NOMI] [--json]`.

Reads the same environment an agent's `Observer.from_env` reads ({prefix}_ENDPOINT,
{prefix}_TOKEN_FILE, {prefix}_ALLOW_INSECURE_HTTP, {prefix}_SPOOL_DIR,
{prefix}_SOURCE, ...), through the SDK's own parsing, builds the client the agent
would get, and sends a few requests to the receiver's check route
(`POST /inspector/v1/check`) over that client's own transport: the same TLS stack and
CA store (`SSL_CERT_FILE`), the same timeouts and connection reuse. It reports what
it saw, as facts; it stores no run and no event, sends nothing else, and never prints
the write token or anything made from it.

Exit code 0 only when an event would be accepted: nomi was reached, the token was
accepted and, over https, the certificate was trusted. 1 otherwise, 2 for a usage
error. The TypeScript SDK's `npx nomi-check` gives the same keys and the same JSON
shape (sdk/typescript/test/check.test.mjs compares them).
"""

import argparse
import http.client
import json
import os
import socket
import ssl
import stat
import statistics
import sys
import time
from pathlib import Path

from ._version import __version__
from .endpoint import REFUSED, delivery_kind, parse as parse_endpoint

# Requests sent when the first is answered with "accepted"; every request is bounded by
# the client's own request timeout, and none starts after DEADLINE seconds.
REQUESTS = 5
DEADLINE = 4.0
CHECK_PATH = "/inspector/v1/check"
CA_VARIABLE = "SSL_CERT_FILE"
CERTIFICATE_NOTE = (
    "the certificate was not trusted; the proxy and its certificate are yours to fix; "
    "for a private certificate authority, Python reads " + CA_VARIABLE
)
NOT_CHECKED = "the check route answers without touching storage, so whether the receiver has room is not known"
# The order of the keys, in plain lines and in JSON (both SDKs).
KEYS = ("sdk", "prefix", "setup", "endpoint", "kind", "remote_setting", "insecure_http",
        "token_file", "reached", "token", "certificate", "ca_variable", "round_trip_ms",
        "request_timeout_s", "close_wait_s", "connection_reuse", "durable",
        "durable_folder", "source", "receiver_storage", "exit_code")

# OpenSSL verify codes, by the class the check names (the TypeScript check maps Node's
# codes to the same classes).
_ISSUER = {2, 18, 19, 20, 21, 27, 28}
_HOSTNAME = {62}
_EXPIRED = {10}
_NOT_YET_VALID = {9}


def _fact(state, **fields):
    return dict(state=state, **fields)


def _blank():
    """Every key's fact before anything is known. Each has every field it can have, so
    the JSON shape never depends on the case."""
    unknown = "not attempted"
    return dict(
        sdk=_fact("python", version=__version__),
        prefix=_fact(None),
        setup=_fact("unknown", reason=unknown),
        endpoint=_fact("not_set", value=None, reason=None),
        kind=_fact("unknown", reason=unknown),
        remote_setting=_fact("not_set", value=None),
        insecure_http=_fact("unknown", reason=unknown),
        token_file=_fact("not_set", path=None, mode=None, reason=None),
        reached=_fact("unknown", error=None, http_status=None, detail=unknown),
        token=_fact("unknown", http_status=None, reason=unknown),
        certificate=_fact("unknown", error=None, detail=unknown, note=None),
        ca_variable=_fact("not_set", name=CA_VARIABLE, value=None),
        round_trip_ms=_fact("unknown", min=None, median=None, max=None, answered=0, sent=0, reason=unknown),
        request_timeout_s=_fact("unknown", value=None),
        close_wait_s=_fact("unknown", value=None, per_mb=None),
        connection_reuse=_fact("unknown", idle_s=None),
        durable=_fact("off", reason=None),
        durable_folder=_fact("not_set", path=None, owner=None, mode=None, writable=None, reason=None),
        source=_fact("not_set", value=None),
        receiver_storage=_fact("not_checked", reason=NOT_CHECKED),
        exit_code=1,
    )


def _token_file(facts, path):
    """Whether the token file can be read as from_env reads it. Never its content."""
    facts["token_file"].update(state="readable", path=path)
    try:
        facts["token_file"]["mode"] = "%04o" % stat.S_IMODE(os.stat(path).st_mode)
        Path(path).read_text().strip()
    except FileNotFoundError:
        facts["token_file"].update(state="missing", reason="no such file")
    except (OSError, UnicodeDecodeError) as error:
        facts["token_file"].update(state="unreadable", reason=type(error).__name__)


def _certificate_error(error):
    code = getattr(error, "verify_code", None)
    if code in _HOSTNAME:
        return "hostname_mismatch"
    if code in _EXPIRED:
        return "expired"
    if code in _NOT_YET_VALID:
        return "not_yet_valid"
    if code in _ISSUER:
        return "untrusted_issuer"
    return "verify_failed"


def _failure(facts, error, scheme):
    """A request that raised: which class, as facts."""
    from .client import failure_category

    reached, certificate = facts["reached"], facts["certificate"]
    sdk = failure_category(error)
    if isinstance(error, ssl.SSLCertVerificationError):
        kind = "tls"
        certificate.update(state="not_trusted", error=_certificate_error(error),
                           detail=getattr(error, "verify_message", None) or str(error),
                           note=CERTIFICATE_NOTE)
    elif isinstance(error, ssl.SSLError):
        kind = "tls"
        certificate.update(state="unknown", error="handshake_failed",
                           detail=getattr(error, "reason", None) or type(error).__name__)
    elif isinstance(error, ConnectionRefusedError):
        kind = "refused"
    elif isinstance(error, (TimeoutError, socket.timeout)):
        kind = "timeout"
    elif isinstance(error, socket.gaierror):
        kind = "dns"
    elif isinstance(error, (ConnectionResetError, BrokenPipeError, http.client.RemoteDisconnected)):
        kind = "reset"
    elif isinstance(error, OSError):
        kind = "network"
    else:
        kind = "invalid_response"
    reached.update(state="no", error=kind, http_status=None,
                   detail=f"{type(error).__name__} (delivery category {sdk})")
    if scheme == "https" and kind != "tls":
        certificate.update(state="unknown", error=None,
                           detail="no TLS handshake completed: " + kind)
    facts["token"].update(state="unknown", http_status=None, reason="nomi not reached: " + kind)


def _answer(facts, status, body):
    """An HTTP answer, as facts. True when it was the receiver's "accepted"."""
    reached, token = facts["reached"], facts["token"]
    if status == 200:
        try:
            accepted = json.loads(body) == {"accepted": True}
        except ValueError:
            accepted = False
        if accepted:
            reached.update(state="yes", error=None, http_status=200, detail=None)
            token.update(state="accepted", http_status=200, reason=None)
            return True
        reached.update(state="no", error="unexpected_answer", http_status=200,
                       detail="HTTP 200 without the check route's answer")
        token.update(state="unknown", http_status=None, reason="the answer was not nomi's")
    elif status == 401:
        reached.update(state="yes", error=None, http_status=401, detail=None)
        token.update(state="rejected", http_status=401,
                     reason="the receiver did not accept this write token")
    elif status == 403:
        reached.update(state="yes", error=None, http_status=403, detail=None)
        token.update(state="unknown", http_status=403,
                     reason="host_rejected: the receiver refuses a Host it does not accept "
                            "(or any Origin, which the check never sends) before it reads the token")
    elif status == 404:
        reached.update(state="no", error="http_status", http_status=404,
                       detail="nothing answers " + CHECK_PATH + " here: a proxy that does not "
                              "forward it, or a nomi older than the check")
        token.update(state="unknown", http_status=None, reason="nomi not reached: HTTP 404")
    else:
        reached.update(state="no", error="http_status", http_status=status, detail=None)
        token.update(state="unknown", http_status=None, reason=f"nomi not reached: HTTP {status}")
    return False


def _probe(facts, client, token):
    """Up to REQUESTS checks over the client's own connections: a new one per request
    for loopback, the kept one for a remote endpoint, as its deliveries would."""
    headers = {"Authorization": "Bearer " + token, "Content-Length": "0"}
    times, sent = [], 0
    started = time.monotonic()
    while sent < REQUESTS and time.monotonic() - started < DEADLINE:
        connection, _reused = client._connection()
        sent += 1
        begun = time.monotonic()
        try:
            connection.request("POST", CHECK_PATH, b"", headers)
            response = connection.getresponse()
            body = response.read(4096)
        except Exception as error:
            connection.close()
            _failure(facts, error, client.scheme)
            break
        times.append((time.monotonic() - begun) * 1000)
        if client._reuse_idle and not response.will_close and connection.sock is not None:
            client._kept = (connection, time.monotonic())
        else:
            connection.close()
        if client.scheme == "https":
            facts["certificate"].update(state="trusted", error=None, detail=None, note=None)
        if not _answer(facts, response.status, body):
            break
    client._drop_kept()
    rtt = facts["round_trip_ms"]
    rtt.update(answered=len(times), sent=sent)
    if times:
        rtt.update(state="measured", min=round(min(times), 1),
                   median=round(statistics.median(times), 1), max=round(max(times), 1),
                   reason=None)
    else:
        rtt.update(reason="no answer")


def check(prefix="NOMI", credential="nomi-write-token"):
    """The facts, as a dict in KEYS order."""
    from .client import Client
    from .journal import folder_facts
    from .observer import _delivery_settings, environment

    facts = _blank()
    facts["prefix"]["state"] = prefix
    env = environment(prefix, credential)
    if os.environ.get(CA_VARIABLE):
        facts["ca_variable"].update(state="set", value=os.environ[CA_VARIABLE])
    remote = os.environ.get(prefix + "_REMOTE")
    if remote:
        facts["remote_setting"].update(state="set", value=remote)
    endpoint = env["endpoint"]
    if endpoint:
        facts["endpoint"].update(state="set", value=endpoint)
        try:
            # The endpoint module's decision, with {prefix}_REMOTE as from_env reads it
            # (only "1" applies; another value is reported as set and does nothing).
            kind = delivery_kind(endpoint, remote=env["remote"], allow_insecure_http=env["allow_insecure_http"])
            parsed = parse_endpoint(endpoint, env["allow_insecure_http"])
        except ValueError:
            facts["endpoint"].update(state="refused", reason=REFUSED)
            kind = parsed = None
        if parsed is not None:
            facts["kind"].update(state=kind, reason=None)
            facts["insecure_http"].update(state="yes" if parsed.insecure else "no", reason=None)
            if parsed.scheme == "http":
                facts["certificate"].update(state="not_applicable", detail="plain http")
    else:
        facts["endpoint"]["reason"] = prefix + "_ENDPOINT is not set"
    if env["token_file"]:
        _token_file(facts, env["token_file"])
    else:
        facts["token_file"]["reason"] = (
            f"set {prefix}_TOKEN_FILE or load credential {credential!r}")
    if env["source"]:
        facts["source"].update(state="set", value=env["source"])
    if env["spool_dir"]:
        facts["durable_folder"].update(folder_facts(env["spool_dir"]))
        facts["durable"].update(state="on" if env["source"] else "off",
                                reason=None if env["source"] else
                                prefix + "_SPOOL_DIR is set without " + prefix + "_SOURCE")
    else:
        facts["durable"]["reason"] = prefix + "_SPOOL_DIR is not set"

    notes = []
    client = None
    try:
        found = _delivery_settings(prefix, "dev", credential, {}, notes)
        if found is not None:
            endpoint, token, settings = found
            # The agent's client, without its durable spool: the check opens, locks and
            # writes nothing there.
            for key in ("delivery", "spool_directory", "source"):
                settings.pop(key, None)
            try:
                client = Client(endpoint, token, "nomi-check", **settings)
            except ValueError as error:
                if str(error) == "invalid write token":
                    facts["token_file"].update(state="not_a_write_token",
                                               reason="its content is not a nomi write token's form")
                notes.append("setup failed: ValueError")
    except Exception as error:
        notes.append("setup failed: " + type(error).__name__)
    if client is None:
        facts["setup"].update(state="failed", reason="; ".join(notes) or "unknown")
        for key in ("reached", "token", "round_trip_ms"):
            facts[key]["reason" if key != "reached" else "detail"] = "not attempted: setup failed"
        return facts
    facts["setup"].update(state="ok", reason=None)
    try:
        timing = client._timing()
        facts["kind"]["state"] = "remote" if timing["remote"] else "loopback"
        facts["request_timeout_s"].update(state="set", value=timing["request_timeout"])
        from .client import CLOSE_ANSWER_PER_MB

        facts["close_wait_s"].update(state="set", value=timing["close_wait"], per_mb=CLOSE_ANSWER_PER_MB)
        if timing["reuse_idle"]:
            facts["connection_reuse"].update(state="kept_while_idle", idle_s=timing["reuse_idle"])
        else:
            facts["connection_reuse"].update(state="new_per_request", idle_s=None)
        _probe(facts, client, token)
    finally:
        client.close(0)
    accepted = (facts["reached"]["state"] == "yes" and facts["token"]["state"] == "accepted"
                and (client.scheme != "https" or facts["certificate"]["state"] == "trusted"))
    facts["exit_code"] = 0 if accepted else 1
    return facts


def _value(value):
    if value is True:
        return "yes"
    if value is False:
        return "no"
    return str(value)


_BARE = ("value", "reason", "detail", "note")


def lines(facts):
    """Plain `key: state (field value; ...)` lines, in KEYS order. Fields that are None
    are left out; value, reason, detail and note are written without their name."""
    out = []
    for key in KEYS:
        fact = facts[key]
        if not isinstance(fact, dict):
            out.append(f"{key}: {_value(fact)}")
            continue
        extras = [_value(value) if name in _BARE else f"{name} {_value(value)}"
                  for name, value in fact.items() if name != "state" and value is not None]
        text = f"{key}: {_value(fact['state'])}"
        out.append(text + (f" ({'; '.join(extras)})" if extras else ""))
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="python -m nomi.check",
        description="Check the connection to nomi with the agent's own settings and "
                    "transport. Stores nothing; never prints the write token.")
    parser.add_argument("--prefix", default="NOMI", help="setting name prefix (default NOMI)")
    parser.add_argument("--json", action="store_true", help="one JSON object instead of lines")
    args = parser.parse_args(argv)
    facts = check(args.prefix)
    if args.json:
        print(json.dumps({key: facts[key] for key in KEYS}))
    else:
        print("\n".join(lines(facts)))
    return facts["exit_code"]


if __name__ == "__main__":
    sys.exit(main())
