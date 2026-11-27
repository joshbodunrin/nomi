import asyncio
import http.client
import json
import os
import select
import shutil
import socket
import subprocess
import sys
import time
from pathlib import Path

import pytest

from nomi import Client

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures"
# Inside nomi's own source checkout the receiver can be built from source.
_CHECKOUT = Path(__file__).resolve().parents[3]
_BUILT = _CHECKOUT / "bin/nomi-receiver"


def _receiver():
    """The nomi-receiver program the tests start: NOMI_RECEIVER if set, else one built
    from a source checkout, else nomi-receiver on PATH. None skips those tests."""
    if os.environ.get("NOMI_RECEIVER"):
        return Path(os.environ["NOMI_RECEIVER"]), None
    if (_CHECKOUT / "cmd/nomi-receiver").is_dir() and shutil.which("go"):
        return _BUILT, ["go", "build", "-o", str(_BUILT), "./cmd/nomi-receiver"]
    found = shutil.which("nomi-receiver")
    return (Path(found) if found else None), None


BINARY, _BUILD = _receiver()


def line(process):
    ready, _, _ = select.select([process.stdout], [], [], 10)
    assert ready, "subprocess readiness timeout"
    result = process.stdout.readline().strip()
    assert result, (
        process.stderr.read() if process.poll() is not None else "no readiness"
    )
    return result


@pytest.fixture(scope="session", autouse=True)
def build():
    if _BUILD:
        subprocess.run(_BUILD, cwd=_CHECKOUT, check=True)
    if BINARY is None or not BINARY.is_file():
        pytest.skip("needs the nomi-receiver program: set NOMI_RECEIVER to its path")


class Receiver:
    def __init__(self, tmp):
        self.directory = tmp / "receipts"
        self.token = tmp / "token"
        self.token.write_text("x" * 32)
        self.token.chmod(0o600)
        self.process = None
        self.start()

    def start(self):
        self.process = subprocess.Popen(
            [
                str(BINARY),
                "-output",
                str(self.directory),
                "-token-file",
                str(self.token),
                "-listen",
                "127.0.0.1:0",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        self.address = line(self.process)
        self.endpoint = "http://" + self.address

    def stop(self, kill=False):
        if self.process and self.process.poll() is None:
            self.process.kill() if kill else self.process.terminate()
            self.process.wait(timeout=10)

    def inspect(self):
        self.stop()
        result = subprocess.check_output(
            [str(BINARY), "-output", str(self.directory), "-inspect"], text=True
        )
        return json.loads(result)


@pytest.fixture
def receiver(tmp_path):
    r = Receiver(tmp_path)
    yield r
    r.stop()


async def test_vertical_slice(receiver):
    # Imported here: the receiver helpers above serve tests of every route, including
    # environments with LangChain or the Claude Agent SDK and no OpenAI Agents.
    from agents.tracing import set_trace_processors
    from scenarios import scenario

    from nomi.integrations.openai_agents import instrument

    set_trace_processors([])
    async with Client(receiver.endpoint, "x" * 32, "e2e") as c:
        instrument(c)
        for kind in (
            "model",
            "tool",
            "handled",
            "propagated",
            "cancel",
            "timeout",
            "nested",
        ):
            await scenario(kind)
        assert await c.aflush()
        assert c.diagnostics()["delivery_failed"] == 0
        assert c.diagnostics()["callback_errors"] == 0
    receiver.stop(
        kill=True
    )  # every successful response must survive actual receiver SIGKILL
    receiver.start()
    view = receiver.inspect()
    assert len(view["operations"]) >= 20
    assert all(o["starts"] and o["terminals"] for o in view["operations"])
    assert sum(o["state"] == "reported error" for o in view["operations"]) >= 2
    assert not any(o["conflict"] for o in view["operations"])
    # deterministic stopped replay, including exact receipt provenance
    assert receiver.inspect() == view


@pytest.mark.parametrize("mode", ["before", "after"])
def test_producer_sigkill(receiver, mode):
    producer = subprocess.Popen(
        [
            sys.executable,
            str(Path(__file__).with_name("producer_process.py")),
            receiver.endpoint,
            mode,
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        assert line(producer) == "ready"
        producer.kill()
        producer.wait(timeout=5)
        receiver.stop(kill=True)
        receiver.start()
        view = receiver.inspect()
        if mode == "before":
            assert view["operations"] == []
        else:
            incomplete = [
                o for o in view["operations"] if o["state"] == "completion not observed"
            ]
            assert len(incomplete) >= 2  # agent and running tool
            assert all(o["starts"] and not o["terminals"] for o in incomplete)
    finally:
        if producer.poll() is None:
            producer.kill()
            producer.wait()


def event():
    return json.dumps(
        dict(
            version=1,
            producer="fixture",
            boot="boot",
            event_id="1",
            sequence="1",
            kind="start",
            trace_id="1" * 32,
            span_id="2" * 16,
            time="2026-10-30T00:00:00Z",
            metadata={"unknown_integer": 9007199254740993},
        )
    ).encode()


def request(receiver, body):
    conn = http.client.HTTPConnection(receiver.address, timeout=2)
    conn.request(
        "POST",
        "/inspector/v1/lifecycle",
        body,
        {"Authorization": "Bearer " + "x" * 32, "Content-Type": "application/json"},
    )
    response = conn.getresponse()
    status, data = response.status, response.read()
    conn.close()
    return status, data


def test_receiver_before_ack_and_lost_response(receiver):
    host, port = receiver.address.split(":")
    sock = socket.create_connection((host, int(port)))
    body = event()
    headers = (
        f"POST /inspector/v1/lifecycle HTTP/1.1\r\nHost: {receiver.address}\r\n"
        f"Authorization: Bearer {'x' * 32}\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n"
    ).encode()
    sock.sendall(headers + body[:10])
    receiver.stop(kill=True)  # body incomplete: no receipt/ack possible
    sock.close()
    receiver.start()
    assert receiver.inspect()["receipts"] == []
    receiver.start()
    # Send complete request, discard response after durable receipt bytes appear.
    host, port = receiver.address.split(":")
    sock = socket.create_connection((host, int(port)))
    headers = headers.replace(
        headers.split(b"Host: ")[1].split(b"\r\n")[0], receiver.address.encode()
    )
    sock.sendall(headers + body)
    deadline = time.monotonic() + 5
    while (receiver.directory / "receipts.airj").stat().st_size <= 8:
        assert time.monotonic() < deadline
        time.sleep(0.005)
    sock.close()
    status, ack = request(receiver, body)  # retry after lost response
    assert status == 200 and json.loads(ack)["durable"]
    receiver.stop(kill=True)
    receiver.start()
    assert request(receiver, body)[0] == 200
    assert len(receiver.inspect()["operations"]) == 1
    assert len(receiver.inspect()["receipts"]) == 1


async def test_manual_cancel_and_context(receiver):
    async with Client(receiver.endpoint, "x" * 32, "manual") as c:

        async def work():
            with c.operation("parent"):
                with c.operation("child"):
                    await asyncio.sleep(0)

        await asyncio.gather(*(work() for _ in range(5)))
        try:
            with c.operation("cancelled"):
                raise asyncio.CancelledError()
        except asyncio.CancelledError:
            pass
        assert await c.aflush()
    view = receiver.inspect()
    assert len(view["operations"]) == 11
    assert sum(o["state"] == "explicit cancellation" for o in view["operations"]) == 1
    assert len({o["trace_id"] for o in view["operations"]}) == 6
