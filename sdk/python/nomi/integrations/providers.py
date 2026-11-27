"""Provider-neutral model-call facts, plus readers for common response shapes.

Readers take an already-returned, non-streaming response object and return keyword
arguments for ModelCall.finish(); they never call a provider and never iterate a stream.
Each reads only well-known attributes and returns what it finds.
"""

import json
import re

_IDENTIFIER = re.compile(r"[A-Za-z0-9_.:-]{1,160}")

# Accepted usage names, mapped to the canonical counters nomi stores.
_USAGE = {
    "input_tokens": ("input_tokens",),
    "prompt_tokens": ("input_tokens",),
    "output_tokens": ("output_tokens",),
    "completion_tokens": ("output_tokens",),
    "total_tokens": ("total_tokens",),
    "cached_input_tokens": ("input_tokens_details", "cached_tokens"),
    "cache_read_input_tokens": ("input_tokens_details", "cached_tokens"),
    "reasoning_tokens": ("output_tokens_details", "reasoning_tokens"),
    # Ollama's native /api/chat counters.
    "prompt_eval_count": ("input_tokens",),
    "eval_count": ("output_tokens",),
}


def usage_keys_not_read(usage):
    """The names in a usage dict that are not token counters nomi reads (up to 16),
    so an unread name is said, never silently ignored."""
    if not isinstance(usage, dict):
        return []
    return sorted(str(k)[:64] for k in usage if k not in _USAGE)[:16]


def _count(value):
    return value if type(value) is int and 0 <= value < 2**63 else None


def usage_counts(usage):
    """Canonical usage from a dict using OpenAI, Anthropic or plain counter names."""
    counts = {}
    for name, value in (usage or {}).items():
        target = _USAGE.get(name)
        n = _count(value)
        if target is None or n is None:
            continue
        if len(target) == 1:
            counts[target[0]] = n
        else:
            counts.setdefault(target[0], {})[target[1]] = n
    return counts


def identifier(value):
    return value if isinstance(value, str) and _IDENTIFIER.fullmatch(value) else None


def _attr(obj, *path):
    for name in path:
        obj = obj.get(name) if isinstance(obj, dict) else getattr(obj, name, None)
        if obj is None:
            return None
    return obj


ATTEMPTS_NOT_REPORTED = "retries by the provider client are not reported on this route"


def openai_client_endpoint(base_url):
    """Who an OpenAI-format client sent its request to. The OpenAI client format is
    used for many servers (Ollama, vLLM, LiteLLM, ...), so the provider is "openai"
    only when the request went to api.openai.com. Otherwise the provider is left
    unknown and the endpoint it went to (host and port only) is recorded."""
    from urllib.parse import urlsplit

    try:
        parts = urlsplit(str(base_url))
        host = parts.hostname
        if not host:
            return {}
        if host == "api.openai.com":
            return {"provider": "openai"}
        endpoint = f"{host}:{parts.port}" if parts.port else host
        return {"provider_endpoint": endpoint[:160]}
    except (TypeError, ValueError):
        return {}


def client_attempts(value):
    """Attempts the anthropic or openai Python client made for one call, or None.

    Both clients send `x-stainless-retry-count` (retries taken so far) on every request.
    The request of the last attempt is on an API error (`.request`) and on a
    `with_raw_response` result (`.http_response.request`); a parsed reply keeps none.
    Read only; nothing is wrapped or counted.
    """
    try:
        request = getattr(value, "request", None)
        if request is None:
            request = getattr(getattr(value, "http_response", None), "request", None)
        headers = getattr(request, "headers", None)
        n = headers.get("x-stainless-retry-count") if headers is not None else None
        return int(n) + 1 if isinstance(n, str) and n.isdigit() else None
    except Exception:
        return None


def record_attempts(data, value):
    """Put the call's attempts on a model call's metadata, or say they are not reported."""
    n = client_attempts(value)
    if n:
        data.pop("provider_attempts_unavailable", None)
        data["provider_attempts"] = n
        data["provider_attempts_basis"] = "client_retry_count_header"
    elif "provider_attempts" not in data:
        data["provider_attempts_unavailable"] = ATTEMPTS_NOT_REPORTED


def raw_body(response):
    """A `with_raw_response` result (OpenAI, Anthropic): the parsed body, else the response itself.

    Those wrappers cache `parse()`, so the application's own `parse()` call gets the same object.
    """
    parse = getattr(response, "parse", None)
    if callable(parse) and hasattr(response, "http_response") and hasattr(response, "headers"):
        return parse()
    return response


def anthropic_result(response):
    """Anthropic Messages: text blocks as output; tool_use blocks as name+input JSON."""
    parts = []
    for block in _attr(response, "content") or ():
        kind = _attr(block, "type")
        if kind == "text" and isinstance(_attr(block, "text"), str):
            parts.append(_attr(block, "text"))
        elif kind == "tool_use":
            try:
                parts.append(json.dumps({"tool_use": _attr(block, "name"), "input": _attr(block, "input")}, default=str))
            except (TypeError, ValueError):
                parts.append(json.dumps({"tool_use": _attr(block, "name")}))
    usage = {
        name: _attr(response, "usage", name)
        for name in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")
    }
    return dict(
        output="\n".join(parts) if parts else None,
        usage={k: v for k, v in usage.items() if v is not None},
        returned_model=_attr(response, "model"),
        response_id=_attr(response, "id"),
        status=_attr(response, "stop_reason"),
    )


def chat_completion_result(response):
    """OpenAI-style Chat Completions: first choice's content and tool call names."""
    choice = (_attr(response, "choices") or [None])[0]
    message = _attr(choice, "message")
    parts = []
    content = _attr(message, "content")
    if isinstance(content, str):
        parts.append(content)
    for call in _attr(message, "tool_calls") or ():
        parts.append(json.dumps({"tool_call": _attr(call, "function", "name"), "arguments": _attr(call, "function", "arguments")}, default=str))
    usage = {
        "prompt_tokens": _attr(response, "usage", "prompt_tokens"),
        "completion_tokens": _attr(response, "usage", "completion_tokens"),
        "total_tokens": _attr(response, "usage", "total_tokens"),
        "cached_input_tokens": _attr(response, "usage", "prompt_tokens_details", "cached_tokens"),
        "reasoning_tokens": _attr(response, "usage", "completion_tokens_details", "reasoning_tokens"),
    }
    # Reasoning text as OpenAI-compatible servers return it beside the reply: Ollama
    # names it "reasoning", vLLM and DeepSeek "reasoning_content". Absent: None.
    reasoning = _attr(message, "reasoning")
    if not isinstance(reasoning, str):
        reasoning = _attr(message, "reasoning_content")
    return dict(
        output="\n".join(parts) if parts else None,
        reasoning=reasoning if isinstance(reasoning, str) and reasoning else None,
        usage={k: v for k, v in usage.items() if v is not None},
        returned_model=_attr(response, "model"),
        response_id=_attr(response, "id"),
        status=_attr(choice, "finish_reason"),
    )
