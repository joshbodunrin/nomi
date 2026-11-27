"""Explicit application declarations. These do not discover sessions or retries."""


def _text(value, name, maximum, *, empty=False):
    if not isinstance(value, str) or len(value) > maximum or (not empty and not value):
        raise ValueError(f"{name} must be a bounded string (maximum {maximum})")
    if (
        name in ("namespace", "session_id", "turn_id")
        and len(value.encode("utf-8")) > maximum
    ):
        raise ValueError(f"{name} must be at most {maximum} UTF-8 bytes")
    return value


def declared_session(namespace, session_id, *, turn_id="", turn_order=None):
    """Identity is source + namespace + session_id; order is independent of turn ID."""
    if turn_order is not None and (
        type(turn_order) is not int or not 0 <= turn_order <= 18446744073709551615
    ):
        raise ValueError("turn_order must be an unsigned 64-bit integer or None")
    return {
        "namespace": _text(namespace, "namespace", 128),
        "session_id": _text(session_id, "session_id", 128),
        "turn_id": _text(turn_id, "turn_id", 128, empty=True),
        "turn_order": turn_order,
    }


def declared_trigger(kind, label, *, excerpt=""):
    """Excerpt is opt-in content; the operation helper removes it under metadata policy."""
    return {
        "kind": _text(kind, "kind", 64),
        "label": _text(label, "label", 128),
        "excerpt": _text(excerpt, "excerpt", 256, empty=True),
    }


def declared_link(action_id, *, type=None, label=""):
    """Target is a wire span ID or operation ID in this source and trace."""
    if type not in (None, "retry_of", "follows", "addresses"):
        raise ValueError("unsupported relationship type")
    result = {
        "kind": "application_declared",
        "action_id": _text(action_id, "action_id", 128),
        "label": _text(label, "label", 128, empty=True),
    }
    if type is not None:
        result["type"] = type
    return result


def declared_context(
    *,
    task_title=None,
    task_summary=None,
    outcome=None,
    reason=None,
    evidence_refs=None,
    capture_sensitive=False,
):
    """Explicit context opt-in is independent of full prompt/output capture.

    Evidence references are opaque text, never fetched by nomi. Redact before
    calling; this helper enforces bounds but is not a secret detector.
    """
    result = {}
    for key, value, maximum in (
        ("task_title", task_title, 128),
        ("task_summary", task_summary, 512),
        ("outcome", outcome, 128),
        ("reason", reason, 512),
        ("evidence_refs", evidence_refs, 2048),
    ):
        if value is None:
            continue
        _text(value, key, maximum)
        if key in ("task_summary", "reason", "evidence_refs") and not capture_sensitive:
            result[key + "_state"] = "omitted"
        else:
            result[key] = value
    return result


def declared_action(
    action_id, attempt_id, role, *, result=None, effect=None, reuse_of=None
):
    """IDs are scoped to source+trace. A retry uses a new attempt ID."""
    if role not in ("request", "admission", "execution", "support"):
        raise ValueError("unsupported action role")
    if result not in (
        None,
        "rejected",
        "completed",
        "execution_failed",
        "effect_unknown",
        "incomplete",
        "reused",
    ):
        raise ValueError("unsupported action result")
    for value in (action_id, attempt_id):
        _text(value, "identity", 128)
        if len(value.encode("utf-8")) > 128:
            raise ValueError("identity exceeds 128 UTF-8 bytes")
    if result == "reused" and effect is not None:
        raise ValueError("reuse cannot declare a new effect")
    if effect is not None:
        if not isinstance(effect, dict) or effect.get("state") not in (
            "committed",
            "completed",
            "not_applied",
            "unknown",
        ):
            raise ValueError("invalid effect declaration")
        for key, maximum in (("authority", 128), ("reference", 512)):
            if len(_text(effect.get(key), key, maximum).encode("utf-8")) > maximum:
                raise ValueError("effect exceeds byte bound")
        effect = {key: effect[key] for key in ("state", "authority", "reference")}
    if reuse_of is not None:
        reuse_of = declared_external_id(**reuse_of)
    if result == "reused" and reuse_of is None:
        raise ValueError("reuse requires retained identity")
    return {
        **({"effect": effect} if effect is not None else {}),
        **({"reuse_of": reuse_of} if reuse_of is not None else {}),
        "action_id": action_id,
        "attempt_id": attempt_id,
        "role": role,
        **({"result": result} if result is not None else {}),
    }


def declared_external_id(namespace, kind, value):
    """Exact identity scoped by configured receiver source and explicit namespace."""
    result = {}
    for key, item in (("namespace", namespace), ("kind", kind), ("value", value)):
        _text(item, key, 128)
        if len(item.encode("utf-8")) > 128:
            raise ValueError("external identity exceeds byte bound")
        result[key] = item
    return result


def declared_run_link(type, target, *, source_id=None):
    """No inferred target resolution or execution containment."""
    if type not in ("continuation_of", "retry_of", "recovery_of"):
        raise ValueError("unsupported run relationship")
    target = declared_external_id(**target)
    if source_id is not None:
        if len(_text(source_id, "source_id", 128).encode("utf-8")) > 128:
            raise ValueError("source exceeds byte bound")
        target["source_id"] = source_id
    return {"type": type, "target": target}
