"""Interpret only explicitly typed exposed content; never infer internal reasoning."""

from typing import Any

from nomi.client import wire_id
from nomi.content import encoded


def observe(client, span, response, trace=None, parent=None):
    """`trace`/`parent`: the wire trace and parent the span was mapped to, if any."""
    data = span.span_data
    if data.type not in ("response", "generation"):
        return None
    surface = (
        "ResponseSpanData.response.output"
        if data.type == "response"
        else "GenerationSpanData.output"
    )
    response_id = getattr(response, "id", None)
    created = getattr(response, "created_at", None)
    output = (
        getattr(response, "output", None) if data.type == "response" else data.output
    )
    coverage: dict[str, Any] = {
        "surface": surface,
        "availability": "absent_or_upstream_disabled" if output is None else "observed",
        "commentary": "requires_explicit_phase",
        "reasoning": "summary_text_only",
        "emitted": 0,
        "unsupported_items": 0,
        "unsupported_blocks": 0,
        "empty_reasoning_summaries": 0,
        "native_causal_action_links": "unavailable",
    }
    if output is None:
        return coverage
    # Limit scanned items and total emitted blocks independently of response size.
    emitted = 0
    block_limited = False
    for i, item in enumerate(output[:64]):
        item = item.model_dump() if hasattr(item, "model_dump") else item
        if not isinstance(item, dict):
            coverage["unsupported_items"] += 1
            continue
        kind = item.get("type")
        category = None
        if kind == "reasoning":
            category = "provider_reasoning_summary"
            blocks = item.get("summary") or []
            if not blocks:
                coverage["empty_reasoning_summaries"] += 1
            field_name = "summary"
        elif item.get("role") == "assistant" and kind in ("message", None):
            category = (
                "assistant_commentary"
                if item.get("phase") == "commentary"
                else "assistant_output"
            )
            blocks = item.get("content") or []
            if isinstance(blocks, str):
                blocks = [{"type": "output_text", "text": blocks}]
            field_name = "content"
        else:
            coverage["unsupported_items"] += 1
            continue
        block_limited |= len(blocks) > 64
        for j, block in enumerate(blocks[:64]):
            if (
                not isinstance(block, dict)
                or block.get("type")
                != ("summary_text" if kind == "reasoning" else "output_text")
                or not isinstance(block.get("text"), str)
            ):
                coverage["unsupported_blocks"] += 1
                continue
            if emitted == 64:
                break
            path = f"output[{i}].{field_name}[{j}]"
            item_id = item.get("id")
            # Identity uses supplied IDs where possible, never text equality. Scope
            # fallback prevents anonymous equal text from becoming one message.
            key = [surface, response_id or span.span_id, item_id or i, category, j]
            details = {
                "explanation_id": wire_id(encoded(key), 16),
                "category": category,
                "origin": "model_response",
                "source_surface": surface,
                "source_path": path,
                "provider_trace_id": span.trace_id,
                "provider_span_id": span.span_id,
                "provider_parent_id": span.parent_id,
                "response_id": response_id,
                "message_id": item_id if kind != "reasoning" else None,
                "item_id": item_id,
                "output_index": i,
                "content_index": j,
                "source_type": kind,
                "source_phase": item.get("phase"),
                "source_time": None
                if created is None
                else {
                    "value": created,
                    "scope": "response.created_at",
                    "format": "unix_seconds",
                },
                "action_relationships": [],
            }
            client._explanation(
                trace or wire_id(span.trace_id, 16),
                wire_id(span.span_id, 8),
                parent
                if parent is not None
                else (wire_id(span.parent_id, 8) if span.parent_id else ""),
                details,
                block["text"],
            )
            emitted += 1
        if emitted == 64:
            break
    coverage["emitted"] = emitted
    coverage["scan_limited"] = len(output) > 64 or emitted == 64 or block_limited
    return coverage
