/**
 * A hand-written OTLP protobuf encoder for the fields nomi sends, and a reader for
 * the one reply it gets back. The Python SDK uses `opentelemetry-proto` for the same
 * messages; this keeps the TypeScript SDK free of runtime dependencies.
 *
 *   ExportTraceServiceRequest { resource_spans = 1 }
 *   ResourceSpans             { scope_spans = 2 }
 *   ScopeSpans                { scope = 1; spans = 2 }
 *   InstrumentationScope      { name = 1; version = 2 }
 *   Span { trace_id = 1; span_id = 2; parent_span_id = 4; name = 5;
 *          start_time_unix_nano = 7 (fixed64); end_time_unix_nano = 8 (fixed64);
 *          attributes = 9; status = 15 }
 *   KeyValue { key = 1; value = 2 }   AnyValue { string_value = 1 }
 *   Status   { code = 3 }
 *
 * A framework's own OpenTelemetry spans sent through nomi's sender (otel-spans.ts)
 * use the rest of the same messages:
 *
 *   ResourceSpans { resource = 1; scope_spans = 2; schema_url = 3 }
 *   Resource      { attributes = 1 }
 *   ScopeSpans    { scope = 1; spans = 2; schema_url = 3 }
 *   Span { trace_state = 3; kind = 6; dropped_attributes_count = 10; events = 11;
 *          dropped_events_count = 12; links = 13; dropped_links_count = 14 }
 *   Span.Event { time_unix_nano = 1 (fixed64); name = 2; attributes = 3 }
 *   Span.Link  { trace_id = 1; span_id = 2; trace_state = 3; attributes = 4 }
 *   Status     { message = 2; code = 3 }
 *   AnyValue   { string_value = 1; bool_value = 2; int_value = 3; double_value = 4
 *                (fixed64); array_value = 5; kvlist_value = 6; bytes_value = 7 }
 *   ArrayValue { values = 1 }   KeyValueList { values = 1 }
 */

export const STATUS_UNSET = 0;
export const STATUS_OK = 1;
export const STATUS_ERROR = 2;

function varint(value: number): Buffer {
  const out: number[] = [];
  let rest = value;
  while (rest > 127) {
    out.push((rest % 128) | 128);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return Buffer.from(out);
}

export function delimited(fieldNumber: number, body: Buffer): Buffer {
  return Buffer.concat([varint(fieldNumber * 8 + 2), varint(body.length), body]);
}

export function fixed64(fieldNumber: number, value: bigint): Buffer {
  const body = Buffer.alloc(8);
  body.writeBigUInt64LE(value);
  return Buffer.concat([varint(fieldNumber * 8 + 1), body]);
}

/** A varint field; `value` is an int64 (a negative one takes ten bytes, as protobuf has it). */
export function integer(fieldNumber: number, value: bigint | number): Buffer {
  let rest = BigInt.asUintN(64, BigInt(value));
  const out: number[] = [];
  while (rest > 127n) {
    out.push(Number(rest & 127n) | 128);
    rest >>= 7n;
  }
  out.push(Number(rest));
  return Buffer.concat([varint(fieldNumber * 8), Buffer.from(out)]);
}

/** A string field. */
export function text(fieldNumber: number, value: string): Buffer {
  return delimited(fieldNumber, Buffer.from(value, "utf8"));
}

/**
 * One `AnyValue`, as OpenTelemetry's own OTLP serializer writes an attribute value:
 * a whole number is an int, any other number a double, an array an ArrayValue, a
 * plain object a KeyValueList, bytes are bytes, and null or undefined is an empty
 * value. Anything else (a function, a symbol) is its string.
 */
export function anyValue(value: unknown, depth = 0): Buffer {
  if (value === null || value === undefined || depth > 16) return Buffer.alloc(0);
  if (typeof value === "string") return text(1, value);
  if (typeof value === "boolean") return integer(2, value ? 1 : 0);
  if (typeof value === "bigint") return integer(3, BigInt.asIntN(64, value));
  if (typeof value === "number") {
    if (Number.isInteger(value) && Number.isSafeInteger(value)) return integer(3, value);
    const body = Buffer.alloc(8);
    body.writeDoubleLE(value);
    return Buffer.concat([varint(4 * 8 + 1), body]);
  }
  if (value instanceof Uint8Array) return delimited(7, Buffer.from(value.buffer, value.byteOffset, value.byteLength));
  if (Array.isArray(value)) return delimited(5, Buffer.concat(value.map((item) => delimited(1, anyValue(item, depth + 1)))));
  if (typeof value === "object") {
    return delimited(6, Buffer.concat(Object.entries(value as Record<string, unknown>).map(([k, v]) => delimited(1, keyValue(k, v, depth + 1)))));
  }
  return text(1, String(value));
}

/** One `KeyValue`. */
export function keyValue(key: string, value: unknown, depth = 0): Buffer {
  return Buffer.concat([text(1, key), delimited(2, anyValue(value, depth))]);
}

/**
 * An `ExportTraceServiceRequest` with one resource and one scope: `resource` and
 * `scope` are those two messages already serialized (empty for none), `spans` the
 * serialized spans.
 */
export function encodeResourceSpans(resource: Buffer, scope: Buffer, spans: Buffer[]): Buffer {
  const scopeSpans = Buffer.concat([...(scope.length ? [delimited(1, scope)] : []), ...spans.map((s) => delimited(2, s))]);
  return delimited(1, Buffer.concat([...(resource.length ? [delimited(1, resource)] : []), delimited(2, scopeSpans)]));
}

export interface SpanFields {
  trace: string;
  span: string;
  parent: string;
  name: string;
  startNanos: bigint;
  endNanos: bigint;
  status: number;
  attributes: Array<[string, string]>;
}

/** One serialized `Span` message. */
export function encodeSpan(s: SpanFields): Buffer {
  const parts: Buffer[] = [
    delimited(1, Buffer.from(s.trace, "hex")),
    delimited(2, Buffer.from(s.span, "hex")),
  ];
  if (s.parent) parts.push(delimited(4, Buffer.from(s.parent, "hex")));
  if (s.name) parts.push(delimited(5, Buffer.from(s.name, "utf8")));
  parts.push(fixed64(7, s.startNanos), fixed64(8, s.endNanos));
  for (const [key, value] of s.attributes) {
    const any = delimited(1, Buffer.from(value, "utf8"));
    parts.push(delimited(9, Buffer.concat([delimited(1, Buffer.from(key, "utf8")), delimited(2, any)])));
  }
  parts.push(delimited(15, s.status ? Buffer.concat([varint(3 * 8), varint(s.status)]) : Buffer.alloc(0)));
  return Buffer.concat(parts);
}

/** An `ExportTraceServiceRequest` holding already-serialized spans under one scope. */
export function encodeTraceRequest(scopeName: string, scopeVersion: string, spans: Buffer[]): Buffer {
  const scope = Buffer.concat([
    delimited(1, Buffer.from(scopeName, "utf8")),
    delimited(2, Buffer.from(scopeVersion, "utf8")),
  ]);
  const scopeSpans = Buffer.concat([delimited(1, scope), ...spans.map((s) => delimited(2, s))]);
  return delimited(1, delimited(2, scopeSpans));
}

interface Field {
  number: number;
  wire: number;
  value: bigint | Buffer;
}

function* read(buffer: Buffer): Generator<Field> {
  let at = 0;
  const readVarint = (): bigint => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      if (at >= buffer.length || shift > 63n) throw new Error("malformed protobuf");
      const byte = buffer[at++]!;
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
      shift += 7n;
    }
  };
  while (at < buffer.length) {
    const tag = Number(readVarint());
    const number = tag >> 3;
    const wire = tag & 7;
    if (number === 0) throw new Error("malformed protobuf");
    if (wire === 0) {
      yield { number, wire, value: readVarint() };
    } else if (wire === 2) {
      const size = Number(readVarint());
      if (at + size > buffer.length) throw new Error("malformed protobuf");
      yield { number, wire, value: buffer.subarray(at, at + size) };
      at += size;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > buffer.length) throw new Error("malformed protobuf");
      yield { number, wire, value: buffer.subarray(at, at + size) };
      at += size;
    } else {
      throw new Error("malformed protobuf");
    }
  }
}

/**
 * `ExportTraceServiceResponse { partial_success = 1 { rejected_spans = 1;
 * error_message = 2 } }`. Throws on bytes that are not that message.
 */
export function decodeTraceResponse(body: Buffer): { rejectedSpans: number; errorMessage: string } {
  let rejectedSpans = 0;
  let errorMessage = "";
  for (const top of read(body)) {
    if (top.number !== 1 || top.wire !== 2) continue;
    for (const part of read(top.value as Buffer)) {
      if (part.number === 1 && part.wire === 0) rejectedSpans = Number(part.value as bigint);
      if (part.number === 2 && part.wire === 2) errorMessage = (part.value as Buffer).toString("utf8");
    }
  }
  return { rejectedSpans, errorMessage };
}
