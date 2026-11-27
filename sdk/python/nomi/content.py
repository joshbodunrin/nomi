"""Per-field budgets preserve small siblings; no arbitrary object stringification."""

import json
import re
from itertools import islice
from typing import Any

# Best-effort masking of common credential shapes; not a secret detector.
_SECRETS = re.compile(
    r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----"
    r"|\bsk-[A-Za-z0-9_-]{16,}"
    r"|\bgh[pousr]_[A-Za-z0-9]{30,}"
    r"|\bxox[abprs]-[A-Za-z0-9-]{10,}"
    r"|\bAKIA[0-9A-Z]{16}\b"
    r"|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
    r"|(?i:\bbearer\s+)[A-Za-z0-9._~+/=-]{16,}"
    r"|(?i:(?<![A-Za-z0-9])(?:api[_-]?key|access[_-]?token|secret|password|passwd)"
    r"[\"']?\s*[:=]\s*[\"']?)[^\s\"',;]{8,}",
    re.DOTALL,
)


def redact(text):
    """Return (text, count) with credential-shaped substrings replaced."""
    count = 0

    def mask(match):
        nonlocal count
        count += 1
        value = match.group(0)
        # Keep a key=/bearer prefix so the reader still knows what was removed.
        prefix = re.match(
            r"(?i)(bearer\s+|[^:=]*[:=]\s*[\"']?)", value
        ) if not value.startswith(("-----", "sk-", "gh", "xox", "AKIA", "eyJ")) else None
        return (prefix.group(0) if prefix else "") + "[redacted]"

    return _SECRETS.sub(mask, text), count


def redact_structure(value):
    """Redact every string in a bounded JSON-like structure; returns (value, count)."""
    total = 0

    def walk(item):
        nonlocal total
        if type(item) is str:
            text, n = redact(item)
            total += n
            return text
        if type(item) in (list, tuple):
            return [walk(x) for x in item]
        if type(item) is dict:
            return {k: walk(v) for k, v in item.items()}
        return item

    return walk(value), total


def captured_text(value, limit):
    """Bounded, redacted text with its capture state; JSON for non-string values.

    Long text keeps its start and its end with a marker between them: the end is
    often what explains a failure (a reply that ran away, a prompt's last turn).
    """
    if not isinstance(value, str):
        try:
            value = encoded(value)
        except (TypeError, ValueError, RecursionError):
            return {"state": "omitted", "reason": "unsupported_source_structure"}
    original = len(value)
    # Redaction cost stays bounded: at most about twice the budget is ever scanned.
    text, redactions = redact(value[: limit * 2])
    retained, info = field(text, limit)
    if info["state"] == "truncated" or original > limit * 2:
        retained, info, more = _start_and_end(value, text, limit)
        redactions = more if more is not None else redactions
    result = {**info}
    if retained is not None:
        result["text"] = retained
    if redactions:
        result["redactions"] = redactions
    return result


def _start_and_end(value, head_text, limit):
    """About two thirds of the budget for the start, the rest for the end."""
    original = len(value)
    tail_budget = limit // 3
    if limit < 256 or original <= limit:
        retained, info = field(head_text, limit)
        info = {**info, "state": "truncated", "original_characters": original}
        info.setdefault("retained_characters", len(retained or ""))
        return retained, info, None
    # Redact the end with some context before it, so a credential that starts just
    # before the cut is still recognized by its prefix.
    window = min(original, tail_budget * 2 + 512)
    tail_source, tail_redactions = redact(value[-window:])
    lo, hi = 0, min(len(tail_source), tail_budget)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if len(encoded(tail_source[-mid:])) <= tail_budget:
            lo = mid
        else:
            hi = mid - 1
    tail = tail_source[-lo:] if lo else ""
    head_text, head_redactions = redact(value[: limit * 2])
    marker_room = 96
    head, _ = field(head_text, max(0, limit - len(encoded(tail)) - marker_room))
    head = head or ""
    omitted = max(0, original - len(head) - len(tail))
    marker = f"\n\n[... {omitted} characters not captured ...]\n\n"
    info = {
        "state": "truncated",
        "original_characters": original,
        "retained_characters": len(head) + len(tail),
        "retained": "start_and_end",
        "start_characters": len(head),
        "end_characters": len(tail),
    }
    return head + marker + tail, info, head_redactions + tail_redactions


def encoded(value):
    return json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False)


def _bounded_structure(value, limit):
    # Bound traversal and encoding work before json.dumps sees application data.
    remaining = 256
    characters = 0

    def visit(item, depth):
        nonlocal remaining, characters
        remaining -= 1
        if remaining < 0 or depth > 8:
            return False
        if type(item) is str:
            characters += len(item)
            return characters <= limit * 2
        if type(item) is int:
            return item.bit_length() <= 256
        if type(item) in (float, bool, type(None)):
            return True
        if type(item) in (list, tuple):
            return len(item) <= remaining and all(visit(x, depth + 1) for x in item)
        if type(item) is dict:
            return len(item) * 2 <= remaining and all(
                type(k) is str and visit(k, depth + 1) and visit(v, depth + 1)
                for k, v in item.items()
            )
        return False

    return visit(value, 0)


def field(value, limit):
    original_characters = None
    if type(value) is str and len(value) > limit:
        original_characters = len(value)
        value = value[:limit]
    if not _bounded_structure(value, limit):
        return None, {"state": "omitted", "reason": "unsupported_source_structure"}
    try:
        raw = encoded(value)
    except (TypeError, ValueError, RecursionError):
        return None, {"state": "omitted", "reason": "unsupported_source_structure"}
    if len(raw) <= limit and original_characters is None:
        return value, {"state": "captured"}
    info = {
        "state": "omitted",
        "reason": "field_budget",
        "original_json_bytes": len(raw),
    }
    if original_characters is not None:
        info.pop("original_json_bytes")
        info["original_characters"] = original_characters
    if isinstance(value, str):
        lo, hi = 0, min(len(value), limit)
        while lo < hi:
            mid = (lo + hi + 1) // 2
            if len(encoded(value[:mid])) <= limit:
                lo = mid
            else:
                hi = mid - 1
        info.update(state="truncated", retained_characters=lo)
        return value[:lo], info
    return None, info


def fields(data, budget):
    """Small fields first; each field has an independent cap and a named omission."""
    result: dict[str, Any] = {}
    limits: dict[str, Any] = {}
    per_field = max(64, min(4096, budget // 4))
    candidates = []
    # Source mapping cardinality is itself bounded; do not retain arbitrary keys beyond it.
    for key, value in islice(data.items(), 64):
        if type(key) is not str or len(key) > 128:
            result["_additional_fields_omitted"] = True
            continue
        bounded, info = field(value, per_field)
        candidates.append((len(encoded(bounded)), key, bounded, info))
    for _, key, bounded, info in sorted(
        candidates, key=lambda item: (item[0], item[1])
    ):
        trial = {**result, key: bounded}
        if len(encoded(trial)) > budget // 2:
            info = {"state": "omitted", "reason": "aggregate_budget"}
        elif bounded is not None or info["state"] == "captured":
            result[key] = bounded
        if info["state"] != "captured":
            limits[key] = info
    # Limits are also bounded; ordinary native fields fit comfortably.
    while len(encoded({"values": result, "limits": limits})) > budget and limits:
        limits.pop(next(reversed(limits)))
        result["_additional_fields_omitted"] = True
    if len(data) > 64:
        result["_additional_fields_omitted"] = True
    return result, limits
