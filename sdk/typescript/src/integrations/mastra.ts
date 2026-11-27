/**
 * Mastra: the route is Mastra's own OpenTelemetry exporter plus the core SDK.
 *
 * Mastra writes its own trace of every agent run and `@mastra/otel-exporter`
 * (`OtelExporter`, a documented exporter of `@mastra/observability`) turns it into
 * OpenTelemetry GenAI spans. nomi's receiver reads those spans with its
 * `otel-genai/1` mapping. Nothing in Mastra or in the provider client is wrapped or
 * patched.
 *
 * `OtelExporter` takes the span exporter it hands its spans to (its `exporter`
 * setting). Here that is nomi's own (`SpanSender`, ../otel-spans.ts): the spans are
 * queued on the observer's client and delivered by the client's bounded sender and
 * close, with the scope events. An OTLP exporter of Mastra's own would make the
 * application's flush at exit wait out its timeout whenever nomi is down or not
 * answering; this one never waits, and a span that is not delivered is counted in
 * the client's closing line.
 *
 * What this file gives an application:
 *
 * - `exporterConfig(observer)`: the settings for `new OtelExporter(...)`: nomi's
 *   span exporter, traces only, the run identity as resource attributes. It holds
 *   no token. `null` when nomi is off or the installed Mastra is outside the tested
 *   range (one `nomi: Mastra adapter off: ...` line; `strict: true` throws instead).
 * - `runOptions(options)`: the application's options for `agent.generate` or
 *   `agent.stream`, returned with three things added. `tracingOptions` names the open
 *   nomi scope as the trace and parent, so the Mastra run and the scope are one run
 *   (and sets Mastra's `hideInput` and `hideOutput` when the observer does not
 *   capture content). `onAbort`, Mastra's documented callback, tells nomi that
 *   Mastra aborted the run: Mastra returns from an aborted or timed-out run
 *   normally, with an empty answer, so without it the scope would end as a success.
 *   With it the scope ends cancelled, or failed with `TimeoutError` when the
 *   `abortSignal` in the options timed out. `runId` is Mastra's documented run ID
 *   (the application's own, or a random one): Mastra puts it on every span of the
 *   run, so the exporter knows the spans of a run Mastra aborted and marks them
 *   (`nomi.mastra.run_aborted`), and the receiver stores Mastra's agent-run step and
 *   the model call that had no reply as cancelled or failed too, with or without a
 *   scope around the run.
 * - `tracingOptions()`: only the first of those, for a caller that builds the
 *   run's options itself. A run started this way and then aborted is stored as
 *   Mastra reports it, a success.
 * - `within(context, fn)`: inside a Mastra tool's `execute(input, context)`, runs
 *   `fn` so nomi scopes opened in it (a declared effect, a decision) are children of
 *   Mastra's span for that tool call.
 *
 * Recorded, by Mastra's spans: each model call (requested and returned model,
 * provider, finish reason, input, output and cache-read tokens, prompts and replies
 * unless hidden), each tool call (name, call ID, arguments and result unless
 * hidden, error), the agent run, Mastra's own retries of a failed model call as
 * separate failed calls, and the thread ID as the conversation.
 *
 * Not available on this route: the HTTP status and error class of a failed model
 * call (Mastra's spans carry the message and `error.type` "unknown"), the requested
 * output cap, the provider's response ID, retries made inside the provider client,
 * and code locations of tools. An aborted or timed-out run is ended by Mastra with
 * every span marked OK; the receiver marks such a model call's reply as not
 * observed, and the nomi scope around the run says how it ended (`runOptions`).
 * Mastra hands its spans over in batches, when the application flushes
 * (`await mastra.observability.flush()`, before `observer.close()`) or every 5 s, so
 * a process that is killed sends none: with a nomi scope around the run, the run is
 * recorded as not finished and says model calls may be missing.
 *
 * Mastra requires Node 22.13 or later (the SDK itself declares Node 22 or later).
 */
import { randomUUID } from "node:crypto";

import { settle, type Client } from "../client";
import { support, untested, type Bounds, type Support } from "../compatibility";
import { authority } from "../endpoint";
import { ENDED_KEY, errorType, type Ended } from "../manual";
import type { Observer } from "../observer";
import { SpanSender } from "../otel-spans";
import { currentFrame, state, type Frame } from "../state";

/** Inclusive lower bound, exclusive upper bound, by release number. */
export const MASTRA_RANGES: Record<string, Bounds> = {
  // 1.85.0 is the first release whose span for a failed model call it retries
  // reports the failure; 1.84.0 ends that span OK with finish reason "retry" and the
  // requested model as the returned one, which nomi would store as a call that
  // succeeded.
  //
  // Not widened on 2026-11-24: 1.85.0 and @mastra/otel-exporter 1.6.1 were still the
  // newest releases on npm, and everything newer was a pre-release, which is outside
  // every range. The suite was run once against @mastra/core 1.86.0-alpha.7 with
  // @mastra/otel-exporter 1.6.2-alpha.1 and @mastra/observability 1.24.3-alpha.1,
  // with the gate overridden for that run: its never-affects, failures, records and
  // span-content tests passed. Run it against 1.86.0 when that is released.
  "@mastra/core": [[1, 85], [1, 86]],
  "@mastra/otel-exporter": [[1, 6], [1, 7]],
};

/** Combinations the route's tests have run against. */
export const MASTRA_TESTED: Array<Record<string, string>> = [
  {
    "@mastra/core": "1.85.0",
    "@mastra/otel-exporter": "1.6.0",
    "@mastra/observability": "1.24.1",
    "@ai-sdk/anthropic": "4.0.107",
    node: "22.13.0",
    tested: "2026-11-24",
  },
  {
    "@mastra/core": "1.85.0",
    "@mastra/otel-exporter": "1.6.1",
    "@mastra/observability": "1.24.2",
    "@ai-sdk/anthropic": "4.0.107",
    node: "22.13.0",
    tested: "2026-11-24",
  },
];

/** Whether the installed Mastra is inside the tested range; nothing is loaded. */
export function mastraSupport(installed?: Record<string, string | null>): Support {
  return support(MASTRA_RANGES, MASTRA_TESTED, installed);
}

/** The settings `exporterConfig` returns: an `OtelExporterConfig` of `@mastra/otel-exporter`. */
export interface MastraExporterConfig {
  /** Where the spans go, as `OtelExporter` requires a provider; the sending is `exporter`'s. */
  provider: { custom: { endpoint: string; protocol: "http/protobuf" } };
  signals: { traces: true; logs: false };
  /** nomi's span exporter: queues Mastra's spans on the observer's client. */
  exporter: SpanSender;
  resourceAttributes: Record<string, string>;
}

// The client whose nomi Mastra's exporter sends to, for calls made outside any scope.
let exporting: Client | null = null;

/** The attributes the receiver reads on the spans of a run Mastra aborted. */
export const RUN_ABORTED_ATTRIBUTE = "nomi.mastra.run_aborted";
export const IN_FLIGHT_ATTRIBUTE = "nomi.mastra.in_flight";

// Runs Mastra said it aborted (its onAbort callback), by Mastra's run ID: how each
// ended, and the tool calls that had not returned then (by span ID). Mastra puts the
// run ID on every span of the run, which is how the exporter knows them. Bounded:
// the oldest is forgotten first.
const MAX_ABORTED = 1024;
const aborted = new Map<string, { how: "cancelled" | "timeout"; tools: Set<string> }>();
// Tool calls now running inside within(), by Mastra's span ID.
const running = new Map<string, number>();

/** What the exporter adds to a span of an aborted run; null for any other span. */
function abortedAttributes(span: unknown): Record<string, unknown> | null {
  if (!aborted.size) return null;
  const s = span as { attributes?: Record<string, unknown>; spanContext?: () => { spanId?: unknown } } | null;
  const run = s?.attributes?.["mastra.metadata.runId"];
  const found = typeof run === "string" ? aborted.get(run) : undefined;
  if (!found) return null;
  const out: Record<string, unknown> = { [RUN_ABORTED_ATTRIBUTE]: found.how };
  const id = typeof s?.spanContext === "function" ? s.spanContext()?.spanId : undefined;
  if (typeof id === "string" && found.tools.has(id)) out[IN_FLIGHT_ATTRIBUTE] = true;
  return out;
}

function resource(observer: Observer, client: Client): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const identity = client.identity;
    if (identity.project !== undefined) out["nomi.project"] = identity.project;
    out["nomi.agent"] = identity.agent;
    const roots = (identity.repository as { root_commits?: unknown }).root_commits;
    if (Array.isArray(roots) && roots.length) out["nomi.root_commits"] = roots.join(";");
    const version = observer.diagnostics().code_version as { commit?: unknown } | null | undefined;
    if (version && typeof version.commit === "string" && version.commit) out["vcs.ref.head.revision"] = version.commit;
  } catch {
    // The identity is then on the scopes only.
  }
  return out;
}

/**
 * Settings for Mastra's `OtelExporter` that hand its spans to the observer's client,
 * which sends them to nomi:
 *
 *   const nomi = exporterConfig(observer);
 *   new Mastra({
 *     agents,
 *     ...(nomi && { observability: new Observability({ configs: { nomi: { serviceName: "support", exporters: [new OtelExporter(nomi)] } } }) }),
 *   });
 *
 * Returns null when nomi is off (the observer has no client), and when the
 * installed Mastra is outside the tested range: then one
 * `nomi: Mastra adapter off: ...` line is written and Mastra is left as it is
 * (`strict: true` throws instead). Flush Mastra before closing the observer
 * (`await mastra.observability.flush(); await observer.close();`): spans handed
 * over after the close are not sent, and one `nomi:` line says so.
 */
export function exporterConfig(observer: Observer, options: { strict?: boolean } = {}): MastraExporterConfig | null {
  const found = mastraSupport();
  if (!found.supported) {
    untested("Mastra", found, observer, { strict: options.strict, check: "mastraSupport() in runnomi-sdk/integrations/mastra" });
    return null;
  }
  try {
    const client = observer?.client;
    if (!client) return null;
    const config: MastraExporterConfig = {
      provider: {
        custom: {
          // OtelExporter does nothing without a provider. With `exporter` set it
          // builds no exporter of its own and sends nothing to this address itself.
          endpoint: `${client.scheme}://${authority(client)}/v1/traces`,
          protocol: "http/protobuf",
        },
      },
      // The receiver takes traces; Mastra's log export would be answered with 404.
      signals: { traces: true, logs: false },
      exporter: new SpanSender(client, abortedAttributes),
      resourceAttributes: resource(observer, client),
    };
    // Mastra's spans reach nomi in batches after the fact: a root scope says so in
    // its start event, so a run cut short can say model calls may be missing.
    client.batchedRoutes.add("opentelemetry_spans");
    exporting = client;
    return config;
  } catch {
    return null;
  }
}

/** Mastra's `tracingOptions`, as far as this file sets them. */
export interface MastraTracingOptions {
  traceId?: string;
  parentSpanId?: string;
  hideInput?: boolean;
  hideOutput?: boolean;
}

/**
 * Mastra's `tracingOptions` for one run, so it joins the open nomi scope:
 *
 *   await observer.observe("turn", { workflow: "support", group: conversationId }, () =>
 *     agent.generate(message, { tracingOptions: tracingOptions() }));
 *
 * With a scope open, `traceId` and `parentSpanId` name it (unless `extra` already
 * names a trace). When the observer does not capture content (the `metadata`
 * profile), `hideInput` and `hideOutput` are set, which is Mastra's own switch for
 * leaving prompts, replies and tool arguments and results out of what it exports.
 * `extra` is the application's own `tracingOptions` (tags, metadata); it is
 * returned with these added. Never throws.
 */
export function tracingOptions<T extends object>(extra?: T): T & MastraTracingOptions {
  const out = { ...(extra ?? {}) } as T & MastraTracingOptions;
  try {
    const frame = currentFrame();
    const client = (frame?.client as Client | undefined) ?? exporting;
    if (frame && out.traceId === undefined && out.parentSpanId === undefined) {
      out.traceId = frame.trace;
      out.parentSpanId = frame.span;
    }
    if (client && client.captureContent !== true) {
      out.hideInput = true;
      out.hideOutput = true;
    }
  } catch {
    // The run is then a run of its own, with Mastra's defaults.
  }
  return out;
}

/** What `runOptions` adds to a run's options. */
export interface MastraRunOptions {
  tracingOptions: MastraTracingOptions;
  /** Mastra's documented run ID: the application's own, or a new one. */
  runId: string;
  /** Mastra's documented callback for an aborted run; the application's own, if any, is still called. */
  onAbort: (event: unknown) => Promise<void> | void;
}

/** The options `runOptions` reads; everything else in the object is passed through. */
export interface MastraRunOptionsRead {
  abortSignal?: AbortSignal;
  onAbort?: (event: { steps: unknown[]; text?: string }) => Promise<void> | void;
  tracingOptions?: object;
}

// T as the caller wrote it, never inferred from where the result is used: Mastra's
// `generate` is generic, and inferring T from its parameter type gives options no
// caller wrote.
type AsGiven<T> = [T][T extends unknown ? 0 : never];

/**
 * The options for one `agent.generate` or `agent.stream`, the application's own
 * with nomi's added:
 *
 *   await observer.observe("turn", { workflow: "support", group: conversationId }, () =>
 *     agent.generate(message, runOptions({ abortSignal: signal, memory })));
 *
 * `tracingOptions` is `tracingOptions(options.tracingOptions)`: the run joins the
 * open nomi scope. `onAbort` is the callback Mastra calls when it aborts the run
 * (the `abortSignal` fired, by the application or by `AbortSignal.timeout`). Mastra
 * then returns normally with an empty answer; when the scope's function returns,
 * the scope is recorded from what Mastra and the signal said, never from timing or
 * message text: cancelled, or failed with error type `TimeoutError` when the
 * signal's reason is a `TimeoutError` (what `AbortSignal.timeout` sets). The scope
 * is the one open where `runOptions` is called, so call it inside the scope and, for
 * a stream, read the stream inside the scope too. A function that throws is
 * recorded from what it threw.
 *
 * `runId` is Mastra's documented run ID: the application's own when it gave one,
 * else a random UUID. Mastra puts it on every span of the run. When Mastra reports
 * the abort, the run's spans that nomi's exporter is then handed carry
 * `nomi.mastra.run_aborted` (`cancelled` or `timeout`), and a tool call that had not
 * returned from `within()` also `nomi.mastra.in_flight`. The receiver stores
 * Mastra's agent-run step, a model call with no reply and such a tool call as
 * cancelled, or failed with `TimeoutError`. That needs no scope: with none open,
 * Mastra's agent run is the run.
 *
 * The application's own `onAbort` is called with the same event and its result
 * returned. Nothing else in `options` is changed. Never throws.
 *
 * In TypeScript the options are typed as written here, not by `generate`, so an
 * option that is one of a few fixed strings needs `as const`
 * (`toolChoice: "auto" as const`). Or keep such options beside it, with nomi's last:
 * `agent.generate(message, { toolChoice: "auto", ...runOptions({ abortSignal: signal }) })`.
 * The `abortSignal` and an `onAbort` of the application's own always go inside
 * `runOptions`, never after it.
 */
export function runOptions<T extends object = {}>(options?: T & MastraRunOptionsRead): AsGiven<T> & MastraRunOptions {
  const given = (options ?? {}) as T & { tracingOptions?: object; onAbort?: unknown; abortSignal?: unknown };
  const own = given.onAbort;
  // Mastra's run ID is on every span of the run. The application's own is kept; with
  // none, this is a random one, as Mastra would have made.
  let runId = "";
  try {
    const named = (given as { runId?: unknown }).runId;
    runId = typeof named === "string" && named ? named : randomUUID();
  } catch {
    runId = "";
  }
  let frame: Frame | undefined;
  try {
    frame = currentFrame();
  } catch {
    frame = undefined;
  }
  const onAbort = (event: unknown): Promise<void> | void => {
    try {
      const signal = given.abortSignal as { aborted?: unknown; reason?: unknown } | null | undefined;
      const reason = signal && typeof signal === "object" && signal.aborted === true ? signal.reason : undefined;
      // For Mastra's own spans of this run, which the exporter has yet to be handed.
      if (runId && exporting && !aborted.has(runId)) {
        if (aborted.size >= MAX_ABORTED) aborted.delete(aborted.keys().next().value as string);
        aborted.set(runId, { how: errorType(reason) === "TimeoutError" ? "timeout" : "cancelled", tools: new Set(running.keys()) });
      }
      const data = frame?.data as Record<symbol, unknown> | undefined;
      if (data && data[ENDED_KEY] === undefined) {
        const ended: Ended = {
          // AbortSignal.timeout() aborts with a DOMException named TimeoutError.
          cancelled: errorType(reason) !== "TimeoutError",
          error: reason ?? new DOMException("This operation was aborted", "AbortError"),
        };
        data[ENDED_KEY] = ended;
      }
    } catch {
      // The scope then ends as the application's function does.
    }
    return typeof own === "function" ? (own as (event: unknown) => Promise<void> | void)(event) : undefined;
  };
  let tracing: MastraTracingOptions;
  try {
    tracing = tracingOptions(given.tracingOptions);
  } catch {
    tracing = {};
  }
  return { ...given, tracingOptions: tracing, onAbort, ...(runId ? { runId } : {}) } as AsGiven<T> & MastraRunOptions;
}

interface MastraSpan {
  id?: unknown;
  traceId?: unknown;
}

/**
 * Inside a Mastra tool, run `fn` with Mastra's span for this tool call as the
 * parent of any nomi scope opened in it:
 *
 *   execute: (input, context) => within(context, () =>
 *     observer.tool("refund", { arguments: input, actionId: input.order_id }, async (call) => {
 *       const done = await backoffice.refund(input);
 *       call.effect("committed", done.id);
 *       return done;
 *     }))
 *
 * `context` is the second argument Mastra passes to `execute` (its
 * `tracingContext.currentSpan` is read). Without a span there, or when the span is
 * in another trace than the open nomi scope, `fn` just runs. `fn` runs exactly
 * once and its result or error is returned unchanged. While `fn` runs the tool call
 * is known as in flight, so a run Mastra aborts meanwhile has it recorded as cut
 * short (see `runOptions`).
 */
export function within<T>(context: unknown, fn: () => T): T {
  let frame: Frame | null = null;
  let tool = "";
  try {
    const span = (context as { tracingContext?: { currentSpan?: MastraSpan } } | null | undefined)?.tracingContext?.currentSpan;
    const id = span?.id;
    const trace = span?.traceId;
    if (typeof id === "string" && /^[0-9a-f]{16}$/.test(id) && typeof trace === "string" && /^[0-9a-f]{32}$/.test(trace)) {
      tool = id;
      const current = currentFrame();
      if (current) {
        if (current.trace === trace) frame = { client: current.client, trace, span: id, parent: current };
      } else if (exporting) {
        frame = { client: exporting, trace, span: id, parent: undefined };
      }
    }
  } catch {
    frame = null;
  }
  const run = frame ? () => state.scopes.run(frame, fn) : fn;
  if (!tool) return run();
  // While the tool runs, its span is known as in flight: if Mastra aborts the run
  // before it returns, the exporter says so on the span Mastra ends.
  const id = tool;
  const done = () => {
    const left = (running.get(id) ?? 1) - 1;
    if (left > 0) running.set(id, left);
    else running.delete(id);
  };
  try {
    running.set(id, (running.get(id) ?? 0) + 1);
  } catch {
    return run();
  }
  return settle(run, done, done);
}

/** @internal Forget which client Mastra exports to (tests). */
export function _reset(): void {
  exporting = null;
  aborted.clear();
  running.clear();
}
