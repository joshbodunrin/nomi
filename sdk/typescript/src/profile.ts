/**
 * Explicit application declarations; the port of the Python SDK's `profile.py`.
 * These do not discover sessions or retries. Each helper checks its arguments and
 * returns the wire object (snake_case keys) to pass on; like the Python helpers
 * they throw on invalid arguments, at the call that built them.
 */
import { pyLen } from "./content";

const bytes = (value: string): number => Buffer.byteLength(value, "utf8");

function text(value: unknown, name: string, maximum: number, empty = false): string {
  if (typeof value !== "string" || pyLen(value) > maximum || (!empty && !value)) {
    throw new RangeError(`${name} must be a bounded string (maximum ${maximum})`);
  }
  if (["namespace", "session_id", "turn_id"].includes(name) && bytes(value) > maximum) {
    throw new RangeError(`${name} must be at most ${maximum} UTF-8 bytes`);
  }
  return value;
}

export interface DeclaredSession {
  namespace: string;
  session_id: string;
  turn_id: string;
  turn_order: number | bigint | null;
}

/** Identity is source + namespace + session_id; order is independent of turn ID. */
export function declaredSession(
  namespace: string,
  sessionId: string,
  options: { turnId?: string; turnOrder?: number | bigint | null } = {},
): DeclaredSession {
  const turnOrder = options.turnOrder ?? null;
  if (turnOrder !== null) {
    const ok =
      typeof turnOrder === "bigint"
        ? turnOrder >= 0n && turnOrder <= 18446744073709551615n
        : Number.isSafeInteger(turnOrder) && turnOrder >= 0;
    if (!ok) throw new RangeError("turn_order must be an unsigned 64-bit integer or null");
  }
  return {
    namespace: text(namespace, "namespace", 128),
    session_id: text(sessionId, "session_id", 128),
    turn_id: text(options.turnId ?? "", "turn_id", 128, true),
    turn_order: turnOrder,
  };
}

/** Excerpt is opt-in content; it is removed under the metadata profile. */
export function declaredTrigger(kind: string, label: string, options: { excerpt?: string } = {}) {
  return {
    kind: text(kind, "kind", 64),
    label: text(label, "label", 128),
    excerpt: text(options.excerpt ?? "", "excerpt", 256, true),
  };
}

export type LinkType = "retry_of" | "follows" | "addresses";

/** Target is a wire span ID or operation ID in this source and trace. */
export function declaredLink(actionId: string, options: { type?: LinkType | null; label?: string } = {}) {
  const type = options.type ?? null;
  if (type !== null && !["retry_of", "follows", "addresses"].includes(type)) {
    throw new RangeError("unsupported relationship type");
  }
  const result: Record<string, string> = {
    kind: "application_declared",
    action_id: text(actionId, "action_id", 128),
    label: text(options.label ?? "", "label", 128, true),
  };
  if (type !== null) result.type = type;
  return result;
}

/**
 * Explicit context opt-in is independent of full prompt/output capture.
 *
 * Evidence references are opaque text, never fetched by nomi. Redact before
 * calling; this helper enforces bounds but is not a secret detector.
 */
export function declaredContext(
  options: {
    taskTitle?: string | null;
    taskSummary?: string | null;
    outcome?: string | null;
    reason?: string | null;
    evidenceRefs?: string | null;
    captureSensitive?: boolean;
  } = {},
): Record<string, string> {
  const result: Record<string, string> = {};
  const entries: Array<[string, string | null | undefined, number]> = [
    ["task_title", options.taskTitle, 128],
    ["task_summary", options.taskSummary, 512],
    ["outcome", options.outcome, 128],
    ["reason", options.reason, 512],
    ["evidence_refs", options.evidenceRefs, 2048],
  ];
  for (const [key, value, maximum] of entries) {
    if (value === null || value === undefined) continue;
    text(value, key, maximum);
    if (["task_summary", "reason", "evidence_refs"].includes(key) && !options.captureSensitive) {
      result[key + "_state"] = "omitted";
    } else {
      result[key] = value;
    }
  }
  return result;
}

export interface ExternalId {
  namespace: string;
  kind: string;
  value: string;
}

/** Exact identity scoped by configured receiver source and explicit namespace. */
export function declaredExternalId(namespace: string, kind: string, value: string): ExternalId {
  const result = {} as Record<string, string>;
  for (const [key, item] of [["namespace", namespace], ["kind", kind], ["value", value]] as const) {
    text(item, key, 128);
    if (bytes(item) > 128) throw new RangeError("external identity exceeds byte bound");
    result[key] = item;
  }
  return result as unknown as ExternalId;
}

export type ActionRole = "request" | "admission" | "execution" | "support";
export type ActionResult = "rejected" | "completed" | "execution_failed" | "effect_unknown" | "incomplete" | "reused";
export type EffectState = "committed" | "completed" | "not_applied" | "unknown";
export interface Effect {
  state: EffectState;
  authority: string;
  reference: string;
}

/** IDs are scoped to source+trace. A retry uses a new attempt ID. */
export function declaredAction(
  actionId: string,
  attemptId: string,
  role: ActionRole,
  options: { result?: ActionResult | null; effect?: Effect | null; reuseOf?: ExternalId | null } = {},
): Record<string, unknown> {
  const result = options.result ?? null;
  let effect = options.effect ?? null;
  let reuseOf = options.reuseOf ?? null;
  if (!["request", "admission", "execution", "support"].includes(role)) {
    throw new RangeError("unsupported action role");
  }
  if (
    result !== null &&
    !["rejected", "completed", "execution_failed", "effect_unknown", "incomplete", "reused"].includes(result)
  ) {
    throw new RangeError("unsupported action result");
  }
  for (const value of [actionId, attemptId]) {
    text(value, "identity", 128);
    if (bytes(value) > 128) throw new RangeError("identity exceeds 128 UTF-8 bytes");
  }
  if (result === "reused" && effect !== null) throw new RangeError("reuse cannot declare a new effect");
  if (effect !== null) {
    if (typeof effect !== "object" || !["committed", "completed", "not_applied", "unknown"].includes(effect.state)) {
      throw new RangeError("invalid effect declaration");
    }
    for (const [key, maximum] of [["authority", 128], ["reference", 512]] as const) {
      if (bytes(text(effect[key], key, maximum)) > maximum) throw new RangeError("effect exceeds byte bound");
    }
    effect = { state: effect.state, authority: effect.authority, reference: effect.reference };
  }
  if (reuseOf !== null) reuseOf = declaredExternalId(reuseOf.namespace, reuseOf.kind, reuseOf.value);
  if (result === "reused" && reuseOf === null) throw new RangeError("reuse requires retained identity");
  return {
    ...(effect !== null ? { effect } : {}),
    ...(reuseOf !== null ? { reuse_of: reuseOf } : {}),
    action_id: actionId,
    attempt_id: attemptId,
    role,
    ...(result !== null ? { result } : {}),
  };
}

export type RunLinkType = "continuation_of" | "retry_of" | "recovery_of";

/** No inferred target resolution or execution containment. */
export function declaredRunLink(type: RunLinkType, target: ExternalId, options: { sourceId?: string | null } = {}) {
  if (!["continuation_of", "retry_of", "recovery_of"].includes(type)) {
    throw new RangeError("unsupported run relationship");
  }
  const found: Record<string, string> = { ...declaredExternalId(target.namespace, target.kind, target.value) };
  const sourceId = options.sourceId ?? null;
  if (sourceId !== null) {
    if (bytes(text(sourceId, "source_id", 128)) > 128) throw new RangeError("source exceeds byte bound");
    found.source_id = sourceId;
  }
  return { type, target: found };
}
