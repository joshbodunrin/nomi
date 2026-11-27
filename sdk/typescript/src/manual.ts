/**
 * Fail-open manual observations over the core lifecycle/completed primitives; the
 * port of the Python SDK's `manual.py`.
 *
 * Metadata is an explicit application policy boundary, not automatic redaction.
 * Only bounded JSON scalars/containers are admitted; no application object encoding.
 */
import { hexId, isCancellation, now, settle, type Client, type Metadata } from "./client";
import { boundedStructure, capturedText, encoded, pyLen, type Info } from "./content";
import * as otelContext from "./otel-context";
import { currentFrame, state, type Frame } from "./state";

// SDK-owned raw content for one observation (e.g. a model request and its reply).
// Bypasses application metadata filters; bounded and redacted at completion.
export const SOURCE_KEY = "_inspector_source";
export const ERROR_MESSAGE_CHARACTERS = 512;

/**
 * Set on a scope's data by a framework adapter when the framework itself said the
 * work in the scope was cut short (its own abort callback), and the framework
 * returns from that normally instead of throwing: `{ cancelled, error }`. A scope
 * whose body then returns normally ends as that says (cancelled, or failed with
 * `error`) instead of as a success. A body that throws is recorded from what it
 * threw, as always. A symbol, so it is never part of what is sent.
 */
export const ENDED_KEY: unique symbol = Symbol.for("runnomi-sdk.scope-ended.v1");

/** What ENDED_KEY holds. */
export interface Ended {
  /** True for an abort (a cancellation); false for a failure such as a timeout. */
  cancelled: boolean;
  /** What ended it: the abort signal's reason. Its class is the recorded error type. */
  error: unknown;
}

/** The error's class name; a DOMException's own name (AbortError, TimeoutError). */
export function errorType(error: unknown): string {
  let name = "";
  try {
    if (error !== null && (typeof error === "object" || typeof error === "function")) {
      const e = error as { name?: unknown; constructor?: { name?: unknown } };
      const kind = typeof e.constructor?.name === "string" ? e.constructor.name : "";
      const own = typeof e.name === "string" ? e.name : "";
      name = kind && !["Error", "Object", "DOMException"].includes(kind) ? kind : own || kind;
    } else {
      name = typeof error;
    }
  } catch {
    name = "";
  }
  return (name || "Error").slice(0, 160);
}

/** The HTTP status an error carries (`status` or `statusCode`), if it carries one. */
function statusCode(error: unknown): number | null {
  try {
    if (error === null || typeof error !== "object") return null;
    const e = error as { status?: unknown; statusCode?: unknown };
    for (const value of [e.status, e.statusCode]) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
    }
  } catch {
    // unknown
  }
  return null;
}

/** Error type always; message and request/reply text only when content is opted in. */
function source(client: Client, raw: Metadata | null, error: { value: unknown } | null, budget: number): Metadata {
  const capture = client.captureContent;
  const out: Metadata = {};
  if (error !== null) {
    const failure: Metadata = { type: errorType(error.value) };
    const status = statusCode(error.value);
    if (status !== null) failure.status_code = status;
    if (capture) {
      let message: string | null = null;
      try {
        const e = error.value;
        message = e instanceof Error ? e.message : String(e);
      } catch {
        message = null;
      }
      if (message) {
        failure.message = capturedText(message, Math.min(ERROR_MESSAGE_CHARACTERS, Math.max(64, Math.floor(budget / 4))));
      }
    } else {
      failure.message = { state: "omitted", reason: "inspector_policy" };
    }
    out.error = failure;
    budget -= encoded(failure).length;
  }
  if (capture && raw) {
    // Smallest fields first; each takes an equal share of what remains, so a long
    // prompt cannot crowd out a short reply.
    const items = Object.entries(raw).filter(([, v]) => v !== null && v !== undefined);
    const size = (v: unknown) => (typeof v === "string" ? pyLen(v) : 0);
    items.sort((a, b) => size(a[1]) - size(b[1]));
    items.forEach(([key, value], index) => {
      const share = Math.max(64, Math.floor(budget / (items.length - index)) - 160);
      const captured = capturedText(value, share);
      out[key] = captured;
      budget -= encoded(captured).length + pyLen(key) + 4;
    });
  }
  return out;
}

function countError(client: Client): void {
  try {
    client.count("callback_errors");
  } catch {
    // nothing to do
  }
}

function manualMetadata(client: Client, name: string, data: Metadata): Metadata {
  const half = Math.floor(client.maxEventBytes / 2);
  if (data === null || typeof data !== "object" || Array.isArray(data) || !boundedStructure(data, half)) {
    throw new RangeError("metadata exceeds structure budget");
  }
  // The encoder rejects custom objects; callers must supply reviewed values.
  if (encoded(data).length > half) throw new RangeError("metadata exceeds byte budget");
  return {
    ...data,
    name,
    framework: "manual/1",
    type: data.type ?? "manual",
    content_policy: "metadata_only",
    client_durable: client.durable,
    sampling: "no_inspector_sampling; upstream_unknown",
  };
}

export interface ObservationHooks {
  /** Extra fields for the scope's frame (the Observer's own bookkeeping). */
  frame?: (data: Metadata, tick: bigint) => Partial<Frame>;
  /** Called with the error the body threw; return true when it is an expected one. */
  error?: (data: Metadata, error: unknown) => boolean;
  /** Called once when the body is over, before the scope ends. */
  finish?: (data: Metadata) => void;
  /** The body's own abort signal: an error thrown after it aborted is a cancellation. */
  signal?: AbortSignal | null;
}

/**
 * Observe one scope around `fn`, which is called exactly once with the scope's
 * mutable end metadata. Works for sync functions and for ones returning a promise
 * (the scope ends when the promise settles). The application's return value and
 * errors pass through unchanged.
 */
export function observation<T>(
  client: Client,
  name: string,
  metadata: Metadata | (() => Metadata) | null | undefined,
  fn: (data: Metadata) => T,
  hooks: ObservationHooks = {},
): T {
  let data: Metadata = {};
  let frame: Frame | null = null;
  let end: (failed: boolean, raised: { value: unknown } | null) => void = () => undefined;
  let cancel: () => void = () => undefined;
  try {
    data = { ...((typeof metadata === "function" ? metadata() : metadata) || {}) };
    const current = currentFrame();
    const mine = current && current.client === client ? current : undefined;
    let trace = mine ? mine.trace : hexId(16);
    let parent = mine ? mine.span : "";
    // A framework's OpenTelemetry span in this trace (or a GenAI span with no scope
    // open) is the parent, so both land in one run.
    const adopted = mine ? otelContext.parent(mine.trace, mine.span) : otelContext.parent();
    if (adopted) [trace, parent] = adopted;
    const span = hexId(8);
    const start = now();
    const tick = process.hrtime.bigint();
    const startMeta = manualMetadata(client, name, data);
    const made: Frame = { client, trace, span, parent: current, ...(hooks.signal ? { signal: hooks.signal } : {}), ...(hooks.frame ? hooks.frame(data, tick) : {}) };
    client.lifecycle("start", trace, span, parent, client.withBatched(startMeta, mine), start);
    frame = made;
    cancel = () => {
      try {
        client.lifecycle("cancelled", trace, span, parent, startMeta);
      } catch {
        countError(client);
      }
    };
    end = (failed, raised) => {
      try {
        const raw = data[SOURCE_KEY];
        delete data[SOURCE_KEY];
        data.duration_monotonic_ns = Number(process.hrtime.bigint() - tick);
        const meta = manualMetadata(client, name, data);
        let found: Metadata = {};
        try {
          const budget = Math.floor(client.maxEventBytes / 2) - encoded(meta).length - 256;
          const usable = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Metadata) : null;
          found = source(client, usable, raised, budget);
        } catch {
          countError(client);
          found = {};
        }
        if (Object.keys(found).length) {
          meta.source_data = found;
          const hasText = (v: unknown) => v !== null && typeof v === "object" && "text" in (v as object);
          const message = (found.error as Metadata | undefined)?.message;
          if (Object.values(found).some(hasText) || hasText(message)) meta.content_policy = "opt_in";
        }
        client.completed(trace, span, parent, start, now(), meta, {
          error: failed,
          // A step whose reply was not observed has no status, not success.
          success: !failed && !data.reply_not_observed,
        });
      } catch {
        countError(client);
      }
    };
  } catch {
    frame = null;
    countError(client);
  }
  if (frame === null) return fn(data);
  const active = frame;
  const guarded = (callback: () => void) => {
    try {
      callback();
    } catch {
      // A telemetry callback never affects the body.
    }
  };
  return settle(
    () => state.scopes.run(active, () => otelContext.withScope(active.trace, active.span, () => fn(data))),
    () => {
      guarded(() => hooks.finish?.(data));
      // The framework said the work was cut short and returned normally.
      const ended = (data as Record<symbol, unknown>)[ENDED_KEY] as Ended | undefined;
      if (ended && typeof ended === "object") {
        delete (data as Record<symbol, unknown>)[ENDED_KEY];
        if (ended.cancelled === true) cancel();
        end(true, { value: ended.error });
        return;
      }
      end(false, null);
    },
    (error) => {
      let expected = false;
      guarded(() => {
        expected = hooks.error?.(data, error) === true;
      });
      guarded(() => hooks.finish?.(data));
      if (expected) {
        // Expected: the scope ends without failure.
        end(false, null);
        return;
      }
      // An abort is a cancellation; a signal that timed out is a timeout, an error.
      const signal = hooks.signal;
      // The scope's own signal decides first: one that timed out is a timeout whatever
      // the error thrown on it is called (a client's abort error included).
      const timedOut = signal?.aborted === true && errorType(signal.reason) === "TimeoutError";
      const aborted = signal?.aborted === true && !timedOut && errorType(error) !== "TimeoutError";
      if (data.status === "cancelled" || (!timedOut && (isCancellation(error) || aborted))) cancel();
      end(true, { value: error });
    },
  );
}

export type { Info };
