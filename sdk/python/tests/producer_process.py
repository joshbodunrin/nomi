"""Subprocess fixture: parent alone decides when to SIGKILL this test agent."""

import asyncio
import sys
import threading

from agents.tracing import set_trace_processors
from qualify import widen
from scenarios import scenario

from nomi import Client
from nomi.integrations.openai_agents import instrument

widen()


class GatedInspector(Client):
    def _work(self):
        # Deliberately hold delivery to demonstrate the documented RAM loss window.
        threading.Event().wait()


async def main():
    endpoint, mode = sys.argv[1:]
    set_trace_processors([])  # isolate from default external exporter
    cls = GatedInspector if mode == "before" else Client
    c = cls(endpoint, "x" * 32, "process-fixture")
    instrument(c)
    entered = asyncio.Event()
    task = asyncio.create_task(scenario("kill", entered=entered))
    await asyncio.wait_for(entered.wait(), 5)
    if mode == "after":
        assert await c.aflush(5)
        assert c.diagnostics()["delivery_failed"] == 0
        assert c.diagnostics()["delivered"] >= 4
    print("ready", flush=True)
    await task


asyncio.run(main())
