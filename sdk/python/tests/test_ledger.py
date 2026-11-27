import json

import pytest
from agents import Agent, Runner
from agents.tracing import set_trace_processors
from scenarios import FakeModel
from test_framework import Recorder, client

from nomi import declared_link, declared_session, declared_trigger
from nomi.integrations.openai_agents import instrument


def test_declarations_and_manual_emission():
    session = declared_session(
        "app", "session", turn_id="turn", turn_order=9007199254740993
    )
    trigger = declared_trigger("webhook", "ticket", excerpt="private excerpt")
    link = declared_link("1111111111111111", type="retry_of", label="retry")
    with client() as c:
        captured = []
        c.lifecycle = lambda *args: captured.append(args)
        with c.operation(
            "root",
            session=session,
            trigger=trigger,
            workflow_name="flow",
            action_relationships=[link],
        ):
            pass
        meta = captured[0][4]
        assert meta["session"] == session
        assert "excerpt" not in meta["trigger"]
        assert meta["action_relationships"] == [link]
        assert meta["framework"] == "manual/1"
    with pytest.raises(ValueError):
        declared_session("app", "s", turn_order=True)
    with pytest.raises(ValueError):
        declared_session("é" * 65, "s")
    with pytest.raises(ValueError):
        declared_link("span", type="inferred")
    with pytest.raises(ValueError):
        declared_trigger("webhook", "x", excerpt="x" * 257)


async def test_executed_deterministic_native_handoff():
    async def run_once():
        destination = Agent(name="billing", model=FakeModel())
        source = Agent(
            name="triage",
            model=FakeModel("transfer_to_billing"),
            handoffs=[destination],
        )
        return (await Runner.run(source, "fixture-input")).final_output

    baseline = Recorder()
    set_trace_processors([baseline])
    expected = await run_once()
    recorder = Recorder()
    set_trace_processors([recorder])
    with client() as c:
        emitted = []
        original = c.metadata
        c.metadata = lambda data: (emitted.append(data.copy()), original(data))[1]
        instrument(c)
        assert await run_once() == expected == "fixture-answer"
        assert c.diagnostics()["callback_errors"] == 0
    ends = [e[1]["span_data"] for e in recorder.events if e[0] == "span_end"]
    handoffs = [e for e in ends if e["type"] == "handoff"]
    assert handoffs == [
        {"type": "handoff", "from_agent": "triage", "to_agent": "billing"}
    ]
    assert any(
        e.get("from_agent") == "triage" and e.get("to_agent") == "billing"
        for e in emitted
    )
    assert [e[0] for e in recorder.events] == [e[0] for e in baseline.events]
    # Only fixed harmless source data is recorded; no IDs, clocks, or credentials.
    assert json.dumps(handoffs)
