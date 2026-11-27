"""Metadata mapping for synchronous Responses results.

response_metadata never reads output bodies; response_text does, and is only
called when the application opted in to content capture.
"""

import re
from typing import Any


def response_metadata(response):
    usage = getattr(response, "usage", None)
    counts: dict[str, Any] = {}
    for key in ("input_tokens", "output_tokens", "total_tokens"):
        value = getattr(usage, key, None)
        if type(value) is int and 0 <= value < 2**63:
            counts[key] = value
    for group, category in (
        ("input_tokens_details", "cached_tokens"),
        ("output_tokens_details", "reasoning_tokens"),
    ):
        value = getattr(getattr(usage, group, None), category, None)
        if type(value) is int and 0 <= value < 2**63:
            counts[group] = {category: value}
    result = {
        "usage": counts,
        "usage_state": "reported" if usage is not None else "missing",
    }
    for key, attr in (
        ("returned_model", "model"),
        ("model", "model"),
        ("response_id", "id"),
        ("status", "status"),
    ):
        value = getattr(response, attr, None)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,160}", value):
            result[key] = value
    return result


def response_text(response):
    """Reply text from output_text, else from output message parts; None if absent."""
    text = getattr(response, "output_text", None)
    if isinstance(text, str):
        return text
    parts = []
    for item in getattr(response, "output", None) or ():
        for part in getattr(item, "content", None) or ():
            value = getattr(part, "text", None)
            if isinstance(value, str):
                parts.append(value)
    return "".join(parts) if parts else None
