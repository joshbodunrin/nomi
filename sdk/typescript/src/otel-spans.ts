/**
 * A framework's own ended OpenTelemetry spans, sent by nomi's client instead of by an
 * OTLP exporter of the framework's.
 *
 * An OTLP exporter makes its own requests with its own timeout and retries, and a
 * framework that flushes it at exit waits for them: with nomi down or not answering,
 * the application waits too. `SpanSender` is an OpenTelemetry `SpanExporter` that
 * does not send. It serializes each span as the OTLP exporter would and hands the
 * bytes to the client's queue, so they are delivered by the client's own bounded
 * sender (and its bounded close) with the scope events, and a span that is not
 * delivered is counted in the client's one closing line. `export()` reports success
 * as soon as the spans are queued, never throws and never waits.
 *
 * The spans are read through the fields of OpenTelemetry's public `ReadableSpan`
 * interface (`@opentelemetry/sdk-trace-base` 1.x and 2.x); nothing of OpenTelemetry
 * is loaded.
 */
import type { Client } from "./client";
import { delimited, fixed64, integer, keyValue, text } from "./protobuf";

type Bag = Record<string, unknown>;
const bag = (value: unknown): Bag | null => (value !== null && typeof value === "object" ? (value as Bag) : null);
const string = (value: unknown): string => (typeof value === "string" ? value : "");
const id = (value: unknown, bytes: number): Buffer | null =>
  typeof value === "string" && value.length === bytes * 2 && /^[0-9a-f]+$/i.test(value) && !/^0+$/.test(value) ? Buffer.from(value, "hex") : null;

/** OpenTelemetry's HrTime ([seconds, nanoseconds]) as nanoseconds since the epoch. */
function nanoseconds(time: unknown): bigint {
  if (Array.isArray(time) && typeof time[0] === "number" && typeof time[1] === "number") {
    return BigInt(Math.trunc(time[0])) * 1_000_000_000n + BigInt(Math.trunc(time[1]));
  }
  return 0n;
}

function attributes(fieldNumber: number, values: unknown): Buffer[] {
  const found = bag(values);
  if (!found) return [];
  const out: Buffer[] = [];
  // An attribute with no value is left out, as OpenTelemetry's serializer leaves it.
  for (const [key, value] of Object.entries(found)) if (value !== undefined && value !== null) out.push(delimited(fieldNumber, keyValue(key, value)));
  return out;
}

function count(fieldNumber: number, value: unknown): Buffer[] {
  return typeof value === "number" && value > 0 ? [integer(fieldNumber, Math.trunc(value))] : [];
}

function traceState(fieldNumber: number, context: Bag | null): Buffer[] {
  try {
    const state = bag(context?.traceState);
    const serialized = state && typeof state.serialize === "function" ? (state.serialize as () => unknown)() : "";
    return typeof serialized === "string" && serialized ? [text(fieldNumber, serialized)] : [];
  } catch {
    return [];
  }
}

/**
 * One `ReadableSpan` as a serialized OTLP `Span`, or null when it has no valid IDs.
 * `extra` are attributes added to the span's own.
 */
export function encodeReadableSpan(span: unknown, extra?: Record<string, unknown> | null): Buffer | null {
  const s = bag(span);
  const context = bag(typeof s?.spanContext === "function" ? (s.spanContext as () => unknown)() : null);
  const trace = id(context?.traceId, 16);
  const own = id(context?.spanId, 8);
  if (!s || !trace || !own) return null;
  const parts: Buffer[] = [delimited(1, trace), delimited(2, own), ...traceState(3, context)];
  // `parentSpanContext` in sdk-trace-base 2.x, `parentSpanId` in 1.x.
  const parent = id(bag(s.parentSpanContext)?.spanId ?? s.parentSpanId, 8);
  if (parent) parts.push(delimited(4, parent));
  if (string(s.name)) parts.push(text(5, string(s.name)));
  // The API's SpanKind (INTERNAL 0 to CONSUMER 4) is one below the wire's.
  if (typeof s.kind === "number" && s.kind >= 0 && s.kind <= 4) parts.push(integer(6, s.kind + 1));
  parts.push(fixed64(7, nanoseconds(s.startTime)), fixed64(8, nanoseconds(s.endTime)));
  parts.push(...attributes(9, s.attributes), ...attributes(9, extra), ...count(10, s.droppedAttributesCount));
  for (const event of Array.isArray(s.events) ? s.events : []) {
    const e = bag(event);
    if (!e) continue;
    parts.push(delimited(11, Buffer.concat([fixed64(1, nanoseconds(e.time)), text(2, string(e.name)), ...attributes(3, e.attributes), ...count(4, e.droppedAttributesCount)])));
  }
  parts.push(...count(12, s.droppedEventsCount));
  for (const link of Array.isArray(s.links) ? s.links : []) {
    const l = bag(link);
    const to = bag(l?.context);
    const linkedTrace = id(to?.traceId, 16);
    const linkedSpan = id(to?.spanId, 8);
    if (!l || !linkedTrace || !linkedSpan) continue;
    parts.push(delimited(13, Buffer.concat([delimited(1, linkedTrace), delimited(2, linkedSpan), ...traceState(3, to), ...attributes(4, l.attributes), ...count(5, l.droppedAttributesCount)])));
  }
  parts.push(...count(14, s.droppedLinksCount));
  const status = bag(s.status);
  const code = typeof status?.code === "number" && status.code >= 0 && status.code <= 2 ? status.code : 0;
  parts.push(delimited(15, Buffer.concat([...(string(status?.message) ? [text(2, string(status?.message))] : []), ...(code ? [integer(3, code)] : [])])));
  return Buffer.concat(parts);
}

/** The span's resource and instrumentation scope, each a serialized message (empty for none). */
export function encodeEnvelope(span: unknown): { resource: Buffer; scope: Buffer } {
  const s = bag(span);
  const resource = Buffer.concat(attributes(1, bag(s?.resource)?.attributes));
  // `instrumentationScope` in sdk-trace-base 2.x, `instrumentationLibrary` in 1.x.
  const found = bag(s?.instrumentationScope) ?? bag(s?.instrumentationLibrary);
  const scope = Buffer.concat([...(string(found?.name) ? [text(1, string(found?.name))] : []), ...(string(found?.version) ? [text(2, string(found?.version))] : [])]);
  return { resource, scope };
}

/** The result an OpenTelemetry exporter reports: 0 is success. */
export interface ExportResultLike {
  code: number;
  error?: Error;
}

/**
 * An OpenTelemetry `SpanExporter` that queues ended spans on a nomi client. Give it
 * to whatever would otherwise hold an OTLP exporter pointed at nomi.
 */
export class SpanSender {
  readonly #client: Client;
  readonly #annotate: ((span: unknown) => Record<string, unknown> | null) | null;

  /**
   * `annotate`, when given, is asked for attributes to add to each span as it is
   * queued (an adapter's own facts about the span); what it throws is ignored.
   */
  constructor(client: Client, annotate?: (span: unknown) => Record<string, unknown> | null) {
    this.#client = client;
    this.#annotate = typeof annotate === "function" ? annotate : null;
  }

  /** Queue `spans` for delivery by the client. Reports success at once; never throws. */
  export(spans: unknown[], resultCallback: (result: ExportResultLike) => void): void {
    try {
      // Spans of one export share a resource and a scope almost always; grouped anyway.
      const groups: Array<{ resource: Buffer; scope: Buffer; spans: Buffer[] }> = [];
      let unreadable = 0;
      for (const span of Array.isArray(spans) ? spans : []) {
        let encoded: Buffer | null = null;
        let envelope: { resource: Buffer; scope: Buffer } | null = null;
        try {
          let extra: Record<string, unknown> | null = null;
          try {
            extra = this.#annotate ? this.#annotate(span) : null;
          } catch {
            extra = null;
          }
          encoded = encodeReadableSpan(span, extra);
          envelope = encodeEnvelope(span);
        } catch {
          encoded = null;
        }
        if (!encoded || !envelope) {
          unreadable += 1;
          continue;
        }
        const { resource, scope } = envelope;
        let group = groups.find((g) => g.resource.equals(resource) && g.scope.equals(scope));
        if (!group) groups.push((group = { resource, scope, spans: [] }));
        group.spans.push(encoded);
      }
      if (unreadable) this.#client.count("dropped", unreadable);
      for (const group of groups) this.#client.frameworkSpans(group.resource, group.scope, group.spans);
    } catch {
      // The spans are then not in nomi; the application is not told.
    }
    try {
      resultCallback({ code: 0 });
    } catch {
      // The framework's callback failed: not nomi's to report.
    }
  }

  /** Nothing is held here: the client delivers what was queued, within its own bounds. */
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
