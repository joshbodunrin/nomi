"""The parity scenario, Python side. Every action here has the same action, in the
same order, in scenario.mjs; the parity test runs both against a real nomi home and
compares what was stored. Keep the two files in step."""

import asyncio
import json
import os
import uuid
from datetime import datetime, timedelta, timezone

import anthropic
import openai

from nomi import (
    Observer,
    declared_action,
    declared_context,
    declared_external_id,
    declared_link,
    declared_run_link,
    declared_session,
    declared_trigger,
)

URL = os.environ["APP_MODEL_URL"]
LONG = "START sk-abcdefghijklmnop1234 " + "lorem ipsum é漢\U0001f600 " * 3000 + " password=hunter2hunter2 END"
MODEL = "claude-sonnet-5-5"
QUESTION = [{"role": "user", "content": "where is A-1?"}]
TOOLS = [{"name": "lookup_order", "description": "Look up an order.",
          "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}}}]


class OrderNotFound(Exception):
    pass


class RateLimitWait(Exception):
    pass


class Stopped(Exception):
    pass


def keep(data):
    return {k: v for k, v in data.items() if k != "customer_email"}


observer = Observer.from_env("parity-app", project="parity", agent="scenario", prefix="APP_NOMI",
                             expected=(RateLimitWait,), metadata_filter=keep)
claude = anthropic.Anthropic(api_key="fixture", base_url=URL, max_retries=0)
gpt = openai.OpenAI(api_key="fixture", base_url=URL + "/v1", max_retries=0)


def nested():
    with observer.observe("handle_ticket", {"ticket": "T-42", "attempt": 1, "customer_email": "a@example.com"},
                          workflow="support", group="ticket-42", step="resolve"):
        with observer.observe("lookup"):
            with observer.observe("inner", {"depth": 2}):
                pass
        reply = observer.anthropic(claude.messages.create, dict(
            model=MODEL, max_tokens=64, system="You answer order questions.", messages=QUESTION, tools=TOOLS))
        call = reply.content[0]
        with observer.tool(call.name, call.input, action_id="lookup:A-1", attempt="1") as handle:
            handle.result("order A-1: delivered")
            handle.effect("completed", "orders:A-1")
        observer.anthropic(claude.messages.create, dict(
            model=MODEL, max_tokens=64, system="You answer order questions.", tools=TOOLS,
            messages=QUESTION + [{"role": "assistant", "content": "Looking it up."},
                                 {"role": "user", "content": "order A-1: delivered"}]))
        observer.decision("refund_issued", "order 81, password=hunter2hunter2")
        observer.decision("validator_rejected_draft", "tone", kind="issue")
        observer.update({"stage": "done", "customer_email": "b@example.com"})
        observer.explain("developer_plan", "Answer from the order system.", action_ids=["lookup:A-1"],
                         source_time="2026-11-01T12:00:00Z")


def errors():
    try:
        with observer.observe("failing_turn", workflow="support", step="fail"):
            try:
                with observer.tool("lookup_order", {"order_id": "A-404"}):
                    raise OrderNotFound("order A-404 not found, api_key=abcdefgh12345678")
            except OrderNotFound:
                pass
            observer.anthropic(claude.messages.create, dict(model=MODEL, max_tokens=64, messages=QUESTION))
    except anthropic.APIStatusError:
        pass


def effects():
    with observer.observe("refund", workflow="support", step="refund"):
        try:
            with observer.tool("issue_refund", {"order": 81, "amount": 20}, action_id="refund:81", attempt="1"):
                raise OrderNotFound("declined")
        except OrderNotFound:
            pass
        try:
            with observer.tool("issue_refund", {"order": 81, "amount": 20}, action_id="refund:81", attempt="2") as handle:
                handle.effect("unknown", "payments:pending")
                raise OrderNotFound("timed out")
        except OrderNotFound:
            pass
        with observer.tool("issue_refund", {"order": 81, "amount": 20}, action_id="refund:81", attempt="3") as handle:
            handle.result({"id": "r-9", "amount": 20})
            handle.effect("committed", "payments:r-9", authority="payments")
        with observer.tool("issue_refund", action_id="refund:81", attempt="4") as handle:
            handle.reused("payments", "refund", "r-9")
        with observer.tool("send_email", {"to": "customer"}) as handle:
            handle.result("sent")


def expected():
    try:
        with observer.observe("paused", workflow="support", step="wait"):
            raise RateLimitWait("retry at 10:00")
    except RateLimitWait:
        pass


def cancelled():
    try:
        with observer.observe("stopped_run", workflow="support", step="stop"):
            with observer.observe("stopped_step") as inner:
                inner["status"] = "cancelled"
                raise Stopped("the user stopped it")
    except Stopped:
        pass
    try:
        with observer.observe("cancelled_run", workflow="support", step="cancel"):
            raise asyncio.CancelledError()
    except asyncio.CancelledError:
        pass


def models():
    with observer.observe("models", workflow="support", step="models"):
        with observer.model_call("llama-3-8b", provider="ollama", input=LONG, instructions="be brief",
                                 max_output_tokens=128) as call:
            call.finish("short reply é漢\U0001f600", reasoning="thinking " * 10,
                        usage={"prompt_eval_count": 7, "eval_count": 3, "load_duration": 99},
                        returned_model="llama-3-8b-q4", response_id="local-1", status="stop")
        with observer.model_call("llama-3-8b", input=[{"role": "user", "content": "token Bearer abcdefghijklmnop.qrst"}],
                                 name="long_reply") as call:
            call.finish(LONG, usage={})
        with observer.model_call(None, name="never_finished"):
            pass
        observer.chat_completions(gpt.chat.completions.create, dict(
            model="gpt-5", max_completion_tokens=32, messages=[{"role": "user", "content": "hi"}]))
        stream = observer.chat_completions(gpt.chat.completions.create, dict(
            model="gpt-5", messages=[{"role": "user", "content": "hi"}], stream=True), provider="openrouter")
        for _ in stream:
            pass
        observer.responses(gpt.responses.create, dict(model="gpt-5", instructions="be brief", input="hi", max_output_tokens=40))
        stream = observer.anthropic(claude.messages.create, dict(model=MODEL, max_tokens=64, messages=QUESTION, stream=True))
        for _ in stream:
            pass
        observer.anthropic(claude.messages.create, dict(model=MODEL, max_tokens=8, messages=QUESTION))


def history(turns, size):
    return [{"role": "assistant", "content": [{"type": "output_text", "text": f"reply {i} " + "x" * size}],
             "type": "message", "status": "completed"} if i % 2 else {"role": "user", "content": f"question {i} " + "y" * size}
            for i in range(turns)]


def adapter():
    # A later turn of a framework conversation: the model call's input is the history
    # passed back in, a list. Sent as the OpenAI Agents adapter sends a model call: a
    # start event before the call, then the end through client.metadata. Over one
    # field's size bound; over the event's structure bound only (the reply in many
    # parts), its text within the text bound; and over it with its text not.
    client = observer.client
    small = [{"role": "user", "content": f"q{i}"} for i in range(44)]
    latest = {"role": "user", "content": "the latest question"}
    for items, parts in (([*history(7, 600), latest], 1), ([*small[:29], latest], 20), ([*small, latest], 1)):
        # A quarter second apart: JavaScript's clock reads in milliseconds.
        began = datetime.now(timezone.utc)
        trace, span, start, end = uuid.uuid4().hex, uuid.uuid4().hex[:16], began.isoformat(), (began + timedelta(milliseconds=250)).isoformat()
        client.lifecycle("start", trace, span, "", client.metadata({"type": "response", "model": "gpt-5"}), start)
        output = [{"type": "message", "role": "assistant", "content": [{"type": "output_text", "text": f"ok {n}"} for n in range(parts)]}]
        meta = client.metadata({"type": "response", "model": "gpt-5", "input": items, "output": output,
                                "usage": {"input_tokens": 100, "output_tokens": 10}})
        client.completed(trace, span, "", start, end, meta, error=False)


def declared():
    client = observer.client
    identity = declared_external_id("my-service", "assignment", "task-42")
    with client.operation(
        "process ticket",
        workflow_name="triage",
        session=declared_session("support-app", "ticket-42", turn_id="turn-a", turn_order=3),
        trigger=declared_trigger("webhook", "ticket.created", excerpt="Synthetic ticket"),
        run_context=declared_context(task_title="Refund order 81", task_summary="private summary", outcome="refunded"),
        external_ids=[identity],
        run_relationships=[declared_run_link("retry_of", declared_external_id("my-service", "assignment", "task-41"))],
        agent_name="triage",
    ):
        with client.operation(
            "retry lookup",
            action_relationships=[declared_link("0123456789abcdef", type="retry_of", label="application retry")],
            logical_action=declared_action("lookup:1", "2", "execution", result="completed",
                                           effect={"state": "committed", "authority": "orders", "reference": "o-1"}),
        ):
            pass


def idle():
    observer.idle("rate_limited", datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc))
    observer.idle("no_work")


for step in (nested, errors, effects, expected, cancelled, models, adapter, declared, idle):
    step()
flushed = observer.close(timeout=10)
d = observer.diagnostics()
print(json.dumps({"flushed": flushed, "delivered": d["delivered"], "lost": d["lost_since_boot"],
                  "callback_errors": d["callback_errors"], "notes": d["setup_notes"]}))
