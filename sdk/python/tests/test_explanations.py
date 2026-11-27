"""Real native adapter/callbacks + SYNTHETIC HTTP responses, never live provider evidence."""

import copy
import json

import httpx
import pytest
from agents import Agent, RunConfig, Runner
from agents.models.openai_responses import OpenAIResponsesModel
from agents.tracing import function_span, response_span, set_trace_processors, trace
from openai import AsyncOpenAI
from openai.types.responses import Response
from test_e2e import FIXTURES
from test_e2e import build as build
from test_e2e import receiver as receiver
from test_framework import Recorder

from nomi import Client
from nomi.integrations.openai_agents import instrument

FIXTURE = json.loads((FIXTURES / "explanations-response.json").read_text())


async def native_run(payload, *, content=True, disabled=False):
    requests = []

    async def reply(request):
        body = json.loads(request.content)
        # openai-agents 0.24 sends a random per-run cache key; it is not interference.
        body.pop("prompt_cache_key", None)
        requests.append(body)
        return httpx.Response(200, json=payload)

    # Explicit in-memory transport, dummy credential; there is no network route.
    async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
        async with AsyncOpenAI(
            api_key="fixture-not-a-credential", http_client=http
        ) as api:
            result = await Runner.run(
                Agent(name="fixture", model=OpenAIResponsesModel("fixture-model", api)),
                "unchanged-fixture-input",
                run_config=RunConfig(
                    trace_include_sensitive_data=content, tracing_disabled=disabled
                ),
            )
    return result.final_output, requests


def observations(view, category):
    return [
        r
        for e in view["explanations"]
        if e["category"] == category
        for r in e["representations"]
    ]


@pytest.mark.parametrize(
    "category,text,item_id",
    [
        ("assistant_commentary", "I am checking the local fixture.", "msg_commentary"),
        (
            "provider_reasoning_summary",
            "The supplied fixture has two matching entries.",
            "rs_summary",
        ),
        ("assistant_output", "There are two entries.", "msg_answer"),
    ],
)
async def test_native_explanation_e2e(receiver, category, text, item_id):
    baseline = Recorder()
    set_trace_processors([baseline])
    expected = await native_run(FIXTURE)
    recorded = Recorder()
    set_trace_processors([recorded])
    async with Client(
        receiver.endpoint, "x" * 32, "explanation", capture_content=True
    ) as c:
        instrument(c)
        actual = await native_run(FIXTURE)
        assert (
            actual == expected
        )  # results and complete provider request remain unchanged
        assert [e[0] for e in recorded.events] == [e[0] for e in baseline.events]
        assert await c.aflush()
        assert (
            c.diagnostics()["dropped"]
            == c.diagnostics()["delivery_failed"]
            == c.diagnostics()["callback_errors"]
            == 0
        )
    receiver.stop(kill=True)
    receiver.start()
    view = receiver.inspect()
    records = observations(view, category)
    assert len(records) == 1
    record = records[0]
    meta = record["event"]["metadata"]
    assert meta["content"] == {"state": "captured", "text": text}
    assert meta["item_id"] == item_id
    assert meta["response_id"] == FIXTURE["id"]
    assert meta["source_time"] == {
        "value": 1793556000.0,
        "scope": "response.created_at",
        "format": "unix_seconds",
    }
    assert meta["action_relationships"] == []
    assert record["event"]["time"] != "2026-11-01T00:00:00Z"
    assert record["received_at"]
    assert record["receipt_id"] in {r["id"] for r in view["receipts"]}
    assert any(o["span_id"] == record["event"]["span_id"] for o in view["operations"])
    assert receiver.inspect() == view


@pytest.mark.parametrize(
    "policy,upstream,disabled",
    [(False, True, False), (True, False, False), (True, True, True)],
)
async def test_explanation_disabled(receiver, policy, upstream, disabled):
    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "disabled", capture_content=policy
    ) as c:
        instrument(c)
        await native_run(FIXTURE, content=upstream, disabled=disabled)
        assert await c.aflush()
    view = receiver.inspect()
    if not upstream or disabled:
        assert view["explanations"] == []
    else:
        assert len(view["explanations"]) == 3
        assert all(
            r["event"]["metadata"]["content"]["reason"] == "inspector_policy"
            for e in view["explanations"]
            for r in e["representations"]
        )
    import base64

    raw = b"".join(base64.b64decode(r["payload_base64"]) for r in view["receipts"])
    assert b"checking the local fixture" not in raw
    assert b"two matching entries" not in raw


async def test_absence_is_not_fabricated(receiver):
    payload = copy.deepcopy(FIXTURE)
    del payload["output"][0]["phase"]
    payload["output"][1]["summary"] = []
    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "absent", capture_content=True
    ) as c:
        instrument(c)
        await native_run(payload)
        assert await c.aflush()
    view = receiver.inspect()
    assert observations(view, "assistant_commentary") == []
    assert observations(view, "provider_reasoning_summary") == []
    assert len(observations(view, "assistant_output")) == 2


@pytest.mark.parametrize("category", ["developer_plan", "developer_decision"])
async def test_developer_explanation(receiver, category):
    async with Client(
        receiver.endpoint, "x" * 32, "developer", capture_content=True
    ) as c:
        with c.operation("local-action") as action:
            c.explain(
                category,
                "Use the explicitly supplied local fixture.",
                source_time="2026-11-01T00:00:00Z",
                action_ids=[action],
            )
            c.explain(category, "Use the explicitly supplied local fixture.")
        assert await c.aflush()
    view = receiver.inspect()
    reps = observations(view, category)
    assert (
        len(reps) == 2 and len(view["explanations"]) == 2
    )  # equal text is not identity
    declared = next(r for r in reps if r["event"]["metadata"]["action_relationships"])
    meta = declared["event"]["metadata"]
    assert meta["origin"] == "application_provided"
    assert meta["source_time"]["value"] == "2026-11-01T00:00:00Z"
    assert meta["action_relationships"] == [
        {"kind": "application_declared", "action_id": action}
    ]
    assert declared["event"]["span_id"] == action
    other = next(r for r in reps if not r["event"]["metadata"]["action_relationships"])
    assert other["event"]["metadata"]["source_time"] is None


async def test_repeated_representations_and_order(receiver):
    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "repeat", capture_content=True
    ) as c:
        instrument(c)
        with trace("repeated fixture"):
            # Actual tracing objects, synthetic parsed response representations.
            with response_span() as s:
                s.span_data.response = Response.model_validate(FIXTURE)
            with response_span() as s:
                s.span_data.response = Response.model_validate(FIXTURE)
        assert await c.aflush()
    view = receiver.inspect()
    assert len(view["explanations"]) == 3
    assert all(len(e["representations"]) == 2 for e in view["explanations"])
    assert (
        len({r["event"]["span_id"] for r in observations(view, "assistant_commentary")})
        == 2
    )
    ordered = sorted(
        (
            r["event"]["metadata"]
            for e in view["explanations"]
            for r in e["representations"]
        ),
        key=lambda m: m["output_index"],
    )
    assert [m["output_index"] for m in ordered] == [0, 0, 1, 1, 2, 2]
    assert all(m["action_relationships"] == [] for m in ordered)


async def test_large_field_does_not_erase_siblings(receiver):
    payload = copy.deepcopy(FIXTURE)
    payload["output"][0]["content"][0]["text"] = "large-" + "🙂" * 40000
    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "large", capture_content=True
    ) as c:
        instrument(c)
        await native_run(payload)
        meta = c.metadata(
            {
                "type": "function",
                "name": "small-tool",
                "input": "useful-small-input",
                "output": "x" * 100000,
                "usage": {"input_tokens": 9007199254740993},
            }
        )
        assert meta["source_data"]["input"] == "useful-small-input"
        assert meta["name"] == "small-tool"
        assert meta["usage"]["input_tokens"] == 9007199254740993
        assert meta["field_limits"]["source_data.output"]["state"] in (
            "omitted",
            "truncated",
        )
        with trace("large-tool"):
            with function_span("large-tool") as native:
                native.span_data.input = "small tool input"
                native.span_data.output = "large tool result" * 20000
        with c.operation("manual-large"):
            c.explain("developer_plan", "x" * 100000)
        assert await c.aflush()
        assert c.diagnostics()["dropped"] == c.diagnostics()["delivery_failed"] == 0
    view = receiver.inspect()
    tool_metadata = []
    for operation in view["operations"]:
        for terminal in operation["terminals"]:
            for attr in terminal.get("attributes", []):
                if attr["key"] == "inspector.source_json":
                    meta = json.loads(attr["value"]["stringValue"])
                    if meta.get("name") == "large-tool":
                        tool_metadata.append(meta)
    assert tool_metadata[0]["source_data"]["input"] == "small tool input"
    assert tool_metadata[0]["field_limits"]["source_data.output"]["state"] in (
        "truncated",
        "omitted",
    )
    assert (
        observations(view, "assistant_commentary")[0]["event"]["metadata"]["content"][
            "state"
        ]
        == "truncated"
    )
    assert (
        observations(view, "provider_reasoning_summary")[0]["event"]["metadata"][
            "content"
        ]["text"]
        == "The supplied fixture has two matching entries."
    )
    assert (
        observations(view, "developer_plan")[0]["event"]["metadata"]["content"]["state"]
        == "truncated"
    )


@pytest.mark.parametrize("opt_in,allowed", [(False, True), (True, False)])
async def test_manual_policy(receiver, opt_in, allowed):
    async with Client(
        receiver.endpoint, "x" * 32, "manual-policy", capture_content=opt_in
    ) as c:
        with c.operation("scope"):
            c.explain("developer_decision", "private decision", content_allowed=allowed)
        assert await c.aflush()
    rep = observations(receiver.inspect(), "developer_decision")[0]
    assert rep["event"]["metadata"]["content"]["state"] == "omitted"
    assert "text" not in rep["event"]["metadata"]["content"]


async def test_generation_output_is_not_internal_reasoning(receiver):
    from agents.models.openai_chatcompletions import OpenAIChatCompletionsModel

    payload = {
        "id": "chat_fixture",
        "object": "chat.completion",
        "created": 1793556000,
        "model": "fixture-model",
        "choices": [
            {
                "index": 0,
                "finish_reason": "stop",
                "message": {
                    "role": "assistant",
                    "content": "ordinary assistant content",
                    "reasoning_content": "untyped extension is not a summary",
                },
            }
        ],
        "usage": {"prompt_tokens": 3, "completion_tokens": 4, "total_tokens": 7},
    }

    async def reply(request):
        return httpx.Response(200, json=payload)

    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "chat", capture_content=True
    ) as c:
        instrument(c)
        async with httpx.AsyncClient(transport=httpx.MockTransport(reply)) as http:
            async with AsyncOpenAI(
                api_key="fixture-not-a-credential", http_client=http
            ) as api:
                await Runner.run(
                    Agent(
                        name="fixture",
                        model=OpenAIChatCompletionsModel("fixture-model", api),
                    ),
                    "input",
                )
        assert await c.aflush()
    view = receiver.inspect()
    rep = observations(view, "assistant_output")[0]["event"]["metadata"]
    assert rep["content"]["text"] == "ordinary assistant content"
    assert rep["response_id"] is None and rep["source_time"] is None
    assert rep["source_surface"] == "GenerationSpanData.output"
    assert not observations(view, "provider_reasoning_summary")
    assert not observations(view, "assistant_commentary")


def test_compatibility_preflight_and_rejection(monkeypatch):
    from test_framework import client

    from nomi import compatibility
    from nomi.compatibility import openai_agents_support

    assert openai_agents_support()["supported"]
    versions = {"openai-agents": "0.4.2", "openai": "2.54.0", "pydantic": "2.14.2"}
    monkeypatch.setattr(compatibility, "version", lambda key: versions[key])
    assert not openai_agents_support()["supported"]
    with client() as c:
        assert instrument(c) is None  # off, not raised into the app
        with pytest.raises(RuntimeError, match="untested dependency"):
            instrument(c, strict=True)
        assert c._processor is None


async def test_unsupported_blocks_and_bounded_scan(receiver):
    payload = copy.deepcopy(FIXTURE)
    payload["output"][0]["content"] = [
        {"type": "refusal", "refusal": "fixture refusal"}
    ]
    payload["output"][1]["summary"] = []
    set_trace_processors([])
    async with Client(
        receiver.endpoint, "x" * 32, "unsupported", capture_content=True
    ) as c:
        instrument(c)
        await native_run(payload)
        assert await c.aflush()
    view = receiver.inspect()
    assert not observations(view, "assistant_commentary")
    assert not observations(view, "provider_reasoning_summary")
    details = []
    for op in view["operations"]:
        for terminal in op["terminals"]:
            for attr in terminal.get("attributes", []):
                if attr["key"] == "inspector.source_json":
                    capture = json.loads(attr["value"]["stringValue"]).get(
                        "explanation_capture"
                    )
                    if capture:
                        details.append(capture)
    assert details[0]["unsupported_blocks"] == 1
    assert details[0]["empty_reasoning_summaries"] == 1


def test_explanation_scan_limit_is_explicit():
    from test_framework import client

    from nomi.integrations.explanations import observe

    payload = copy.deepcopy(FIXTURE)
    payload["output"][1]["summary"] = [{"type": "summary_text", "text": "entry"}] * 70
    set_trace_processors([])
    with client(capture_content=True) as c:
        c._send = lambda kind, payload: True
        with trace("scan"):
            with response_span() as span:
                span.span_data.response = Response.model_validate(payload)
                coverage = observe(c, span, span.span_data.response)
        assert coverage["scan_limited"] is True
        assert coverage["emitted"] == 64
