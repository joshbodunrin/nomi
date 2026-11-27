/**
 * Join nomi scopes and OpenTelemetry spans into one trace, so one run. The port of
 * the Python SDK's `otel_context.py`.
 *
 * Frameworks that write their own OpenTelemetry GenAI spans (the Vercel AI SDK, the
 * Claude Agent SDK's Claude Code) take their trace from the OpenTelemetry context.
 * nomi scopes take theirs from the SDK's own context. Without this bridge an
 * `observe` scope around a framework run, and the decisions made in it, land in one
 * run and the framework's model and tool calls in another.
 *
 * Two directions, both only when `@opentelemetry/api` can be loaded (it is an
 * optional peer: nomi uses the application's copy and never installs one):
 *
 * - A nomi scope opened while no OpenTelemetry span is current (or the current one is
 *   in the same trace) becomes the current OpenTelemetry span (non-recording,
 *   sampled, same trace and span IDs), so framework spans started inside it are its
 *   children. Only when a tracer provider that records is registered: without one no
 *   framework span can exist to be linked, and a current span could be propagated by
 *   instrumented HTTP clients as a `traceparent` header on requests to the model
 *   provider, which nomi must not add.
 * - A nomi scope opened below a current OpenTelemetry span takes that span as its
 *   parent when the span is in the scope's own trace, or, with no nomi scope open,
 *   when the span is a GenAI span (it carries `gen_ai.operation.name`). Only
 *   recording spans are taken; the bridge's own spans are non-recording.
 *
 * An application's own spans from other traces (an HTTP request span, say) are never
 * re-parented and never merged into a run. Every call fails open.
 */

import { applicationPeer } from "./peer";

interface SpanContext {
  traceId: string;
  spanId: string;
  traceFlags: number;
  isRemote?: boolean;
}
interface Span {
  spanContext(): SpanContext;
  isRecording(): boolean;
  attributes?: Record<string, unknown>;
}
interface Api {
  trace: {
    getActiveSpan(): Span | undefined;
    getSpan(context: unknown): Span | undefined;
    getTracerProvider(): unknown;
    setSpan(context: unknown, span: Span): unknown;
    wrapSpanContext(context: SpanContext): Span;
    isSpanContextValid(context: SpanContext): boolean;
  };
  context: { active(): unknown; with<T>(context: unknown, fn: () => T): T };
  TraceFlags: { SAMPLED: number };
}

let loaded: Api | null | undefined;

function api(): Api | null {
  if (loaded !== undefined) return loaded;
  try {
    // The application's copy, wherever the application would find it (peer.ts);
    // nomi never brings its own.
    const found = applicationPeer("@opentelemetry/api") as Api | null;
    loaded = found && found.trace && found.context ? found : null;
  } catch {
    loaded = null;
  }
  return loaded;
}

function current(otel: Api): [Span, string, string] | null {
  const span = otel.trace.getActiveSpan();
  if (!span) return null;
  const ctx = span.spanContext();
  if (!ctx || !otel.trace.isSpanContextValid(ctx)) return null;
  return [span, ctx.traceId.toLowerCase(), ctx.spanId.toLowerCase()];
}

/** True when the registered tracer provider is a real one, not the no-op default. */
export function recordingProvider(): boolean {
  const otel = api();
  if (!otel) return false;
  try {
    const provider = otel.trace.getTracerProvider() as { getDelegate?: () => unknown } | undefined;
    const delegate = provider && typeof provider.getDelegate === "function" ? provider.getDelegate() : provider;
    const name = (delegate as { constructor?: { name?: string } } | undefined)?.constructor?.name;
    return Boolean(delegate) && name !== "NoopTracerProvider" && name !== "ProxyTracerProvider";
  } catch {
    return false;
  }
}

/** True when a valid OpenTelemetry span from some trace is current. */
export function foreign(): boolean {
  const otel = api();
  if (!otel) return false;
  try {
    return current(otel) !== null;
  } catch {
    return false;
  }
}

/**
 * `[trace, parent span]` a nomi scope should use instead of its default, or null.
 *
 * With a nomi scope open, pass its trace and span: a framework span inside it
 * becomes the parent. With none open, a current GenAI span is adopted.
 */
export function parent(nomiTrace?: string, nomiSpan?: string): [string, string] | null {
  const otel = api();
  if (!otel) return null;
  try {
    const found = current(otel);
    if (found === null) return null;
    const [span, trace, spanId] = found;
    // Only a span someone is recording; the bridge's own spans never are.
    if (!span.isRecording()) return null;
    if (nomiTrace !== undefined) {
      return trace === nomiTrace && spanId !== nomiSpan ? [trace, spanId] : null;
    }
    const attributes = span.attributes ?? {};
    if ("gen_ai.operation.name" in attributes) return [trace, spanId];
  } catch {
    // fall through
  }
  return null;
}

/**
 * Run `fn` with the nomi scope as the current OpenTelemetry span, when that applies;
 * otherwise just run it. Only when no OpenTelemetry span is current or the current
 * one is in the same trace, so an application's own trace is left alone. The
 * application's function runs exactly once either way.
 */
export function withScope<T>(trace: string, span: string, fn: () => T): T {
  let run: ((fn: () => T) => T) | null = null;
  try {
    const otel = api();
    if (otel && recordingProvider()) {
      const found = current(otel);
      if (found === null || found[1] === trace) {
        const wrapped = otel.trace.wrapSpanContext({
          traceId: trace,
          spanId: span,
          traceFlags: otel.TraceFlags.SAMPLED,
          isRemote: false,
        });
        const context = otel.trace.setSpan(otel.context.active(), wrapped);
        run = (f) => otel.context.with(context, f);
      }
    }
  } catch {
    run = null;
  }
  return run ? run(fn) : fn();
}
