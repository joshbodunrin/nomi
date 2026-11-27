// Reading what the SDK queued or the receiver stored, for assertions.
import { Client, Observer } from "runnomi-sdk";

function* fields(buffer) {
  let at = 0;
  const varint = () => {
    let result = 0n;
    let shift = 0n;
    for (;;) {
      const byte = buffer[at++];
      result |= BigInt(byte & 127) << shift;
      if (!(byte & 128)) return result;
      shift += 7n;
    }
  };
  while (at < buffer.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    if (wire === 0) yield [tag >> 3, varint()];
    else if (wire === 1) yield [tag >> 3, buffer.readBigUInt64LE((at += 8) - 8)];
    else if (wire === 2) {
      const size = Number(varint());
      yield [tag >> 3, buffer.subarray(at, (at += size))];
    } else throw new Error("unexpected wire type " + wire);
  }
}

/** One serialized OTLP Span as the SDK queues it: IDs, times, status and attributes. */
export function decodeSpan(buffer) {
  const span = { trace: "", span: "", parent: "", name: "", status: 0, attributes: {} };
  for (const [number, value] of fields(buffer)) {
    if (number === 1) span.trace = value.toString("hex");
    if (number === 2) span.span = value.toString("hex");
    if (number === 4) span.parent = value.toString("hex");
    if (number === 5) span.name = value.toString("utf8");
    if (number === 7) span.start = value;
    if (number === 8) span.end = value;
    if (number === 9) {
      let key = "";
      let text = "";
      for (const [n, v] of fields(value)) {
        if (n === 1) key = v.toString("utf8");
        if (n === 2) for (const [m, w] of fields(v)) if (m === 1) text = w.toString("utf8");
      }
      span.attributes[key] = text;
    }
    if (number === 15) for (const [n, v] of fields(value)) if (n === 3) span.status = Number(v);
  }
  span.meta = JSON.parse(span.attributes["inspector.source_json"] ?? "{}");
  return span;
}

/**
 * A client that keeps what it would send instead of sending it, with an Observer on
 * it: `events()` are the lifecycle events, `spans()` the ended scopes (see
 * decodeSpan), `metas()` their metadata by scope name.
 */
export function capture(clientOptions = {}, observerOptions = {}) {
  const rows = [];
  const client = new Client("http://127.0.0.1:9", "x".repeat(32), "app", clientOptions);
  client._enqueue = (kind, payload) => {
    rows.push([kind, payload]);
    return true;
  };
  const observer = new Observer(client, observerOptions);
  const events = () => rows.filter(([k]) => k === "lifecycle").map(([, p]) => JSON.parse(p.toString("utf8")));
  const spans = () => rows.filter(([k]) => k === "traces").map(([, p]) => decodeSpan(p));
  const metas = () => Object.fromEntries(spans().map((s) => [s.meta.name, s.meta]));
  return { rows, client, observer, events, spans, metas };
}

/** What the receiver's -inspect shows, simplified: one entry per operation. */
export function operations(view) {
  return view.operations.map((o) => {
    const terminal = o.terminals[0];
    const attributes = Object.fromEntries((terminal?.attributes ?? []).map((a) => [a.key, a.value?.stringValue]));
    return {
      trace: o.trace_id,
      span: o.span_id,
      state: o.state,
      start: o.starts[0] ?? null,
      parent: o.starts[0]?.parent_span_id ?? "",
      cancelled: (o.cancellations ?? []).length > 0 || o.state === "explicit cancellation",
      ended: Boolean(terminal),
      status: terminal?.status?.code ?? null,
      meta: attributes["inspector.source_json"] ? JSON.parse(attributes["inspector.source_json"]) : null,
      attributes,
      raw: o,
    };
  });
}

/**
 * Every span in a stored OTLP trace request (an ExportTraceServiceRequest), each as
 * decodeSpan gives it plus the instrumentation scope it was sent under.
 */
export function decodeTraceRequest(buffer) {
  const spans = [];
  for (const [n1, resourceSpans] of fields(buffer)) {
    if (n1 !== 1) continue;
    for (const [n2, scopeSpans] of fields(resourceSpans)) {
      if (n2 !== 2) continue;
      const scope = { name: "", version: "" };
      const found = [];
      for (const [n3, value] of fields(scopeSpans)) {
        if (n3 === 1) {
          for (const [n4, text] of fields(value)) {
            if (n4 === 1) scope.name = text.toString("utf8");
            if (n4 === 2) scope.version = text.toString("utf8");
          }
        }
        if (n3 === 2) found.push(decodeSpan(value));
      }
      for (const span of found) spans.push({ ...span, scope });
    }
  }
  return spans;
}

/**
 * Everything a receiver stored, from its -inspect view: `events` are the lifecycle
 * events in the order the producer numbered them, `spans` the ended scopes in the
 * order their scopes started, `states` the receiver's own reading of each operation.
 */
export function storedByReceiver(view) {
  const events = [];
  const spans = [];
  for (const receipt of view.receipts) {
    const payload = Buffer.from(receipt.payload_base64, "base64");
    if (receipt.signal === "lifecycle") events.push(JSON.parse(payload.toString("utf8")));
    else if (receipt.signal === "traces") spans.push(...decodeTraceRequest(payload));
  }
  events.sort((a, b) => Number(a.sequence) - Number(b.sequence));
  const startOrder = new Map(events.filter((e) => e.kind === "start").map((e) => [e.span_id, Number(e.sequence)]));
  const order = (span) => startOrder.get(span) ?? Number.MAX_SAFE_INTEGER;
  spans.sort((a, b) => order(a.span) - order(b.span));
  const states = [...view.operations]
    .sort((a, b) => order(a.span_id) - order(b.span_id))
    .map((o) => ({ name: o.starts[0]?.metadata?.name ?? null, span: o.span_id, state: o.state, starts: o.starts.length, terminals: o.terminals.length, conflict: o.conflict ?? null }));
  return { events, spans, states, startOrder };
}
