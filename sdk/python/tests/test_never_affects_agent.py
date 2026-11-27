"""nomi never affects the agent, in any state nomi can be in, on every route.

Each case runs a small agent (agent_apps.py) as its own process, once without nomi and
once with nomi in one state: up, down, accepting and never answering, answering 500,
the client unable to queue anything, an adapter handler raising past its guard. The two
runs must match: the same answer and exit code, the same requests to the model provider
(headers too), and nothing on stderr the app did not print apart from at most one
`nomi:` line (failure recording 2026-11-21). With the installed framework outside the
adapter's tested range the adapter is off, and the one line saying so is allowed
besides; the agent must still run the same.

Added time is checked apart, by test_added_time (marker `timing`, skipped unless
selected with `-m timing`, and run alone: other load on the machine moves single runs by
more than a second). It compares medians over several rounds, each round running the
baseline and each state with a measured cost in turn (nomi up, a receiver that never
answers, the same after a timed-out attempt), against limits set from measured spread
(see LIMITS).
"""

import os
import socket
import statistics
import subprocess
import sys
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest
from openai_server import FixtureServer
from test_close_outage import Silent, closed_port
from test_e2e import Receiver, build  # noqa: F401  (build: the receiver binary)

pytest.importorskip("opentelemetry.exporter.otlp.proto.http")

HERE = Path(__file__).resolve().parent
SDK = HERE.parent
STEPS = [{"calls": [("lookup_order", {"order_id": "A-1"})]}, {"text": "A-1 was delivered."}]
ROUTES = ["manual", "openai_agents", "langchain", "genai", "genai_call"]
for _module, _route in (("pydantic_ai", "pydantic_ai"), ("google.adk", "adk")):  # where installed
    try:
        __import__(_module)
        ROUTES.append(_route)
    except ImportError:
        pass
# Headers a framework adds itself when its own tracing is on (the GenAI route's app
# traces in every run): their values carry trace IDs, which differ between any two runs.
TRACE_HEADERS = {"traceparent", "tracestate", "baggage"}


class Answering(ThreadingHTTPServer):
    """A collector that accepts everything (where the app's spans go without nomi), or
    one that answers 500."""

    def __init__(self, code):
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                self.rfile.read(int(self.headers.get("content-length") or 0))
                self.send_response(code)
                self.send_header("content-length", "0")
                self.end_headers()

        super().__init__(("127.0.0.1", 0), H)
        self.daemon_threads = True
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server_address[1]}"


def adapter_off(route):
    """Whether the route's adapter is off here: its framework is outside the tested
    range (as widened when qualifying, which the app does too)."""
    from nomi import compatibility

    check = {"openai_agents": "openai_agents_support", "langchain": "langchain_support"}.get(route)
    return bool(check) and not getattr(compatibility, check)()["supported"]


def nomi_lines(route, on):
    """nomi's own stderr lines, apart from the one saying the adapter is off; that
    line is there exactly when the adapter is off."""
    lines = [line for line in on["stderr"] if line.startswith("nomi: ")]
    off = [line for line in lines if " adapter off: " in line]
    assert len(off) == (1 if adapter_off(route) else 0), lines
    return [line for line in lines if line not in off]


def run(route, tmp_path, endpoint=None, token=None, fault="", otel=None, linger=0, tls_env=None, app_env=None):
    """Run one agent; its answer, stderr lines, exit code, times and model requests."""
    env = {k: v for k, v in os.environ.items() if not k.startswith(("APP_", "OTEL_", "NOMI_", "ANTHROPIC_", "OPENAI_")) or k.startswith("NOMI_QUALIFY_")}
    if tls_env is not None:
        # An https nomi: the CA is trusted only through what the case gives.
        for key in ("SSL_CERT_FILE", "SSL_CERT_DIR"):
            env.pop(key, None)
        env.update(tls_env)
    with FixtureServer(STEPS) as server:
        env.update(PYTHONPATH=os.pathsep.join([str(SDK), str(HERE)]), PYTHONUNBUFFERED="1", APP_MODEL_URL=server.base, APP_LINGER=str(linger),
                   OPENAI_AGENTS_DISABLE_TRACING="1" if route != "openai_agents" else "0")
        if endpoint:
            token_file = tmp_path / f"token-{route}-{fault}"
            token_file.write_text(token or "x" * 32)
            env.update(APP_INSPECTOR_ENABLED="1", APP_INSPECTOR_ENDPOINT=endpoint, APP_INSPECTOR_TOKEN_FILE=str(token_file),
                       APP_INSPECTOR_PROFILE="metadata", APP_FAULT=fault)
        env.update(app_env or {})
        if route == "genai":
            # The spans-only setup by hand: the app's exporter sends to nomi (or, without
            # nomi, to its own collector), with the export timeout nomi's docs give.
            env.update(OTEL_EXPORTER_OTLP_ENDPOINT=endpoint or otel, OTEL_EXPORTER_OTLP_TRACES_TIMEOUT="0.5",
                       OTEL_EXPORTER_OTLP_HEADERS=f"Authorization=Bearer%20{token or 'x' * 32}")
        # genai_call, pydantic_ai and adk: no OTEL_* variable at all (removed above).
        # nomi's one call in the app sets the exporter up from the observer.
        started = time.monotonic()
        p = subprocess.Popen([sys.executable, str(HERE / "agent_apps.py"), route], env=env, cwd=str(tmp_path),
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        out, last = [], [started]

        def pump():
            for line in p.stdout:
                out.append(line.rstrip("\n"))
                last[0] = time.monotonic()

        reader = threading.Thread(target=pump)
        reader.start()
        err = p.stderr.read()
        p.wait(timeout=120)
        ended = time.monotonic()
        reader.join()
        requests = [r["headers"] for r in server.script.requests]
    return {"exit": p.returncode, "stdout": out, "stderr": [x for x in err.splitlines() if x.strip()],
            "elapsed": ended - started, "exit_time": ended - last[0], "requests": requests}


@pytest.fixture(scope="module")
def baseline(tmp_path_factory):
    """Each route once without nomi; the GenAI app's spans go to a collector that
    accepts them."""
    collector = Answering(200)
    tmp = tmp_path_factory.mktemp("off")
    try:
        yield {r: run(r, tmp, otel=collector.url) for r in ROUTES}
    finally:
        collector.shutdown()


@contextmanager
def nomi_in(state, tmp_path):
    """The run() arguments for nomi in one state, with whatever serves it running."""
    if state in ("up", "enqueue", "handler"):
        receiver = Receiver(tmp_path)
        try:
            yield {"endpoint": receiver.endpoint, "token": receiver.token.read_text(), "fault": "" if state == "up" else state}
        finally:
            receiver.stop()
    elif state == "down":
        yield {"endpoint": f"http://127.0.0.1:{closed_port()}"}
    elif state == "hang":
        silent = Silent()
        try:
            yield {"endpoint": f"http://127.0.0.1:{silent.port}"}
        finally:
            silent.close()
    elif state == "500":
        failing = Answering(500)
        try:
            yield {"endpoint": failing.url}
        finally:
            failing.shutdown()
    else:
        raise ValueError(state)


def same_agent(off, on, route):
    assert on["exit"] == off["exit"] == 0, on["stderr"]
    assert on["stdout"] == off["stdout"]
    # Nothing on stderr the app did not print, apart from one line from nomi itself.
    extra = [line for line in on["stderr"] if line not in off["stderr"]]
    assert all(line.startswith("nomi: ") for line in extra), extra
    assert len(nomi_lines(route, on)) <= 1, extra
    # The same requests to the model provider, header for header.
    assert len(on["requests"]) == len(off["requests"])
    for a, b in zip(off["requests"], on["requests"]):
        framework = (TRACE_HEADERS & set(a)) | {"host"}  # host: each run's own fixture port
        assert set(a) == set(b)
        assert {k: v for k, v in a.items() if k not in framework} == {k: v for k, v in b.items() if k not in framework}
        assert not (TRACE_HEADERS & set(b)) - framework  # nomi adds no trace header


@pytest.mark.parametrize("route", ROUTES)
def test_nomi_up(route, baseline, tmp_path):
    with nomi_in("up", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)
    assert not nomi_lines(route, on)


CALL_ROUTES = [r for r in ROUTES if r in ("genai_call", "pydantic_ai", "adk")]


@pytest.mark.parametrize("route", CALL_ROUTES)
def test_one_call_sends_the_frameworks_spans(route, baseline, tmp_path):
    """With no OTEL_* variable at launch, the route's one call sends the framework's
    spans to this nomi with the write token, the commit on their resource."""
    import base64

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceRequest,
    )

    receiver = Receiver(tmp_path)
    try:
        on = run(route, tmp_path, endpoint=receiver.endpoint, token=receiver.token.read_text(),
                 app_env={"APP_INSPECTOR_CODE_VERSION": "a" * 40})
        same_agent(baseline[route], on, route)
        names, revisions, signals = [], set(), set()
        for r in receiver.inspect()["receipts"]:
            signals.add(r["signal"])
            if r["signal"] != "traces":
                continue
            request = ExportTraceServiceRequest()
            request.ParseFromString(base64.b64decode(r["payload_base64"]))
            for rs in request.resource_spans:
                revisions |= {a.value.string_value for a in rs.resource.attributes if a.key == "vcs.ref.head.revision"}
                names += [s.name for ss in rs.scope_spans for s in ss.spans]
    finally:
        receiver.stop()
    assert any(n.startswith(("chat", "generate_content")) for n in names), names
    assert any(n.startswith("execute_tool") for n in names), names
    assert revisions == {"a" * 40}
    assert "metrics" not in signals
    assert not nomi_lines(route, on)


@pytest.mark.parametrize("route", ROUTES)
def test_nomi_down(route, baseline, tmp_path):
    with nomi_in("down", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)


@pytest.mark.parametrize("route", ROUTES)
def test_receiver_accepts_and_never_answers(route, baseline, tmp_path):
    with nomi_in("hang", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)


@pytest.mark.parametrize("route", ROUTES)
def test_receiver_answers_500(route, baseline, tmp_path):
    with nomi_in("500", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)


@pytest.mark.parametrize("route", ROUTES)
def test_the_client_cannot_queue_anything(route, baseline, tmp_path):
    with nomi_in("enqueue", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)
    # The loss is said, as for any undelivered event.
    assert any("were not delivered" in line for line in on["stderr"])


# The routes whose events the SDK client itself sends (the GenAI route's go through
# the application's own OTLP exporter, which has its own CA setting).
HTTPS_ROUTES = ["manual", "openai_agents", "langchain"]


@pytest.mark.parametrize("trusted", [True, False], ids=["https_up", "https_certificate_refused"])
@pytest.mark.parametrize("route", HTTPS_ROUTES)
def test_nomi_over_https(route, trusted, baseline, tmp_path):
    """nomi over https on this machine (a fake receiver with a CA made here, no
    Docker or network): up with its CA given through SSL_CERT_FILE, and with the CA
    not given, so every handshake is refused."""
    pytest.importorskip("cryptography")
    from tls_fixture import Receiver as TLSReceiver
    from tls_fixture import make_certificates

    certificates = tmp_path / "tls"
    certificates.mkdir()
    make_certificates(certificates)
    tls_env = {"SSL_CERT_FILE": str(certificates / "ca.pem")} if trusted else {}
    with TLSReceiver(certificates, "ip") as receiver:
        on = run(route, tmp_path, endpoint=f"https://127.0.0.1:{receiver.port}", tls_env=tls_env)
    same_agent(baseline[route], on, route)
    if trusted:
        assert receiver.requests and not nomi_lines(route, on)
    else:
        assert receiver.requests == []
        assert any("were not delivered (last failure: tls_error)" in line for line in on["stderr"]), on["stderr"]


@pytest.mark.parametrize("route", ["openai_agents", "langchain"])
def test_an_adapter_handler_raising_past_its_guard(route, baseline, tmp_path):
    with nomi_in("handler", tmp_path) as nomi:
        on = run(route, tmp_path, **nomi)
    same_agent(baseline[route], on, route)


# Added time: the median, over ROUNDS rounds, of each state's run minus the same round's
# baseline, in total (`elapsed`) and after the app's last output (`exit_time`, the
# agent's exit). Measured 2026-11-22, 10 rounds on this machine under a load average of
# 3 to 7: single runs moved by up to 1.7 s, medians of 5 rounds by at most 0.46 s. The
# highest median of 5 seen, per state, was 0.39 s in total (nomi up: close delivers what
# is queued) and 0.03 s at exit. With a receiver that accepts and never answers, close
# waits for the attempt in flight about 0.25 s plus 1 s per MB it sent (client.py,
# CLOSE_ANSWER_WAIT); measured 2026-11-22, 10 rounds: medians of 5 at most 0.28 s in
# total (manual), 0.19 s (OpenAI Agents), 0.27 s (LangChain), and 0.79 s on the GenAI
# route, where the app's own exporter adds its 0.5 s export timeout. Before that bound
# close waited out the 1 s request timeout: 0.82 to 1.07 s. Each limit is the highest
# median plus 0.15 s, rounded up.
#
# "hang, after a timed-out attempt" is the case the 2026-11-21 fix is for: the agent
# works past nomi's request timeout (APP_LINGER) with a receiver that never answers, so
# the first attempt has timed out before close. Measured 10 rounds each: medians of 5
# at most +0.17 s now, and +0.37 to +0.56 s with that fix reverted (close attempting
# once more and waiting out the timeout). The limit, 0.3 s, lies between; the check
# fails with the fix reverted. On the GenAI route the time is the app's own exporter
# waiting out its 0.5 s export timeout at shutdown (the documented setup), 0.48 to
# 0.51 s; its limit is that plus 0.15 s.
#
# Timed are the states with a measured cost: nomi up, a receiver that never answers,
# and the same after a timed-out attempt. Down, 500, unable to queue and a handler
# raising added nothing measurable (medians of 5 within -0.47 to +0.22 s, centred on 0);
# their answer, exit code, requests and stderr are still compared in the default suite.
ROUNDS = 5
STATES = ["up", "hang"]
LIMITS = {"elapsed": 0.55, "exit_time": 0.2}
HANG_ELAPSED = {"manual": 0.45, "openai_agents": 0.35, "langchain": 0.45, "genai": 0.95, "genai_call": 0.95,
                "pydantic_ai": 0.95, "adk": 0.95}
LINGER = 1.5  # seconds, beyond the client's 1 s request timeout
AFTER_TIMEOUT_ELAPSED = {"manual": 0.3, "openai_agents": 0.3, "langchain": 0.3, "genai": 0.65, "genai_call": 0.65,
                         "pydantic_ai": 0.65, "adk": 0.65}


@pytest.mark.timing
@pytest.mark.parametrize("route", ROUTES)
def test_added_time(route, tmp_path):
    states = STATES
    added = {s: {"elapsed": [], "exit_time": []} for s in [*states, "after_timeout"]}
    collector = Answering(200)
    try:
        for n in range(ROUNDS):
            (tmp_path / f"off-{n}").mkdir()
            off = run(route, tmp_path / f"off-{n}", otel=collector.url)
            for state in states:
                where = tmp_path / f"{state}-{n}"
                where.mkdir()
                with nomi_in(state, where) as nomi:
                    on = run(route, where, **nomi)
                same_agent(off, on, route)
                for metric in ("elapsed", "exit_time"):
                    added[state][metric].append(on[metric] - off[metric])
            # The agent works past the request timeout before it closes nomi.
            (tmp_path / f"linger-{n}").mkdir()
            off = run(route, tmp_path / f"linger-{n}", otel=collector.url, linger=LINGER)
            with nomi_in("hang", tmp_path / f"linger-{n}") as nomi:
                on = run(route, tmp_path / f"linger-{n}", linger=LINGER, **nomi)
            same_agent(off, on, route)
            for metric in ("elapsed", "exit_time"):
                added["after_timeout"][metric].append(on[metric] - off[metric])
    finally:
        collector.shutdown()
    over = []
    for state in added:
        for metric, values in added[state].items():
            limit = {("hang", "elapsed"): HANG_ELAPSED[route], ("after_timeout", "elapsed"): AFTER_TIMEOUT_ELAPSED[route]}.get((state, metric), LIMITS[metric])
            median = statistics.median(values)
            if median >= limit:
                over.append(f"{state} {metric}: median {median:+.3f}s >= {limit}s (runs {', '.join(f'{v:+.2f}' for v in values)})")
    assert not over, "\n".join(over)


def test_a_free_port_is_closed():
    # closed_port() must not race with a listener; a sanity check on the helper.
    port = closed_port()
    with socket.socket() as s:
        assert s.connect_ex(("127.0.0.1", port)) != 0
