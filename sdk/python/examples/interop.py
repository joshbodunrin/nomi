"""Synthetic profile parity fixture. No framework or provider calls."""

import json
import os
import time
import uuid

from nomi import Client, declared_link, declared_session, declared_trigger

trace = uuid.uuid4().hex
spans = [uuid.uuid4().hex[:16] for _ in range(5)]
options = {"delivery": os.environ.get("DELIVERY", "async")}
if options["delivery"] == "durable":
    options["spool_directory"] = os.environ["SPOOL"]
    options["rotate_token"] = os.environ.get("ROTATE_TOKEN") == "1"
with Client.from_home(
    os.environ["NOMI_HOME"], "python-example", **options
) as client:
    for index, kind in enumerate(
        ["manual", "response", "function", "manual", "manual"]
    ):
        metadata = {
            "type": kind,
            "framework": "manual/1",
            "workflow_name": "interop-ledger",
            "session": declared_session(
                "interop-app",
                "synthetic-session",
                turn_id="turn-1",
                turn_order=9007199254740993,
            ),
            "content_policy": "metadata_only",
            "omitted": "inputs_outputs_error_details_and_unknown_fields",
            "client_durable": options["delivery"] == "durable",
            "sampling": "no_inspector_sampling; upstream_unknown",
        }
        if index == 0:
            metadata["trigger"] = declared_trigger("synthetic", "interop")
        if index == 3:
            metadata["action_relationships"] = [
                declared_link(spans[2], type="retry_of", label="declared fixture retry")
            ]
        if kind == "response":
            metadata.update(
                model="synthetic-model",
                response_id="synthetic-response",
                usage={"input_tokens": 9007199254740993, "output_tokens": 0},
            )
        parent = spans[0] if index else ""
        client.lifecycle(
            "start",
            trace,
            spans[index],
            parent,
            metadata,
            timestamp="2026-11-01T08:00:00Z",
        )
        if os.environ.get("KILL_AFTER_START"):
            print(json.dumps({"trace_id": trace}), flush=True)
            time.sleep(120)
        if index == 4:
            continue
        client.completed(
            trace,
            spans[index],
            parent,
            "2026-11-01T08:00:00Z",
            "2026-11-01T08:00:01Z",
            metadata,
            error=index in (2, 3),
            success=index in (0, 1),
        )
        if index == 3:
            client.lifecycle("cancelled", trace, spans[index], parent, metadata)
        if index == 1:
            for i, category in enumerate(
                [
                    "developer_plan",
                    "developer_decision",
                    "assistant_commentary",
                    "provider_reasoning_summary",
                    "assistant_output",
                ]
            ):
                client.lifecycle(
                    "explanation",
                    trace,
                    spans[index],
                    parent,
                    {
                        "explanation_version": 1,
                        "explanation_id": f"explain-{i}",
                        "category": category,
                        "origin": "application_provided"
                        if category.startswith("developer")
                        else "model_response",
                        "source_surface": "synthetic_interoperability_fixture",
                        "source_time": None,
                        "content_policy": "metadata_only",
                        "content": {"state": "omitted", "reason": "inspector_policy"},
                        "action_relationships": [
                            {
                                "action_id": spans[index],
                                "kind": "application_declared",
                            }
                        ],
                    },
                )
    assert client.flush(20), client.diagnostics()
    assert client.diagnostics()["delivery_failed"] == 0
print(json.dumps({"trace_id": trace, "delivery": options["delivery"]}))
