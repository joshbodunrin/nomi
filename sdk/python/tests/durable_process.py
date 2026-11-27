"""Test-only process barriers; production has no failure-injection switches."""

import asyncio
import os
import sys
import threading

from agents.tracing import set_trace_processors
from qualify import widen
from scenarios import scenario

from nomi import Client
from nomi.integrations.openai_agents import instrument
from nomi.journal import Journal

widen()


def barrier():
    print("ready", flush=True)
    threading.Event().wait()


mode, endpoint, spool = sys.argv[1:]


class Gated(Client):
    def _work(self):
        self._stop.wait()
        self._journal.close()


if mode in ("partial", "unsynced", "before"):
    original = Journal._write

    def write(self, name, data):
        if name.endswith(".tmp") and name != "binding.tmp":
            if mode == "before":
                barrier()
            fd = self._open(name, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            os.write(fd, data[:55] if mode == "partial" else data)
            barrier()  # intentionally no fsync
        return original(self, name, data)

    Journal._write = write
if mode in ("receiver_ack", "terminal_ack"):

    def finish(self, name, accepted):
        assert accepted
        barrier()

    def finish_many(self, names, accepted):
        assert accepted
        barrier()

    Journal.finish = finish
    Journal.finish_many = finish_many
if mode == "reclaim":

    def reclaim(self, name):
        assert name.endswith(".acked")
        barrier()

    def reclaim_many(self, names):
        assert all(n.endswith(".acked") for n in names)
        barrier()

    Journal._reclaim = reclaim
    Journal._reclaim_many = reclaim_many
if mode == "reclaim_unlink":

    def reclaim(self, name):
        os.unlink(self.path / name)
        barrier()

    def reclaim_many(self, names):
        os.unlink(self.path / names[0])
        barrier()

    Journal._reclaim = reclaim
    Journal._reclaim_many = reclaim_many
if mode == "backlog":
    original_finish = Journal.finish

    def finish(self, name, accepted):
        result = original_finish(self, name, accepted)
        barrier()
        return result

    def finish_many(self, names, accepted):
        result = original_finish_many(self, names, accepted)
        barrier()
        return result

    original_finish_many = Journal.finish_many
    Journal.finish = finish
    Journal.finish_many = finish_many

cls = (
    Client
    if mode in ("receiver_ack", "terminal_ack", "reclaim", "reclaim_unlink", "backlog")
    else Gated
)
c = cls(
    endpoint,
    "x" * 32,
    "crash",
    delivery="durable",
    spool_directory=spool,
    source="local-sdk",
    capture_content=True,
    retries=0,
)
if mode == "tool":

    async def run():
        set_trace_processors([])
        instrument(c)
        entered = asyncio.Event()
        task = asyncio.create_task(scenario("kill", entered=entered))
        await entered.wait()
        barrier()
        await task

    asyncio.run(run())
elif mode in ("cancel", "error"):
    try:
        with c.operation("scope"):
            if mode == "cancel":
                raise asyncio.CancelledError()
            raise ValueError("fixture")
    except (ValueError, asyncio.CancelledError):
        barrier()
elif mode == "terminal_ack":
    from nomi.client import now

    c.completed(
        "1" * 32,
        "2" * 16,
        "",
        now(),
        now(),
        c.metadata({"type": "manual", "usage": {"input_tokens": 9007199254740993}}),
    )
    threading.Event().wait()
elif mode == "backlog":
    threading.Event().wait()
else:
    c.lifecycle("start", "1" * 32, "2" * 16, metadata=c.metadata({"type": "manual"}))
    barrier()
