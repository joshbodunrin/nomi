import asyncio
import base64
import hashlib
import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest
from agents.tracing import set_trace_processors
from scenarios import scenario
from test_e2e import build as build
from test_e2e import line
from test_e2e import receiver as receiver
from test_explanations import FIXTURE, native_run, observations
from test_framework import Recorder

from nomi import Client
from nomi.integrations.openai_agents import instrument
from nomi.journal import Journal


def binding(endpoint="http://127.0.0.1:1"):
    return dict(
        endpoint=endpoint,
        source="local-sdk",
        producer="crash",
        credential_sha256=hashlib.sha256(b"x" * 32).hexdigest(),
    )


def durable(path, endpoint="http://127.0.0.1:1", cls=Client, **kwargs):
    return cls(
        endpoint,
        "x" * 32,
        "crash",
        delivery="durable",
        source="local-sdk",
        spool_directory=str(path),
        retries=0,
        **kwargs,
    )


class Gated(Client):
    def _work(self):
        self._stop.wait()
        self._journal.close()


def stopped(c):
    c.close(0)
    c._worker.join(3)
    assert not c._worker.is_alive()


def kill_at(mode, endpoint, spool):
    process = subprocess.Popen(
        [
            sys.executable,
            str(Path(__file__).with_name("durable_process.py")),
            mode,
            endpoint,
            str(spool),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert line(process) == "ready"
    finally:
        process.kill()
        process.wait(timeout=5)
    assert process.returncode == -9


@pytest.mark.parametrize(
    "mode",
    [
        "before",
        "partial",
        "unsynced",
        "synced",
        "receiver_ack",
        "terminal_ack",
        "reclaim",
        "reclaim_unlink",
        "tool",
        "cancel",
        "error",
    ],
)
def test_sigkill_boundaries(receiver, tmp_path, mode):
    spool = tmp_path / "spool"
    kill_at(mode, receiver.endpoint, spool)
    if mode in ("partial", "unsynced"):
        with pytest.raises(ValueError, match="unpublished"):
            durable(spool, receiver.endpoint)
    c = durable(spool, receiver.endpoint, recover_tail=True)
    assert c.flush(10) is (mode != "partial")
    stopped(c)
    # Repeated recovery must neither fabricate a new run nor duplicate activity.
    c = durable(spool, receiver.endpoint)
    assert c.flush(10) is (mode != "partial")
    stopped(c)
    view = receiver.inspect()
    if mode in ("before", "partial"):
        assert view["operations"] == []
    else:
        assert view["operations"]
        assert all(not op["conflict"] for op in view["operations"])
        if mode in ("synced", "unsynced", "receiver_ack", "reclaim", "reclaim_unlink"):
            assert len(view["operations"]) == len(view["receipts"]) == 1
            op = view["operations"][0]
            assert op["state"] == "completion not observed"
            assert op["starts"][0]["producer"] == "crash"
            assert op["starts"][0]["boot"] != c.boot
            assert op["evidence"] == [view["receipts"][0]["id"]]
        if mode == "terminal_ack":
            assert len(view["receipts"]) == len(view["operations"]) == 1
            op = view["operations"][0]
            assert len(op["terminals"]) == 1 and op["starts"] == []
            assert op["state"] == "terminal observed; outcome unspecified"
            source = next(
                a["value"]["stringValue"]
                for a in op["terminals"][0]["attributes"]
                if a["key"] == "inspector.source_json"
            )
            assert json.loads(source)["usage"]["input_tokens"] == 9007199254740993
        if mode == "tool":
            assert (
                sum(o["state"] == "completion not observed" for o in view["operations"])
                >= 2
            )
        if mode in ("cancel", "error"):
            assert view["operations"][0]["state"] == (
                "explicit cancellation" if mode == "cancel" else "reported error"
            )
    if mode == "partial":
        assert len(list(spool.glob("*.partial"))) == 1


def test_crash_during_backlog_and_new_boot(receiver, tmp_path):
    spool = tmp_path / "spool"
    c = durable(spool, receiver.endpoint, cls=Gated)
    boot = c.boot
    for _ in range(5):
        with c.operation("backlog"):
            pass
    stopped(c)
    kill_at("backlog", receiver.endpoint, spool)
    with durable(spool, receiver.endpoint) as c:
        assert c.boot != boot
        with c.operation("new"):
            pass
        assert c.flush(10), c.diagnostics()
    view = receiver.inspect()
    assert len(view["operations"]) == 6
    assert all(len(o["starts"]) == len(o["terminals"]) == 1 for o in view["operations"])
    signals = [r["signal"] for r in view["receipts"]]
    # One receipt per lifecycle event; the first boot's backlog of spans went as
    # one request, the new boot's span as another.
    assert signals.count("lifecycle") == 6 and signals.count("traces") == 2


@pytest.mark.parametrize("failure", ["write", "sync", "rename"])
def test_storage_failure_preserves_application_and_prior_evidence(
    tmp_path, monkeypatch, failure
):
    spool = tmp_path / "spool"
    c = durable(spool, cls=Gated)
    c.lifecycle("start", "1" * 32, "2" * 16)
    prior = list(spool.glob("*.pending"))[0].read_bytes()
    with monkeypatch.context() as patch:

        def fail(*args, **kwargs):
            raise OSError(28, "simulated storage full")

        patch.setattr(
            c._journal if failure == "write" else os,
            "_write"
            if failure == "write"
            else "fsync"
            if failure == "sync"
            else "rename",
            fail,
        )
        with pytest.raises(ValueError, match="application"):
            with c.operation("fail"):
                raise ValueError("application")
        with pytest.raises(asyncio.CancelledError):
            with c.operation("cancel"):
                raise asyncio.CancelledError()
        assert c.diagnostics()["not_retained"] >= 4
        assert c.diagnostics()["journal"]["poisoned"]
    stopped(c)
    j = Journal(str(spool), binding(), recover_tail=True)
    assert prior in [p.read_bytes() for p in spool.glob("*.pending")]
    j.close()


def test_pressure_bounds_and_resume(tmp_path):
    c = durable(tmp_path / "spool", cls=Gated, journal_records=2)
    for _ in range(4):
        c.lifecycle("start", "1" * 32, "2" * 16)
    assert c.diagnostics()["synchronized"] == 2
    assert c.diagnostics()["not_retained"] == 2
    assert not c.flush(0)
    name, _ = c._journal.next()
    assert c._journal.finish(name, True)
    c.lifecycle("start", "1" * 32, "3" * 16)
    assert c.diagnostics()["synchronized"] == 3
    assert c.diagnostics()["journal"]["journal_records"] == 2
    stopped(c)


def test_corruption_ownership_binding_and_limits(tmp_path):
    spool = tmp_path / "spool"
    j = Journal(str(spool), binding())
    assert j.append("lifecycle", b"private fixture")
    assert j.append("lifecycle", b"second fixture")
    assert j.append("lifecycle", b"third fixture")
    with pytest.raises(ValueError, match="owned"):
        Journal(str(spool), binding())
    process = subprocess.run(
        [
            sys.executable,
            "-c",
            "from nomi.journal import Journal; import json,sys; Journal(sys.argv[1],json.loads(sys.argv[2]))",
            str(spool),
            json.dumps(binding()),
        ],
        capture_output=True,
    )
    assert process.returncode != 0 and b"already owned" in process.stderr
    j.close()
    for key in ("source", "endpoint", "producer", "credential_sha256"):
        changed = {**binding(), key: "different"}
        with pytest.raises(ValueError, match="mismatch"):
            Journal(str(spool), changed)
    j = Journal(
        str(spool), {**binding(), "credential_sha256": "rotated"}, rotate_token=True
    )
    j.close()
    frame = sorted(spool.glob("*.pending"))[1]  # corrupt a middle record, never skip it
    raw = frame.read_bytes()
    frame.write_bytes(raw[:-1] + bytes([raw[-1] ^ 1]))
    with pytest.raises(ValueError, match="corruption"):
        Journal(
            str(spool), {**binding(), "credential_sha256": "rotated"}, recover_tail=True
        )
    assert frame.read_bytes() != raw
    assert len(list(spool.glob("*.pending"))) == 3


async def test_durable_framework_noninterference_and_content_replay(receiver, tmp_path):
    spool = tmp_path / "spool"
    baseline = Recorder()
    set_trace_processors([baseline])
    expected = [
        await scenario(k) for k in ("tool", "propagated", "cancel", "timeout", "nested")
    ]
    record = Recorder()
    set_trace_processors([record])
    c = durable(spool, receiver.endpoint, cls=Gated, capture_content=True)
    instrument(c)
    actual = [
        await scenario(k) for k in ("tool", "propagated", "cancel", "timeout", "nested")
    ]
    assert actual == expected
    assert [e[0] for e in record.events] == [e[0] for e in baseline.events]
    await asyncio.gather(*(scenario("tool") for _ in range(3)))
    await native_run(FIXTURE)
    with c.operation("decision") as action:
        c.explain("developer_decision", "keep bounded content", action_ids=[action])
        c.explain("developer_plan", "🙂" * 100000)
    old_boot = c.boot
    stopped(c)
    # A changed policy must not alter already filtered immutable records.
    with durable(spool, receiver.endpoint, capture_content=False) as recovered:
        assert recovered.boot != old_boot
        assert await recovered.aflush(20)
    view = receiver.inspect()
    assert all(not o["conflict"] for o in view["operations"])
    for category in (
        "assistant_commentary",
        "provider_reasoning_summary",
        "developer_plan",
        "developer_decision",
    ):
        assert observations(view, category)
    decision = observations(view, "developer_decision")[0]
    assert decision["event"]["boot"] == old_boot
    assert (
        decision["event"]["metadata"]["action_relationships"][0]["action_id"] == action
    )
    assert decision["event"]["metadata"]["content"]["text"] == "keep bounded content"
    assert (
        observations(view, "developer_plan")[0]["event"]["metadata"]["content"]["state"]
        == "truncated"
    )
    assert any(
        o["state"] == "terminal observed; outcome unspecified"
        for o in view["operations"]
    )
    raw = b"".join(base64.b64decode(r["payload_base64"]) for r in view["receipts"])
    assert b"9007199254740993" in raw


@pytest.mark.parametrize("reply", ["partial", "warning", "permanent", "retry", "lost"])
def test_transport_outcomes_are_retained_or_reclaimed(tmp_path, reply):
    import http.server
    import socket

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceResponse,
    )

    bodies = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            bodies.append(self.rfile.read(int(self.headers["Content-Length"])))
            if reply == "lost" and len(bodies) == 1:
                self.connection.shutdown(socket.SHUT_RDWR)
                self.connection.close()
                return
            response = ExportTraceServiceResponse()
            if reply == "partial":
                response.partial_success.rejected_spans = 1
            if reply == "warning":
                response.partial_success.error_message = "uncertain subset"
            body = response.SerializeToString()
            self.send_response(
                400 if reply == "permanent" else 503 if reply == "retry" else 200
            )
            if reply == "retry":
                self.send_header("Retry-After", "2")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        c = durable(tmp_path / "spool", f"http://127.0.0.1:{server.server_port}")
        from nomi.client import now

        c.completed(
            "1" * 32,
            "2" * 16,
            "",
            now(),
            now(),
            c.metadata({"type": "manual"}),
            success=True,
        )
        if reply == "retry":
            assert not c.flush(0.4)
            assert c.diagnostics()["journal"]["pending"] == 1
            assert len(bodies) == 1  # must honor Retry-After even with retries=0
        else:
            deadline = time.monotonic() + 5
            while c.diagnostics()["journal"]["pending"]:
                assert time.monotonic() < deadline
                time.sleep(0.01)
            assert c.flush(0) is (reply == "lost")
            assert c.diagnostics()["journal"]["rejected"] == (
                1 if reply == "permanent" else 0
            )
            assert c.diagnostics()["journal"]["uncertain"] == (
                1 if reply in ("partial", "warning") else 0
            )
        stopped(c)
        assert len(bodies) == (2 if reply == "lost" else 1)
        assert all(body == bodies[0] for body in bodies)
        j = Journal(
            str(tmp_path / "spool"), binding(f"http://127.0.0.1:{server.server_port}")
        )
        assert j.status()["rejected"] == (1 if reply == "permanent" else 0)
        assert j.status()["uncertain"] == (1 if reply in ("partial", "warning") else 0)
        if reply in ("partial", "warning"):
            frame = next((tmp_path / "spool").glob("*.uncertain"))
            assert j._decode(frame.read_bytes())[1] == bodies[0]
        j.close()
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_spooled_copy_is_kept_until_the_receiver_says_synced(tmp_path):
    """Durable delivery asks for a sync and keeps its copy on an unsynced answer."""
    import http.server

    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceResponse,
    )

    seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = self.rfile.read(int(self.headers["Content-Length"]))
            seen.append((self.headers.get("Nomi-Sync"), body))
            reply = ExportTraceServiceResponse().SerializeToString()
            self.send_response(200)
            self.send_header("Nomi-Synced-To-Disk", "false" if len(seen) < 3 else "true")
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

    server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        c = durable(tmp_path / "spool", f"http://127.0.0.1:{server.server_port}")
        from nomi.client import now

        c.completed("1" * 32, "2" * 16, "", now(), now(), c.metadata({"type": "manual"}), success=True)
        deadline = time.monotonic() + 10
        while c.diagnostics()["journal"]["pending"]:
            assert time.monotonic() < deadline
            # Still spooled while the only answers were unsynced.
            if len(seen) < 3:
                assert c.diagnostics()["journal"]["pending"] == 1
            time.sleep(0.01)
        stopped(c)
        assert len(seen) == 3
        assert all(asked == "required" for asked, _ in seen)
        assert all(body == seen[0][1] for _, body in seen)
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


def test_byte_and_payload_bounds_and_durable_loss_summary(tmp_path):
    c = durable(tmp_path / "spool", cls=Gated, journal_bytes=65536)
    # Bounded framed bytes exhaust quota without consuming the actual disk.
    while c._journal.append("lifecycle", b"x" * 30000):
        pass
    assert c._journal.bytes_used <= 65536
    assert not c._journal.append("lifecycle", b"x" * 32769)
    c.lifecycle("start", "1" * 32, "2" * 16, metadata={"padding": "x" * 30000})
    assert c.diagnostics()["not_retained"] == 1
    while c._journal.pending:
        name, _ = c._journal.next()
        c._journal.finish(name, True)
    c.lifecycle("start", "1" * 32, "2" * 16)
    assert c.diagnostics()["loss_summaries"] == 1
    decoded = [
        c._journal._decode(p.read_bytes())[1]
        for p in (tmp_path / "spool").glob("*.pending")
    ]
    summary = next(
        json.loads(p) for p in decoded if json.loads(p)["kind"] == "producer"
    )
    assert summary["metadata"]["coverage_loss"]["not_retained"] == 1
    assert not c.flush(0)  # history of this client's loss stays visible
    stopped(c)


def test_private_permissions_and_config_failures(tmp_path):
    public = tmp_path / "public"
    public.mkdir(mode=0o755)
    with pytest.raises(ValueError, match="0700"):
        Journal(str(public), binding())
    for opts in (
        {"delivery": "typo"},
        {"delivery": "durable"},
        {"delivery": "async", "spool_directory": str(tmp_path)},
    ):
        with pytest.raises(ValueError):
            Client("http://127.0.0.1:1", "x" * 32, "test", **opts)
    for opts in ({"max_records": 4097}, {"max_bytes": 1}, {"max_payload": 999999}):
        with pytest.raises(ValueError, match="bounds"):
            Journal(str(tmp_path / "invalid"), binding(), **opts)
    spool = tmp_path / "spool"
    j = Journal(str(spool), binding())
    j.close()
    (spool / "binding.json").chmod(0o644)
    with pytest.raises(ValueError, match="private"):
        Journal(str(spool), binding())


def test_fork_refusal_releases_only_child_descriptor(tmp_path):
    c = durable(tmp_path / "spool", cls=Gated)
    read, write = os.pipe()
    pid = os.fork()
    if pid == 0:
        os.close(read)
        assert c.diagnostics()["fork_invalid"]
        assert not c.flush() and not c.close()
        with c.operation("inherited"):
            pass
        os.write(write, b"ok")
        os._exit(0)
    os.close(write)
    assert os.read(read, 10) == b"ok"
    os.close(read)
    os.waitpid(pid, 0)
    with pytest.raises(ValueError, match="owned"):
        Journal(str(tmp_path / "spool"), binding())
    stopped(c)
    j = Journal(str(tmp_path / "spool"), binding())
    assert j.status()["pending"] == 0
    j.close()


def test_recovery_cli_status_resume_and_no_task_rerun(receiver, tmp_path):
    spool = tmp_path / "spool"
    c = durable(spool, receiver.endpoint, cls=Gated)
    with c.operation("only-original-task"):
        pass
    stopped(c)
    args = [
        sys.executable,
        "-m",
        "nomi.recovery",
        "status",
        "--spool",
        str(spool),
        "--endpoint",
        receiver.endpoint,
        "--source",
        "local-sdk",
        "--producer",
        "crash",
        "--token-file",
        str(receiver.token),
    ]
    status = json.loads(subprocess.check_output(args))
    assert status["pending"] == 2 and "payload" not in status
    args[3] = "resume"
    result = json.loads(subprocess.check_output(args))
    assert result["complete"] and result["journal"]["pending"] == 0
    assert len(receiver.inspect()["operations"]) == 1


def test_directory_sync_failure_poison_and_ack_failure(tmp_path, monkeypatch):
    spool = tmp_path / "spool"
    j = Journal(str(spool), binding())
    assert j.append("lifecycle", b"old")
    name, _ = j.next()
    with monkeypatch.context() as patch:

        def fail():
            raise OSError("simulated directory sync")

        patch.setattr(j, "_sync_directory", fail)
        assert not j.finish(name, True)
        assert j.poisoned
        assert not j.append("lifecycle", b"new")
    assert list(spool.glob("*.acked"))
    j.close()
    j = Journal(str(spool), binding())
    assert j.status()["pending"] == j.status()["journal_records"] == 0
    j.close()


def test_bounded_serialization_never_visits_custom_or_unbounded_objects():
    from nomi.content import field

    class Dangerous(dict):
        def items(self):
            raise AssertionError("custom iteration")

    assert field(Dangerous(), 1024)[1]["state"] == "omitted"
    assert field(["tiny"] * 100000, 1024)[1]["state"] == "omitted"
    value, info = field("🙂" * 1000000, 1024)
    assert len(value) < 1024 and info["original_characters"] == 1000000


def test_outage_restart_same_destination(receiver, tmp_path):
    from test_e2e import BINARY

    endpoint, address = receiver.endpoint, receiver.address
    receiver.stop(kill=True)
    # The receiver also synchronizes committed-prefix publication. This checks
    # eventual outage recovery, not a 50 ms filesystem acknowledgment SLA.
    c = durable(tmp_path / "spool", endpoint, request_timeout=0.5)
    for _ in range(4):
        with c.operation("during-outage"):
            pass
    assert not c.flush(0.1)
    assert c.diagnostics()["journal"]["pending"] == 8
    receiver.process = subprocess.Popen(
        [
            str(BINARY),
            "-output",
            str(receiver.directory),
            "-token-file",
            str(receiver.token),
            "-listen",
            address,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert line(receiver.process) == address
    assert c.flush(10), c.diagnostics()
    stopped(c)
    view = receiver.inspect()
    assert len(view["operations"]) == 4
    signals = [r["signal"] for r in view["receipts"]]
    # The four held spans are delivered together once the receiver is back.
    assert signals.count("lifecycle") == 4 and signals.count("traces") == 1


async def test_async_close_timeout_retains_owned_spool(tmp_path):
    c = durable(tmp_path / "spool", request_timeout=0.05)
    with c.operation("outage"):
        pass
    assert not await c.aclose(0.01)
    c._worker.join(2)
    j = Journal(str(tmp_path / "spool"), binding())
    assert j.status()["pending"] == 2
    j.close()


async def test_metadata_policy_persisted_before_replay(receiver, tmp_path):
    set_trace_processors([])
    spool = tmp_path / "spool"
    c = durable(spool, receiver.endpoint, cls=Gated)
    instrument(c)
    await scenario("handled")
    await native_run(FIXTURE)
    stopped(c)
    j = Journal(str(spool), binding(receiver.endpoint))
    payloads = [j._decode(p.read_bytes())[1] for p in spool.glob("*.pending")]
    raw = b"".join(payloads)
    assert b"fixture-input" not in raw and b"fixture-tool-error" not in raw
    assert b"checking the local fixture" not in raw
    j.close()
    with durable(spool, receiver.endpoint, capture_content=True) as c:
        assert c.flush(10), c.diagnostics()
    recovered = b"".join(
        base64.b64decode(r["payload_base64"]) for r in receiver.inspect()["receipts"]
    )
    assert (
        b"fixture-input" not in recovered
        and b"checking the local fixture" not in recovered
    )


async def test_durable_preserves_existing_batch_exporter(receiver, tmp_path):
    from agents.tracing.processor_interface import TracingExporter
    from agents.tracing.processors import BatchTraceProcessor

    class Local(TracingExporter):
        def __init__(self):
            self.items = []

        def export(self, items):
            self.items.extend(item.export() for item in items)

    exporter = Local()
    batch = BatchTraceProcessor(exporter)
    set_trace_processors([batch])
    try:
        with durable(tmp_path / "spool", receiver.endpoint) as c:
            instrument(c)
            assert (await scenario("tool"))["outcome"] == "fixture-answer"
            batch.force_flush()
            assert len(exporter.items) == 8  # trace, task, agent, two turns, two model calls, tool
            assert c.flush(10), c.diagnostics()
            assert any(
                i.get("span_data", {}).get("output") == "fixture-tool-result"
                for i in exporter.items
            )
    finally:
        batch.shutdown()


def test_typescript_spool_is_refused_with_one_clear_line(tmp_path, monkeypatch, caplog):
    # The TypeScript SDK marks its spool in binding.json; its lock is an owner file the
    # Python flock cannot see, so a Python process refuses the spool, saying why.
    spool = tmp_path / "spool"
    spool.mkdir(mode=0o700)
    (spool / "binding.json").write_text(json.dumps({"version": 1, "sdk": "typescript", **binding()}))
    (spool / "binding.json").chmod(0o600)
    from nomi.journal import SpoolRefused

    with pytest.raises(SpoolRefused, match="written by the nomi TypeScript SDK"):
        Journal(str(spool), binding())
    token = tmp_path / "token"
    token.write_text("x" * 32)
    token.chmod(0o600)
    for key, value in dict(NOMI_ENABLED="1", NOMI_ENDPOINT="http://127.0.0.1:1", NOMI_TOKEN_FILE=str(token),
                           NOMI_SPOOL_DIR=str(spool), NOMI_SOURCE="local-sdk").items():
        monkeypatch.setenv(key, value)
    from nomi import Observer

    with caplog.at_level("WARNING", logger="nomi"):
        assert Observer.from_env("crash").setup == "setup_failed"
    assert [r.getMessage() for r in caplog.records] == [
        "nomi: not recording (setup failed: durable spool: this spool was written by the nomi "
        "TypeScript SDK; a Python process cannot use it: give this process its own spool directory)"
    ]
    # Python's own spools (no marker) are unchanged.
    other = tmp_path / "py"
    Journal(str(other), binding()).close()
    assert "sdk" not in json.loads((other / "binding.json").read_text())
    Journal(str(other), binding()).close()
