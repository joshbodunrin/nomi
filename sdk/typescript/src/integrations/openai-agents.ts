/**
 * OpenAI Agents SDK for JavaScript (`@openai/agents`) adapter: an additive tracing
 * processor plus optional tool hooks; the counterpart of the Python SDK's
 * `integrations/openai_agents.py`, sending the same events (wire mapping
 * `openai-agents/2`).
 *
 *   import * as agents from "@openai/agents";
 *   import { instrument, runHooks } from "runnomi-sdk/integrations/openai-agents";
 *
 *   instrument(observer, agents);          // once, at startup
 *   const runner = runHooks(observer, new Runner({ ... }));   // optional
 *
 * `instrument` registers a processor with the framework's own `addTraceProcessor`,
 * beside whatever is registered already: the default OpenAI exporter and the
 * application's processors keep running, and `instrument` wraps and patches nothing.
 *
 * Recorded from the framework's spans, as observed facts:
 * - model calls. Responses: returned model, response ID, status, tokens, the output
 *   cap the provider echoed. Chat Completions: requested model and tokens. Prompts
 *   and replies with content capture;
 * - tool calls: name, time, error state; arguments and result with content capture;
 * - the framework's own structure: task, agent, turn, handoff, guardrail and custom
 *   spans, with their parents;
 * - a Runner-managed model retry (`modelSettings.retry`): the failed call is its own
 *   errored step beside the next one.
 *
 * `runHooks(observer, runnerOrAgent)` listens for the framework's `agent_tool_start`
 * and `agent_tool_end` events on a Runner or an Agent (both are event emitters; the
 * application's own listeners are untouched). It gives each tool call its exact call
 * ID, and makes nomi observations made inside a function tool (`observer.tool(...)`
 * around an HTTP attempt) children of that tool's step. Without it the call ID is
 * matched from the model reply that asked for the call. `runHooks` only adds
 * listeners: it replaces and wraps no method of the Runner or Agent.
 *
 * A cancelled run. The framework ends an aborted run's spans with an error, exactly as
 * for a failure, and nothing on a span says which it was. The adapter therefore reads
 * the application's own `AbortSignal` where the application gave it to nomi: the
 * `signal` of an `observer.observe` scope around the run,
 *
 *   await observer.observe("turn", { signal }, () => runner.run(agent, input, { signal }));
 *
 * A step that ends in an error while that signal is aborted is recorded as cancelled,
 * not failed; a signal whose `reason` is a
 * `TimeoutError` (`AbortSignal.timeout`) is a timeout, and the step stays failed. No
 * error message or name is read for this, and nothing is inferred from timing.
 *
 * What it cannot record, and says so instead of filling in:
 * - model, tokens, status and reply when the application runs with
 *   `traceIncludeSensitiveData: false`: the framework then puts none of them on its
 *   spans (`usage_state: "missing"`);
 * - a failed model call's error class and HTTP status: the span carries only the
 *   message (recorded with content capture). An `observer.observe` scope around the
 *   run records the class and status of what the run threw;
 * - a cancelled run with no `observer.observe` scope given its `signal` around it:
 *   the `signal` in the run's own options is not seen (the framework's hooks and
 *   spans do not carry it, and the adapter does not wrap `run` to read it), so such a
 *   run is recorded as the framework reports it: failed;
 * - an aborted streamed run that ends without an error (the abort came between model
 *   calls): its steps are as the framework reports them, not cancelled;
 * - Chat Completions: the returned model, the stop reason and the requested output
 *   cap (the generation span has the requested model only; its reply is rebuilt by
 *   the framework for streamed calls, so its finish reason and model are not the
 *   provider's);
 * - retries inside the `openai` client (one longer model step);
 * - a tool function's file and line: JavaScript does not expose where a function
 *   was defined;
 * - the default tool error handler's message (the framework replaces it).
 *
 * Every callback is guarded: the adapter only queues events, never throws or
 * rejects into the run, and never stringifies application objects.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { wireId, type Client, type Metadata } from "../client";
import { installedVersion, support, untested, type Bounds, type Support } from "../compatibility";
import { encoded } from "../content";
import type { Observer } from "../observer";
import { errorType } from "../manual";
import { currentFrame, state, type Frame } from "../state";
import { ATTEMPTS_NOT_REPORTED, openaiClientEndpoint, usageCounts } from "./providers";
import { responseMetadata } from "./responses";

// --- The version gate ------------------------------------------------------------

/** Inclusive lower bound, exclusive upper bound, by release number. */
export const OPENAI_AGENTS_RANGES: Record<string, Bounds> = {
  "@openai/agents": [[0, 20], [0, 23]],
  openai: [[7, 2], [8]],
};
/** Combinations the adapter's tests have run against (Node 22.13.0, 2026-11-23). */
export const OPENAI_AGENTS_TESTED: Array<Record<string, string>> = [
  { "@openai/agents": "0.22.0", openai: "7.62.0" },
  { "@openai/agents": "0.21.0", openai: "7.62.0" },
  { "@openai/agents": "0.20.0", openai: "7.62.0" },
];

/** The version of `name` as a package next to `beside` resolves it (a transitive dependency). */
function versionBeside(name: string, beside: string): string | null {
  for (const base of [process.cwd(), process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : undefined]) {
    if (!base) continue;
    try {
      for (const dir of createRequire(path.join(base, "noop.js")).resolve.paths(beside) ?? []) {
        const at = path.join(dir, beside);
        if (!fs.existsSync(path.join(at, "package.json"))) continue;
        return installedVersion(name, fs.realpathSync(at));
      }
    } catch {
      // try the next place
    }
  }
  return null;
}

/**
 * Whether the installed `@openai/agents` and `openai` are in the tested range.
 * `openai` is looked for as the application resolves it and, failing that (a strict
 * package layout hides transitive dependencies), as `@openai/agents-openai` does.
 */
export function openaiAgentsSupport(): Support {
  return support(OPENAI_AGENTS_RANGES, OPENAI_AGENTS_TESTED, {
    "@openai/agents": installedVersion("@openai/agents"),
    openai: versionBeside("openai", "@openai/agents-openai") ?? installedVersion("openai"),
  });
}

// --- The shapes read from the framework (declared here: it is never imported) -----

interface SpanLike {
  traceId: string;
  spanId: string;
  parentId: string | null;
  startedAt: string | null;
  endedAt: string | null;
  error: { message?: unknown; data?: unknown } | null;
  spanData: Record<string, unknown> & { type?: unknown };
}

interface TraceLike {
  traceId: string;
  toJSON?(): unknown;
}

/** What `instrument` needs of the application's `@openai/agents` module. */
export interface AgentsModule {
  addTraceProcessor(processor: Processor): void;
  getCurrentSpan?: () => unknown;
}

/** A Runner or an Agent: the framework's event emitters. */
export interface HookTarget {
  on(event: string, listener: (...args: never[]) => void): unknown;
}

type Dict = Record<string, unknown>;
type Call = [id: unknown, name: unknown, args: unknown];

interface TraceState {
  trace: string;
  parent: string;
  /** Tool calls each model reply asked for, by the model span's parent. */
  calls: Map<string, Call[]>;
  /** What the hooks said about a tool span, by span ID. */
  tools: Map<string, Dict>;
}

export const TOOL_CODE_UNAVAILABLE =
  "JavaScript does not expose where a function was defined, so a tool function's file and line are not recorded on this route";
export const STOP_REASON_NOT_REPORTED =
  "not reported on this route: the Agents SDK's Chat Completions generation span carries the reply as the " +
  "framework rebuilt it, so its finish reason is not known to be the provider's";
export const REQUESTED_MODEL_NOT_ON_SPAN =
  "not recorded on this route: the Agents SDK's Responses span holds the response, not the request, so the model " +
  "the call asked for is not on it (the response's model is shown as returned)";
const MAX_TRACES = 1024;

const isObject = (value: unknown): value is Dict => value !== null && typeof value === "object" && !Array.isArray(value);

/** JSON data only, to any depth the client's bounds allow; no application objects. */
function plain(value: unknown, depth = 0): boolean {
  // An absent optional field (undefined) is left out when the event is encoded.
  if (value === null || value === undefined || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (depth > 32) return false;
  if (Array.isArray(value)) return value.every((item) => plain(item, depth + 1));
  if (typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value as Dict).every((item) => plain(item, depth + 1));
}

/**
 * Usage as reported, or missing. A stream that carried no usage leaves the
 * framework's counters at zero; a model call always reads at least one input token,
 * so zero input and zero output is recorded as missing, never as zero.
 */
function usageFacts(usage: unknown, responses = false): Dict {
  if (!isObject(usage)) return { usage_state: "missing" };
  let counts: Dict;
  if (responses) {
    counts = responseMetadata({ usage }).usage as Dict;
  } else {
    // Chat Completions names (prompt_tokens, ...) or the framework's own on a failed call.
    const details = (group: string, name: string) => (isObject(usage[group]) ? (usage[group] as Dict)[name] : undefined);
    counts = usageCounts({
      ...usage,
      cached_input_tokens: details("prompt_tokens_details", "cached_tokens") ?? details("input_tokens_details", "cached_tokens"),
      reasoning_tokens: details("completion_tokens_details", "reasoning_tokens") ?? details("output_tokens_details", "reasoning_tokens"),
    });
  }
  if (!counts.input_tokens && !counts.output_tokens) return { usage_state: "missing" };
  return { usage: counts, usage_state: "reported" };
}

// --- The application's own abort signal ---------------------------------------------

const isSignal = (value: unknown): value is AbortSignal =>
  typeof AbortSignal === "function" && value instanceof AbortSignal;

/**
 * The application's abort signals that have fired, where a framework span is ending:
 * those of the nomi scopes around it (the framework calls its tracing processors
 * inside the run's own async context). Returns the type
 * of the first one's `reason` (a field read: `AbortError` for `controller.abort()`,
 * `TimeoutError` for `AbortSignal.timeout`), or null when none has fired or none was
 * given.
 */
function abortedBy(client: Client): string | null {
  const signals: AbortSignal[] = [];
  for (let frame = currentFrame(), depth = 0; frame && depth < 64; frame = frame.parent, depth += 1) {
    if (frame.client === client && isSignal(frame.signal)) signals.push(frame.signal);
  }
  for (const signal of signals) if (signal.aborted) return errorType(signal.reason);
  return null;
}

// --- Explanations: only explicitly typed, exposed content -------------------------

/** The port of the Python SDK's `integrations/explanations.py`. */
function explanations(client: Client, span: SpanLike, response: unknown, output: unknown, trace: string, parent: string): Dict {
  const type = span.spanData.type;
  const surface = type === "response" ? "ResponseSpanData.response.output" : "GenerationSpanData.output";
  const responseId = isObject(response) && typeof response.id === "string" ? response.id : null;
  const created = isObject(response) ? (response.created_at ?? null) : null;
  const coverage: Dict = {
    surface,
    availability: Array.isArray(output) ? "observed" : "absent_or_upstream_disabled",
    commentary: "requires_explicit_phase",
    reasoning: "summary_text_only",
    emitted: 0,
    unsupported_items: 0,
    unsupported_blocks: 0,
    empty_reasoning_summaries: 0,
    native_causal_action_links: "unavailable",
  };
  if (!Array.isArray(output)) return coverage;
  let emitted = 0;
  let blockLimited = false;
  const bump = (key: string) => (coverage[key] = (coverage[key] as number) + 1);
  for (const [i, item] of output.slice(0, 64).entries()) {
    if (!isObject(item)) {
      bump("unsupported_items");
      continue;
    }
    const kind = item.type;
    let category: string;
    let blocks: unknown;
    let fieldName: string;
    if (kind === "reasoning") {
      category = "provider_reasoning_summary";
      blocks = item.summary || [];
      if (!Array.isArray(blocks) || !blocks.length) bump("empty_reasoning_summaries");
      fieldName = "summary";
    } else if (item.role === "assistant" && (kind === "message" || kind === undefined || kind === null)) {
      category = item.phase === "commentary" ? "assistant_commentary" : "assistant_output";
      blocks = item.content || [];
      if (typeof blocks === "string") blocks = [{ type: "output_text", text: blocks }];
      fieldName = "content";
    } else {
      bump("unsupported_items");
      continue;
    }
    const list = Array.isArray(blocks) ? blocks : [];
    blockLimited ||= list.length > 64;
    for (const [j, block] of list.slice(0, 64).entries()) {
      if (!isObject(block) || block.type !== (kind === "reasoning" ? "summary_text" : "output_text") || typeof block.text !== "string") {
        bump("unsupported_blocks");
        continue;
      }
      if (emitted === 64) break;
      const itemId = item.id ?? null;
      // Identity uses supplied IDs where possible, never text equality.
      const key = [surface, responseId || span.spanId, itemId || i, category, j];
      client._explanation(
        trace,
        wireId(span.spanId, 8),
        parent,
        {
          explanation_id: wireId(encoded(key), 16),
          category,
          origin: "model_response",
          source_surface: surface,
          source_path: `output[${i}].${fieldName}[${j}]`,
          provider_trace_id: span.traceId,
          provider_span_id: span.spanId,
          provider_parent_id: span.parentId,
          response_id: responseId,
          message_id: kind !== "reasoning" ? itemId : null,
          item_id: itemId,
          output_index: i,
          content_index: j,
          source_type: kind ?? null,
          source_phase: item.phase ?? null,
          source_time: created === null ? null : { value: created, scope: "response.created_at", format: "unix_seconds" },
          action_relationships: [],
        },
        block.text,
      );
      emitted += 1;
    }
    if (emitted === 64) break;
  }
  coverage.emitted = emitted;
  coverage.scan_limited = output.length > 64 || emitted === 64 || blockLimited;
  return coverage;
}

// --- The processor ----------------------------------------------------------------

/**
 * The tracing processor `instrument` registers. Its methods are the framework's
 * `TracingProcessor` interface; each resolves at once and never rejects.
 */
export class Processor {
  enabled = true;
  readonly #client: Client;
  readonly #traces = new Map<string, TraceState>();
  /** @internal The application's `getCurrentSpan`, for the tool hooks. */
  _currentSpan: (() => unknown) | null = null;

  constructor(client: Client) {
    this.#client = client;
  }

  /** @internal */
  _state(traceId: string): TraceState {
    let found = this.#traces.get(traceId);
    if (!found) {
      // A trace whose end was never reported must not be kept for ever.
      if (this.#traces.size >= MAX_TRACES) this.#traces.delete(this.#traces.keys().next().value as string);
      found = { trace: wireId(traceId, 16), parent: "", calls: new Map(), tools: new Map() };
      this.#traces.set(traceId, found);
    }
    return found;
  }

  #guard(work: () => void): void {
    try {
      if (this.enabled) work();
    } catch {
      try {
        this.#client.count("callback_errors");
      } catch {
        // nothing more to do
      }
    }
  }

  /** @internal Called by the tool hooks from inside the tool's function span. */
  _noteTool(details: unknown): { trace: string; span: string } | null {
    if (!this.enabled || !this._currentSpan) return null;
    const span = this._currentSpan() as SpanLike | null | undefined;
    if (!span || !isObject(span.spanData) || span.spanData.type !== "function") return null;
    const info: Dict = { code_location_unavailable: TOOL_CODE_UNAVAILABLE };
    const call = isObject(details) ? details.toolCall : null;
    const callId = isObject(call) ? call.callId : null;
    if (typeof callId === "string" && callId) info.tool_call_id = callId.slice(0, 128);
    const found = this._state(span.traceId);
    found.tools.set(span.spanId, info);
    return { trace: found.trace, span: wireId(span.spanId, 8) };
  }

  #toolFacts(found: TraceState, span: SpanLike): Dict {
    const sd = span.spanData;
    const info = found.tools.get(span.spanId);
    found.tools.delete(span.spanId);
    if (info && "tool_call_id" in info) return { ...info, tool_call_id_basis: "run_hook" };
    const facts: Dict = { ...(info ?? { code_location_unavailable: TOOL_CODE_UNAVAILABLE }) };
    const calls = found.calls.get(span.parentId ?? "") ?? [];
    const matches = calls.filter((c) => c[1] === sd.name && (sd.input === null || sd.input === undefined || sd.input === "" || c[2] === sd.input));
    const ids = [...new Set(matches.map((c) => c[0]).filter((id): id is string => typeof id === "string"))].sort();
    if (ids.length === 1) {
      facts.tool_call_id = ids[0];
      facts.tool_call_id_basis = "matched_model_response";
    } else if (ids.length) {
      facts.tool_call_id_basis = "ambiguous_model_response";
      facts.tool_call_id_candidates = ids.slice(0, 16);
    } else {
      facts.tool_call_id_basis = "unknown";
    }
    return facts;
  }

  /** @internal The start or end of one span, as a nomi event. */
  _span(span: SpanLike, end: boolean): void {
    const c = this.#client;
    const sd = span.spanData;
    if (!isObject(sd) || typeof span.traceId !== "string" || typeof span.spanId !== "string") return;
    const found = this._state(span.traceId);
    const parentId = span.parentId ?? "";
    let data: Dict;
    let response: unknown = null;
    let output: unknown = null;
    if (sd.type === "function") {
      data = { type: "function", name: sd.name };
      if (c.captureContent) {
        data.input = plain(sd.input) ? sd.input : undefined;
        if (plain(sd.output)) data.output = sd.output;
        else data.output_omitted = "unsupported_object_no_stringification";
      }
      if (end) Object.assign(data, this.#toolFacts(found, span));
    } else if (sd.type === "response") {
      data = {
        type: "response",
        provider: "openai",
        provider_span_type: "response",
        // The Agents SDK's spans say nothing of the openai client's retries.
        provider_attempts_unavailable: ATTEMPTS_NOT_REPORTED,
        requested_model_unavailable: REQUESTED_MODEL_NOT_ON_SPAN,
      };
      response = isObject(sd._response) ? sd._response : null;
      if (typeof sd.response_id === "string") data.response_id = sd.response_id;
      if (isObject(response)) {
        if (typeof response.model === "string") data.model = response.model;
        if (typeof response.id === "string") data.response_id = response.id;
        if (typeof response.status === "string") data.status = response.status;
        Object.assign(data, usageFacts(response.usage, true));
        const cap = response.max_output_tokens;
        if (typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0) {
          // The Responses span holds no request; the provider echoes the cap.
          data.requested_max_output_tokens = cap;
          data.requested_max_output_tokens_source = "provider_response_echo";
        }
        output = Array.isArray(response.output) && plain(response.output) ? response.output : null;
        const asked: Call[] = [];
        for (const item of Array.isArray(output) ? output : []) {
          if (isObject(item) && item.type === "function_call") asked.push([item.call_id, item.name, item.arguments]);
        }
        this.#modelCalls(found, parentId, asked);
        if (c.captureContent) {
          data.instructions = typeof response.instructions === "string" ? response.instructions : undefined;
          data.input = plain(sd._input) ? sd._input : undefined;
          data.output = output ?? undefined;
        }
      } else if (end && span.error === null) {
        // traceIncludeSensitiveData: false leaves the reply off the span.
        data.usage_state = "missing";
      }
    } else if (sd.type === "generation") {
      data = { type: "response", provider_span_type: "generation", provider_attempts_unavailable: ATTEMPTS_NOT_REPORTED };
      const config = isObject(sd.model_config) ? sd.model_config : {};
      // Chat Completions through the openai client goes to whatever base URL the
      // client was given (Ollama, vLLM, ...); recorded when the framework reports it.
      if (typeof config.base_url === "string") Object.assign(data, openaiClientEndpoint(config.base_url));
      if (typeof sd.model === "string") data.requested_model = sd.model;
      const cap = config.max_tokens;
      if (typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0) {
        data.requested_max_output_tokens = cap;
        data.requested_max_output_tokens_source = "request";
      }
      // The span's output is the Chat Completions reply itself (one object); its
      // messages are what the Python SDK's span carries.
      const replies = Array.isArray(sd.output) && plain(sd.output) ? (sd.output as unknown[]) : null;
      const reply = replies && isObject(replies[0]) ? replies[0] : null;
      const messages: unknown[] = [];
      for (const item of replies ?? []) {
        const choices = isObject(item) && Array.isArray(item.choices) ? item.choices : isObject(item) && "role" in item ? [{ message: item }] : [];
        for (const choice of choices) if (isObject(choice) && isObject(choice.message)) messages.push(choice.message);
      }
      output = replies ? messages : null;
      if (end) {
        Object.assign(data, usageFacts(isObject(sd.usage) ? sd.usage : reply?.usage));
        data.stop_reason_unavailable = STOP_REASON_NOT_REPORTED;
        const asked: Call[] = [];
        for (const message of messages) {
          const calls = isObject(message) && Array.isArray(message.tool_calls) ? message.tool_calls : [];
          for (const call of calls) {
            if (!isObject(call)) continue;
            const fn = isObject(call.function) ? call.function : {};
            asked.push([call.id, fn.name, fn.arguments]);
          }
        }
        this.#modelCalls(found, parentId, asked);
      }
      if (c.captureContent) {
        data.input = plain(sd.input) ? sd.input : undefined;
        data.output = output ?? undefined;
      }
    } else {
      // task, agent, turn, handoff, guardrail, custom, ...: the framework's own
      // fields, when they are plain data. A task's or turn's usage is the sum of its
      // model calls, which are recorded themselves: left out so it is not counted twice.
      data = {};
      for (const [key, value] of Object.entries(sd)) if (key !== "usage" && plain(value)) data[key] = value;
    }
    data.provider_trace_id = span.traceId;
    data.provider_span_id = span.spanId;
    data.provider_parent_id = span.parentId ?? null;
    const error = span.error;
    if (error && c.captureContent) {
      data.error = plain(error) ? error : { message: typeof error.message === "string" ? error.message : undefined };
      // A tool error the framework handled: its span message is generic ("Error
      // running tool (non-fatal)"); the tool's own error text, when the framework
      // kept it, is in the span error's data.
      const detail = isObject(error.data) ? error.data.error : null;
      if (sd.type === "function" && typeof detail === "string" && detail) {
        data.error = { message: detail, framework_message: typeof error.message === "string" ? error.message : undefined };
      }
    }
    const trace = found.trace;
    const operation = wireId(span.spanId, 8);
    const parent = span.parentId ? wireId(span.parentId, 8) : found.parent;
    if (end && (sd.type === "response" || sd.type === "generation")) {
      data.explanation_capture = explanations(c, span, response, output, trace, parent);
    }
    // The framework ends an aborted step with an error, as it does a failed one. It
    // is a cancellation when the application's own signal has fired; a signal that
    // timed out is a timeout, which stays an error.
    const reason = end && error ? abortedBy(c) : null;
    if (reason !== null) data.abort_signal_reason = reason;
    const meta: Metadata = c.metadata(data);
    if (end) {
      if (typeof span.startedAt !== "string" || typeof span.endedAt !== "string") return;
      if (reason !== null && reason !== "TimeoutError") c.lifecycle("cancelled", trace, operation, parent, meta);
      c.completed(trace, operation, parent, span.startedAt, span.endedAt, meta, { error: Boolean(error) });
    } else {
      c.lifecycle("start", trace, operation, parent, meta, typeof span.startedAt === "string" ? span.startedAt : null);
    }
  }

  /** Remember which tool calls a model reply asked for, under its parent. */
  #modelCalls(found: TraceState, parentId: string, asked: Call[]): void {
    if (!asked.length) return;
    const list = found.calls.get(parentId) ?? [];
    list.push(...asked);
    found.calls.set(parentId, list);
  }

  async onTraceStart(trace: TraceLike): Promise<void> {
    this.#guard(() => {
      const c = this.#client;
      const found = this._state(trace.traceId);
      // A run started inside a nomi scope joins that scope's run. Trace grouping is
      // metadata, not a timed operation of its own.
      const current = currentFrame();
      if (current && current.client === c) {
        found.trace = current.trace;
        found.parent = current.span;
      }
      const exported = typeof trace.toJSON === "function" ? trace.toJSON() : null;
      const data: Dict = {};
      for (const [key, value] of Object.entries(isObject(exported) ? exported : {})) if (plain(value)) data[key] = value;
      c.lifecycle("producer", found.trace, wireId(trace.traceId + ":group", 8), "", c.metadata(data));
    });
  }

  async onTraceEnd(trace: TraceLike): Promise<void> {
    this.#guard(() => {
      this.#traces.delete(trace.traceId);
    });
  }

  async onSpanStart(span: SpanLike): Promise<void> {
    this.#guard(() => this._span(span, false));
  }

  async onSpanEnd(span: SpanLike): Promise<void> {
    this.#guard(() => this._span(span, true));
  }

  /**
   * The framework calls these when its own provider is flushed or shut down (it
   * shuts down at exit). nomi's delivery is the client's: it is not awaited here, so
   * the framework's shutdown takes no longer because nomi is slow or down.
   */
  async forceFlush(): Promise<void> {
    // Nothing is held here: every event is already in the client's queue.
  }

  async shutdown(_timeout?: number): Promise<void> {
    // The client is closed by the application (or by Observer.fromEnv at exit).
  }
}

// --- Registration -----------------------------------------------------------------

const processors = new WeakMap<Client, Processor>();
const hooked = new WeakMap<object, WeakSet<Processor>>();

function target(value: Observer | Client | null | undefined): Client | null {
  if (value === null || value === undefined) return null;
  const client = (value as { client?: unknown }).client;
  if (client !== undefined && typeof (value as { observe?: unknown }).observe === "function") return (client as Client | null) ?? null;
  return value as Client;
}

/**
 * Register nomi's processor with the application's `@openai/agents` module, beside
 * the processors already there; safe to call more than once.
 *
 * Returns the processor, or null for a disabled Observer. When the installed
 * `@openai/agents` or `openai` is outside the tested range it registers nothing,
 * returns null and says so once (the agent runs unchanged); `strict: true` throws
 * instead. A module without `addTraceProcessor` is treated the same way.
 */
export function instrument(observer: Observer | Client | null | undefined, agents: AgentsModule, options: { strict?: boolean } = {}): Processor | null {
  const client = target(observer);
  if (client === null) return null;
  const found = openaiAgentsSupport();
  if (!found.supported) {
    untested("OpenAI Agents", found, observer as { notes?: unknown }, { strict: options.strict, check: "openaiAgentsSupport() in runnomi-sdk/integrations/openai-agents" });
    return null;
  }
  if (!agents || typeof agents.addTraceProcessor !== "function") {
    if (options.strict) throw new TypeError("instrument(observer, agents): pass the application's @openai/agents module");
    const note = "OpenAI Agents adapter off: instrument() was not given the @openai/agents module; it records nothing";
    const notes = (observer as { notes?: unknown }).notes;
    if (Array.isArray(notes) && !notes.includes(note)) notes.push(note);
    return null;
  }
  let processor = processors.get(client);
  if (!processor) {
    processor = new Processor(client);
    try {
      agents.addTraceProcessor(processor);
    } catch (error) {
      if (options.strict) throw error;
      try {
        client.count("callback_errors");
      } catch {
        // nothing more to do
      }
      return null;
    }
    processors.set(client, processor);
  }
  if (typeof agents.getCurrentSpan === "function") processor._currentSpan = () => agents.getCurrentSpan!();
  return processor;
}

/**
 * Listen for tool calls on a Runner or an Agent, for exact tool-call IDs and for
 * nesting nomi observations made inside a function tool under that tool's step.
 * Call `instrument` first. Returns `runnerOrAgent` itself, so it can wrap the place
 * the Runner is created; the application's own listeners keep working, and no method
 * is replaced or wrapped. For a disabled Observer, an adapter that is off or a value that is not an event emitter
 * it does nothing.
 */
export function runHooks<T>(observer: Observer | Client | null | undefined, runnerOrAgent: T): T {
  try {
    const client = target(observer);
    const processor = client ? processors.get(client) : undefined;
    const emitter = runnerOrAgent as unknown as HookTarget | null;
    if (!client || !processor || !emitter || typeof emitter.on !== "function") return runnerOrAgent;
    let seen = hooked.get(emitter);
    if (!seen) hooked.set(emitter, (seen = new WeakSet()));
    if (seen.has(processor)) return runnerOrAgent;
    seen.add(processor);
    // The frames this listener made current: each remembers what was current before.
    const made = new WeakSet<Frame>();
    emitter.on("agent_tool_start", ((...args: unknown[]) => {
      try {
        // A Runner's event is (context, agent, tool, details); an Agent's is
        // (context, tool, details).
        const noted = processor._noteTool(args[args.length - 1]);
        if (!noted) return;
        const current = currentFrame();
        if (current && current.client === client && current.span === noted.span) return;
        // While the tool runs, nomi observations made inside it nest under its step.
        const frame: Frame = { client, trace: noted.trace, span: noted.span, parent: current };
        made.add(frame);
        state.scopes.enterWith(frame);
      } catch {
        client.count("callback_errors");
      }
    }) as (...args: never[]) => void);
    emitter.on("agent_tool_end", (() => {
      try {
        const current = currentFrame();
        if (current && made.has(current)) state.scopes.enterWith(current.parent);
      } catch {
        client.count("callback_errors");
      }
    }) as (...args: never[]) => void);
  } catch {
    // Hooks that cannot be added leave the run as it was.
  }
  return runnerOrAgent;
}
