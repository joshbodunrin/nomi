/**
 * The Vercel AI SDK route: the AI SDK's own OpenTelemetry GenAI spans, plus nomi's
 * scopes and declarations. The counterpart of the Python SDK's "GenAI spans plus the
 * SDK" shape for Pydantic AI and Google ADK.
 *
 * The AI SDK traces itself: `registerTelemetry(new OpenTelemetry())` from
 * `@ai-sdk/otel` writes a span for every `generateText`/`streamText` call, model
 * call and tool call, and the application's OpenTelemetry SDK exports them to the
 * home's receiver, which reads them (mapping `otel-genai/1`). Nothing here wraps or
 * patches the AI SDK, a provider or a tool: this file never loads them.
 *
 * What nomi adds, and where it comes from:
 *
 * - Scopes, decisions, issues, effects with attempts, expected exceptions, idle, the
 *   commit, the dirty tree, the identity and the producer: the core SDK
 *   (`observer.observe(...)` and the rest), as for any application.
 * - One run: inside an `observer.observe` scope the AI SDK's spans are the scope's
 *   children, and an `observer.tool(...)` made inside an AI SDK tool is the child of
 *   that tool's span. That is the core's OpenTelemetry bridge (`otel-context.ts`);
 *   it needs a registered tracer provider and context manager, which `NodeSDK` sets.
 * - `instrument(observer)` returns the few things the setup needs from nomi:
 *     `exporter(OTLPTraceExporter)`   the span exporter for this nomi, built from the
 *                                     endpoint and token the observer already has,
 *                                     with a 500 ms timeout. A failed export is
 *                                     counted for nomi's one closing line and is not
 *                                     raised into the application (uncaught, the
 *                                     rejection of `sdk.shutdown()` ends the process
 *                                     with exit code 1 after the agent's work).
 *     `exporter(anExporter)`          the same guard around an exporter the
 *                                     application built itself (for example from the
 *                                     `OTEL_EXPORTER_OTLP_*` variables), applied only
 *                                     when that exporter sends to this nomi.
 *     `resourceAttributes()`          the commit and identity as resource attributes,
 *                                     for AI SDK calls made outside any scope.
 *   With the `metadata` profile (no content capture) the exporter leaves prompts,
 *   replies, tool arguments and results, tool definitions and error messages out of
 *   what it sends to nomi; the spans other exporters receive are untouched.
 *
 * What this route cannot record:
 *
 * - The code location of a model or tool step: the AI SDK's telemetry interface
 *   gives the tool's `execute` function, and JavaScript has no supported way to ask
 *   where a function was defined. An `observer.tool(...)` inside the tool has its own
 *   location (where it was called).
 * - Whether a step succeeded: the AI SDK leaves span status unset on success.
 * - Retries inside the AI SDK (`maxRetries`): one longer model span.
 * - The AI SDK's version on its spans: its instrumentation scope has no version.
 *
 * Outside the tested range (`vercelSupport()`), `instrument` says so once and the
 * exporter it returns sends nothing to nomi; scopes and declarations are still
 * recorded. `strict: true` throws instead.
 */
import type { Client } from "../client";
import { support, untested, type Bounds, type Support } from "../compatibility";
import { authority, sameReceiver } from "../endpoint";
import { guarded, type Observer } from "../observer";
import { onLoopback } from "../otel-export";
import { noticeOnce } from "../state";

/** Inclusive lower bound, exclusive upper bound, by release number. */
export const VERCEL_RANGES: Record<string, Bounds> = {
  ai: [[7, 0, 0], [7, 0, 182]],
  "@ai-sdk/otel": [[1, 0, 0], [1, 0, 182]],
};

/**
 * Combinations the adapter's tests ran against (2026-11-23, Node 22.13.0), each with
 * `@opentelemetry/sdk-node` and `@opentelemetry/exporter-trace-otlp-proto` 0.301.2.
 */
export const VERCEL_TESTED: Array<Record<string, string>> = [
  { ai: "7.0.0", "@ai-sdk/otel": "1.0.0", "@ai-sdk/anthropic": "4.0.0", "@ai-sdk/openai": "4.0.0" },
  { ai: "7.0.179", "@ai-sdk/otel": "1.0.179", "@ai-sdk/anthropic": "4.0.107", "@ai-sdk/openai": "4.0.122" },
  { ai: "7.0.181", "@ai-sdk/otel": "1.0.181", "@ai-sdk/anthropic": "4.0.107", "@ai-sdk/openai": "4.0.122" },
];

/** Whether the installed AI SDK is inside the tested range; loads no package. */
export function vercelSupport(): Support {
  return support(VERCEL_RANGES, VERCEL_TESTED);
}

/** The export timeout of the exporter nomi builds, in milliseconds. */
export const EXPORT_TIMEOUT_MS = 500;

// --- The few OpenTelemetry shapes read here (the packages are the application's) ---

interface ExportResult {
  code: number;
  error?: Error;
}
/** `SpanExporter` from `@opentelemetry/sdk-trace-base`, as far as it is used here. */
export interface SpanExporterLike {
  export(spans: any[], resultCallback: (result: ExportResult) => void): void;
  shutdown(): Promise<void>;
  forceFlush?(): Promise<void>;
}
/** The options `OTLPTraceExporter` is constructed with. */
export interface OtlpExporterOptions {
  url: string;
  headers: Record<string, string>;
  timeoutMillis: number;
}
export type SpanExporterClass<T extends SpanExporterLike = SpanExporterLike> = new (options: OtlpExporterOptions) => T;

const SUCCESS = 0; // ExportResultCode.SUCCESS in @opentelemetry/core

// --- Content -----------------------------------------------------------------------

/**
 * Span attributes that are facts about a call, not what was said in it. Without
 * content capture only these reach nomi; anything else the AI SDK writes (messages,
 * instructions, tool arguments and results, tool definitions, runtime context,
 * headers, provider metadata) is left out.
 */
const FACTS = new Set([
  "gen_ai.operation.name",
  "gen_ai.provider.name",
  "gen_ai.system",
  "gen_ai.request.model",
  "gen_ai.request.max_tokens",
  "gen_ai.response.model",
  "gen_ai.response.id",
  "gen_ai.response.finish_reasons",
  "gen_ai.usage.input_tokens",
  "gen_ai.usage.output_tokens",
  "gen_ai.usage.cache_read.input_tokens",
  "gen_ai.usage.cache_creation.input_tokens",
  "gen_ai.tool.name",
  "gen_ai.tool.call.id",
  "gen_ai.tool.type",
  "gen_ai.agent.name",
  "gen_ai.workflow.name",
  "gen_ai.conversation.id",
  "gen_ai.client.operation.duration",
  "gen_ai.execute_tool.duration",
  "http.request.resend_count",
  "error.type",
]);
/** Of an exception event, only its type is a fact; the message and stack trace are content. */
const EVENT_FACTS = new Set(["exception.type"]);

type Bag = Record<string, unknown>;
const bag = (value: unknown): Bag | null => (value !== null && typeof value === "object" ? (value as Bag) : null);

function only(attributes: unknown, kept: Set<string>): Bag {
  const out: Bag = {};
  for (const [key, value] of Object.entries(bag(attributes) ?? {})) if (kept.has(key)) out[key] = value;
  return out;
}

/** A view of a finished span without its content; the span itself is not changed. */
function withoutContent(span: unknown): unknown {
  const target = bag(span);
  if (!target) return span;
  const attributes = only(target.attributes, FACTS);
  const events = (Array.isArray(target.events) ? target.events : []).map((event) => ({ ...event, attributes: only(bag(event)?.attributes, EVENT_FACTS) }));
  const status = bag(target.status) ? { code: (target.status as Bag).code } : target.status;
  return new Proxy(target, {
    get(inner, key) {
      if (key === "attributes") return attributes;
      if (key === "events") return events;
      if (key === "status") return status;
      const value = Reflect.get(inner, key, inner);
      return typeof value === "function" ? value.bind(inner) : value;
    },
  });
}

// --- Where an exporter sends ---------------------------------------------------------

const LOCAL = ["127.0.0.1", "localhost", "::1", "[::1]"];

function names(client: Client, endpoint: unknown): boolean {
  try {
    if (typeof endpoint !== "string" || !endpoint) return false;
    // A client sending to another host: its own scheme, host and port.
    if (!onLoopback(client)) return sameReceiver(client, endpoint);
    const url = new URL(endpoint);
    return url.protocol === "http:" && LOCAL.includes(url.hostname) && Number(url.port || 80) === client.port;
  } catch {
    return false;
  }
}

/**
 * The URL an exporter the application built sends to: its own `url`, the OTLP
 * exporter's parameters where they can be read (properties OpenTelemetry does not
 * document), else the endpoint in the environment, which is how it was configured
 * when it was given no URL. Null when none of them says.
 */
function destination(exporter: unknown): string | null {
  const found = [
    bag(exporter)?.url,
    bag(bag(bag(bag(bag(exporter)?._delegate)?._transport)?._transport)?._parameters)?.url,
    bag(bag(bag(exporter)?._delegate)?._transport)?.url,
  ].find((u) => typeof u === "string" && u !== "");
  if (typeof found === "string") return found;
  const env = process.env;
  if (env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) return env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  if (env.OTEL_EXPORTER_OTLP_ENDPOINT) return env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/+$/, "") + "/v1/traces";
  return null;
}

/** The exporter's timeout in milliseconds where it can be read (undocumented), else from the environment, else null. */
function timeoutOf(exporter: unknown): number | null {
  const read = bag(bag(exporter)?._delegate)?._timeout;
  if (typeof read === "number" && Number.isFinite(read)) return read;
  for (const name of ["OTEL_EXPORTER_OTLP_TRACES_TIMEOUT", "OTEL_EXPORTER_OTLP_TIMEOUT"]) {
    const value = Number(process.env[name] ?? "");
    if (process.env[name] && Number.isFinite(value)) return value;
  }
  return null;
}

// --- The exporters -------------------------------------------------------------------

/** Sends nothing: nomi is not enabled, or the adapter is off. */
class Nothing implements SpanExporterLike {
  export(_spans: unknown[], resultCallback: (result: ExportResult) => void): void {
    resultCallback({ code: SUCCESS });
  }
  shutdown(): Promise<void> {
    return Promise.resolve();
  }
  forceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * An exporter that sends to this nomi, guarded: nomi being down, slow or refusing is
 * said in nomi's one closing line and never reaches the application through the
 * span processor (whose `shutdown()` otherwise rejects with the export's error).
 */
class ToNomi implements SpanExporterLike {
  readonly #inner: SpanExporterLike;
  readonly #client: Client;
  /** Where it sends; read by the core to name the route on a run's first event. */
  readonly url: string;

  constructor(inner: SpanExporterLike, client: Client, url: string) {
    this.#inner = inner;
    this.#client = client;
    this.url = url;
  }

  export(spans: unknown[], resultCallback: (result: ExportResult) => void): void {
    let answered = false;
    const answer = (failed: boolean): void => {
      if (answered) return;
      answered = true;
      if (failed) guarded(() => this.#client.spanExportFailed());
      // The processor is told the batch is dealt with either way: the loss is nomi's
      // to report, and it is, in the client's closing line.
      try {
        resultCallback({ code: SUCCESS });
      } catch {
        // the processor's own callback failing is not nomi's to handle
      }
    };
    try {
      const sent = this.#client.captureContent ? spans : spans.map(withoutContent);
      this.#inner.export(sent, (result) => answer(!result || result.code !== SUCCESS));
    } catch {
      answer(true);
    }
  }

  async shutdown(): Promise<void> {
    try {
      await this.#inner.shutdown();
    } catch {
      // as for a failed export: nothing of nomi's is raised into the application
    }
  }

  async forceFlush(): Promise<void> {
    try {
      await this.#inner.forceFlush?.();
    } catch {
      // see shutdown
    }
  }
}

// --- instrument ------------------------------------------------------------------------

export interface VercelOptions {
  /** Throw when the installed AI SDK is outside the tested range, instead of switching off. */
  strict?: boolean;
}

export interface VercelTracing {
  /** True when nomi is enabled and the installed AI SDK is inside the tested range. */
  readonly recording: boolean;
  /** The support report `instrument` acted on (`vercelSupport()`). */
  readonly support: Support;
  /**
   * The span exporter for this nomi. Pass the `OTLPTraceExporter` class from
   * `@opentelemetry/exporter-trace-otlp-proto` and nomi constructs it for its own
   * receiver (`{ url, headers, timeoutMillis }`, `timeoutMillis` 500 unless given);
   * or pass an exporter you built, which is guarded when it sends to this nomi and
   * returned as it is when it sends anywhere else. When nomi is not enabled or the
   * adapter is off, the class form gives an exporter that sends nothing, and an
   * exporter of yours that sends to this nomi is replaced by one that sends nothing.
   */
  exporter<T extends SpanExporterLike>(exporter: SpanExporterClass<T> | T, options?: { timeoutMillis?: number }): SpanExporterLike;
  /**
   * `vcs.ref.head.revision`, `nomi.project`, `nomi.agent`, `nomi.agent_basis` and
   * `nomi.root_commits`, as the observer reports them, for the OpenTelemetry
   * resource: AI SDK calls made outside any `observe` scope then carry the commit and
   * identity too. Empty when nomi is not enabled; a value nomi does not know is left out.
   */
  resourceAttributes(): Record<string, string>;
}

function attributes(observer: Observer): Record<string, string> {
  const out: Record<string, string> = {};
  const client = observer.client;
  if (!client) return out;
  const commit = bag(bag(observer.diagnostics())?.code_version)?.commit;
  if (typeof commit === "string" && commit) out["vcs.ref.head.revision"] = commit;
  const identity = client.identity;
  if (typeof identity.project === "string" && identity.project) out["nomi.project"] = identity.project;
  if (typeof identity.agent === "string" && identity.agent) {
    out["nomi.agent"] = identity.agent;
    if (typeof identity.agent_basis === "string" && identity.agent_basis) out["nomi.agent_basis"] = identity.agent_basis;
  }
  const roots = bag(identity.repository)?.root_commits;
  if (Array.isArray(roots) && roots.length && roots.every((r) => typeof r === "string")) out["nomi.root_commits"] = roots.join(";");
  return out;
}

/**
 * Set up the Vercel AI SDK route for `observer`. Call it once, where the observer is
 * created; it changes nothing by itself and never throws (unless `strict`).
 *
 *   const observer = Observer.fromEnv("support-desk", { project: "shop", agent: "support" });
 *   const tracing = instrument(observer);
 *   const sdk = new NodeSDK({ traceExporter: tracing.exporter(OTLPTraceExporter), metricReaders: [] });
 *   sdk.start();
 *   registerTelemetry(new OpenTelemetry());
 *   ...
 *   await sdk.shutdown();
 *   await observer.close();
 */
export function instrument(observer: Observer, options: VercelOptions = {}): VercelTracing {
  const found = vercelSupport();
  if (!found.supported) {
    untested("Vercel AI SDK", found, observer, { strict: options.strict, check: "vercelSupport() in runnomi-sdk/integrations/vercel" });
  }
  const client = observer?.client ?? null;
  const recording = found.supported && client !== null;
  return {
    recording,
    support: found,
    exporter(given, exporterOptions = {}) {
      const mine = typeof given === "function";
      try {
        if (mine) {
          if (!recording || !client) return new Nothing();
          const url = `${client.scheme}://${authority(client)}/v1/traces`;
          const timeout = exporterOptions.timeoutMillis;
          const inner = new given({
            url,
            headers: { Authorization: "Bearer " + client.token },
            timeoutMillis: typeof timeout === "number" && timeout > 0 ? timeout : EXPORT_TIMEOUT_MS,
          });
          client.batchedRoutes.add("opentelemetry_spans");
          return new ToNomi(inner, client, url);
        }
        // An exporter the application built: it is nomi's to guard only when it
        // sends to this nomi.
        if (!client) return given;
        const url = destination(given);
        if (url === null || !names(client, url)) return given;
        if (!recording) return new Nothing();
        const timeout = timeoutOf(given);
        if (timeout === null || timeout > 1000) {
          const note =
            `the span exporter for nomi has ${timeout === null ? "no timeout nomi can read" : `a timeout of ${timeout} ms`}; ` +
            "with nomi down or not answering, each export holds the process up to that long " +
            `(the exporter's default is 10 s). Set OTEL_EXPORTER_OTLP_TRACES_TIMEOUT=${EXPORT_TIMEOUT_MS}`;
          if (!observer.notes.includes(note)) observer.notes.push(note);
          noticeOnce("vercel-export-timeout", "nomi: " + note);
        }
        client.batchedRoutes.add("opentelemetry_spans");
        return new ToNomi(given, client, url);
      } catch {
        // Could not set up: an exporter of nomi's making sends nothing; the
        // application's own is left as it was.
        return mine ? new Nothing() : (given as SpanExporterLike);
      }
    },
    resourceAttributes() {
      return guarded(() => attributes(observer), {});
    },
  };
}
