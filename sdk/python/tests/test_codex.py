"""Synthetic JSON stdout evidence; no Codex executable/model access."""

import copy
import threading

from nomi.integrations.codex import CodexEventObserver


class Recording:
    capture_content = True

    def __init__(self):
        self.events = []

    def lifecycle(self, kind, trace, span, parent="", metadata=None, timestamp=None):
        self.events.append((kind, span, parent, metadata))

    def completed(self, trace, span, parent, start, end, metadata, **status):
        self.events.append(("terminal", span, parent, metadata, status))

    def diagnostics(self):
        return {}


def observer(client, **kw):
    return CodexEventObserver(
        client, invocation_id="fixture", cli_version="0.153.0", **kw
    )


def test_stable_items_exact_usage_duplicates_and_separate_process_outcome():
    c = Recording()
    o = observer(c, capture_content=True)
    events = [
        {"type": "thread.started", "thread_id": "synthetic"},
        {"type": "turn.started"},
        {
            "type": "item.started",
            "item": {"id": "a", "type": "command_execution", "status": "in_progress"},
        },
        {
            "type": "item.updated",
            "item": {
                "id": "a",
                "type": "command_execution",
                "aggregated_output": "partial",
            },
        },
        {
            "type": "item.completed",
            "item": {
                "id": "a",
                "type": "command_execution",
                "status": "failed",
                "exit_code": 1,
            },
        },
        {
            "type": "turn.completed",
            "usage": {
                "input_tokens": 9007199254740993,
                "cached_input_tokens": 2,
                "output_tokens": 7,
            },
        },
    ]
    before = copy.deepcopy(events)
    for e in events:
        o.observe_event(e)
        o.observe_event(e)
    o.finish(exit_code=0)
    o.finish(exit_code=0)
    o.finish(exit_code=3)
    o.observe_event({"type": "error"})
    assert o.close(2)
    assert events == before
    tool = [x for x in c.events if x[3].get("type") == "function"]
    assert len({x[1] for x in tool}) == 1
    assert len([x for x in tool if x[0] == "terminal"]) == 1
    assert [x for x in tool if x[0] == "terminal"][0][4]["error"]
    turns = [
        x for x in c.events if x[0] == "terminal" and x[3].get("type") == "codex_turn"
    ]
    assert len(turns) == 1
    assert turns[0][3]["usage"]["input_tokens"] == 9007199254740993
    assert not turns[0][4]["success"]
    assert c.events[-1][4]["success"]
    assert o.diagnostics()["conflicting_finish"] == 1
    assert o.diagnostics()["late"] == 1


def test_multiple_turns_and_incomplete_child_on_cancel():
    c = Recording()
    o = observer(c)
    for _ in range(2):
        o.observe_event({"type": "turn.started"})
        o.observe_event({"type": "turn.completed", "usage": {"input_tokens": 4}})
    o.observe_event(
        {"type": "item.started", "item": {"id": "open", "type": "command_execution"}}
    )
    o.finish(cancelled=True, exit_code=-15)
    assert o.close(2)
    assert (
        len(
            [
                x
                for x in c.events
                if x[0] == "terminal" and x[3].get("type") == "codex_turn"
            ]
        )
        == 2
    )
    assert not any(
        x[0] == "terminal" and x[3].get("type") == "function" for x in c.events
    )
    assert c.events[-1][0] == "cancelled"


def test_policy_detaches_unknowns_and_preserves_truncation():
    c = Recording()
    o = observer(c, capture_content=True)
    event = {
        "type": "item.completed",
        "item": {"id": "r", "type": "reasoning", "text": "x" * 20000},
    }
    o.observe_event(event, original_bytes=b"x" * 5000)
    event["item"]["text"] = "mutated"
    o.observe_event({"type": "future.secret", "unknown": {"value": "bounded"}})
    o.finish()
    assert o.close(2)
    explanation = next(x[3] for x in c.events if x[0] == "explanation")
    assert explanation["content"]["state"] == "truncated"
    assert explanation["content"]["text"].startswith("x")
    assert o.diagnostics()["unknown"] == 1
    c = Recording()
    o = observer(c)
    o.observe_event(
        {
            "type": "item.completed",
            "item": {"id": "r", "type": "reasoning", "text": "SECRET"},
        },
        original_bytes=b"SECRET",
    )
    o.finish()
    assert o.close(2)
    assert "SECRET" not in repr(c.events)
    assert (
        next(x[3] for x in c.events if x[0] == "explanation")["content"]["state"]
        == "omitted"
    )


def test_pressure_factory_failure_unknown_version_and_bound():
    gate = threading.Event()
    c = Recording()

    def factory():
        gate.wait(2)
        return c

    o = CodexEventObserver(
        factory=factory,
        invocation_id="pressure",
        cli_version="next",
        queue_size=1,
        max_events=2,
    )
    for _ in range(30):
        o.observe_event({"type": "turn.started"})
    o.finish(timed_out=True)
    assert o.diagnostics()["dropped"] == 29
    gate.set()
    assert o.close(2)
    assert o.diagnostics()["unknown"] == 1
    assert not any(
        x[0] == "start" and x[3].get("type") == "codex_turn" for x in c.events
    )

    def bad():
        raise RuntimeError("private error")

    o = CodexEventObserver(factory=bad, invocation_id="bad", cli_version="0.153.0")
    o.observe_event({"type": "turn.started"})
    o.finish()
    assert o.close(2)
    assert o.diagnostics()["errors"] >= 1


def test_unknown_version_factory_policy_and_no_synthetic_start():
    c = Recording()
    o = observer(c)
    o.observe_event(
        {"type": "item.completed", "item": {"id": "only-end", "type": "web_search"}}
    )
    o.observe_event(["malformed"])
    o.finish(exit_code=-9, signal=9)
    assert o.close(2)
    starts = [x for x in c.events if x[0] == "start"]
    assert len(starts) == 1  # application invocation only
    terminal = [x for x in c.events if x[0] == "terminal" and x[1] != o.span_id][0]
    assert not terminal[4]["success"]
    assert o.diagnostics()["errors"] == 1
    assert c.events[-1][3]["process_outcome"]["signal"] == 9
    c = Recording()
    c.capture_content = False
    o = CodexEventObserver(
        factory=lambda: c,
        invocation_id="policy",
        cli_version="0.153.0",
        capture_content=True,
    )
    o.observe_event({"type": "error", "message": "PRIVATE"})
    o.finish()
    assert o.close(2)
    assert not c.events
    assert o.diagnostics()["errors"] >= 1


def test_large_structured_unknown_retains_omission_evidence():
    c = Recording()
    o = observer(c, capture_content=True)
    o.observe_event({"type": "future", "a": list(range(100)), "b": list(range(100))})
    o.finish()
    assert o.close(2)
    evidence = next(x[3]["native_evidence"] for x in c.events if x[0] == "producer")
    assert evidence["content"]["state"] == "omitted"
    assert evidence["content"]["reason"] == "record_structure_budget"


def test_raw_formatting_differences_do_not_duplicate_usage_terminals():
    c = Recording()
    o = observer(c, capture_content=True)
    event = {"type": "turn.completed", "usage": {"input_tokens": 5}}
    o.observe_event(
        event, original_bytes=b'{"type":"turn.completed","usage":{"input_tokens":5}}'
    )
    o.observe_event(
        event,
        original_bytes=b'{ "type": "turn.completed", "usage": {"input_tokens": 5} }',
    )
    o.finish(exit_code=0)
    assert o.close(2)
    assert (
        len(
            [
                x
                for x in c.events
                if x[0] == "terminal" and x[3].get("type") == "codex_turn"
            ]
        )
        == 1
    )
    producer = [x for x in c.events if x[0] == "producer"]
    assert len(producer) == 2
    assert producer[1][3]["duplicate_semantic_representation"]
