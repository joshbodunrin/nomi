/**
 * LangChain.js and LangGraph.js adapter: one callback handler, attached once per
 * process. The counterpart of the Python SDK's `nomi/integrations/langchain.py`.
 *
 *   import * as context from "@langchain/core/context";
 *   import { instrument } from "runnomi-sdk/integrations/langchain";
 *
 *   instrument(observer, context);   // once, at startup, at the top level of the entry file
 *
 * `instrument` registers the handler through `@langchain/core`'s configure hook
 * (`registerConfigureHook` and `setContextVariable`, the public exports of
 * `@langchain/core/context`), so every LangChain or LangGraph run started from that
 * point on reports to nomi with no change at the app's `invoke`/`stream` calls. It is
 * added beside the callbacks the app passes and beside LangSmith; it replaces nothing.
 * The application passes the module because this file must not load the framework,
 * and because the module the application imports is the copy its runs read (the
 * package ships an ES module build and a CommonJS build, each with its own hook list).
 *
 * The hook lives in LangChain's own asynchronous context: it reaches every run started
 * from the code that called `instrument` and from anything that code starts later
 * (servers, timers, requests). A run started from a context that began earlier does
 * not see it. For such a run pass the returned handler in `callbacks`:
 * `graph.invoke(input, { callbacks: [handler] })`; it is never added twice.
 *
 * Recorded as observed facts: model calls (requested and returned model, the output
 * cap the request carried, stop reason, usage, provider response ID, prompts and
 * replies under the dev profile), tool calls (name, arguments, result, error, the
 * provider's tool-call ID), chains, and LangGraph nodes as steps. A field the callback
 * does not give is left out, never filled in. Decisions, issues, results, effects and
 * logical actions stay the application's to declare.
 *
 * Not available on this route:
 * - a tool's code location: the callback carries the tool's name, not its function,
 *   and a JavaScript function has no readable source position;
 * - retries inside one model call: a chat model's `maxRetries` loop (LangChain's
 *   `AsyncCaller`; `ChatAnthropic` gives its provider client `maxRetries: 0` and
 *   retries there) and the provider client's own are not reported to callbacks, so a
 *   call that was retried is one model call here and its attempts are unknown.
 *   `.withRetry()` and a LangGraph node's retry policy rerun the model, chain or
 *   node, and each attempt is recorded as its own step;
 * - a manual `observer.tool(...)` or `observer.observe(...)` made inside a LangChain
 *   tool joins the nomi scope around the run, not the tool's step: a callback cannot
 *   set the asynchronous context its tool runs in.
 *
 * Every callback is guarded: the handler only queues events, never throws into the
 * run, and never turns application objects other than errors into text.
 */
import { isCancellation, now, wireId, type Client, type Metadata } from "../client";
import { inRange, installedVersion, support, untested, type Bounds, type Support } from "../compatibility";
import { capturedText } from "../content";
import { errorType } from "../manual";
import { currentFrame, noticeOnce } from "../state";
import { ATTEMPTS_NOT_REPORTED, openaiClientEndpoint } from "./providers";

export const FRAMEWORK = "langchain/1";
export const REJECTED = "the framework answered this tool call with an error without running any tool";
/** Runs still open (for example a stream the app stopped reading). Oldest are dropped. */
export const MAX_OPEN_RUNS = 4096;
export const TOOL_CODE_UNAVAILABLE = "the callback carries the tool's name, not its function, and a JavaScript function has no readable source position";
const ERROR_MESSAGE_CHARACTERS = 512;

// LangGraph throws these to pause (interrupt) or to route (a Command to a parent
// graph); they end a run early without failing it.
const CONTROL_FLOW = ["GraphInterrupt", "NodeInterrupt", "ParentCommand", "GraphBubbleUp"];

/**
 * Inclusive lower bound, exclusive upper bound, by release number. `@langchain/core`
 * is required; `@langchain/langgraph` and `langchain` are optional (a plain LangChain
 * app needs neither) and must be in range when installed. Each lower bound is the
 * oldest release the adapter's tests have run against; nothing older was tried.
 */
export const LANGCHAIN_RANGES: Record<string, Bounds> = {
  "@langchain/core": [[1, 1, 49], [1, 6]],
  "@langchain/langgraph": [[1, 2, 9], [1, 8]],
  langchain: [[1, 3, 5], [1, 7]],
};
export const LANGCHAIN_REQUIRED = ["@langchain/core"];
/**
 * Provider packages shape what a model call reports (stop reason, IDs, usage). They
 * are not gated: a field a provider package does not give is recorded as unknown.
 */
export const LANGCHAIN_PROVIDERS = ["@langchain/anthropic", "@langchain/openai"];
/** Combinations the adapter's tests have run against, offline (2026-11-23, Node 22.13.0). */
export const LANGCHAIN_TESTED_COMBINATIONS: Array<Record<string, string>> = [
  { "@langchain/core": "1.1.49", "@langchain/langgraph": "1.2.9", langchain: "1.3.5", "@langchain/anthropic": "1.3.29", "@langchain/openai": "1.2.13" },
  { "@langchain/core": "1.2.20", "@langchain/langgraph": "1.4.21", langchain: "1.4.6", "@langchain/anthropic": "1.4.1", "@langchain/openai": "1.5.13" },
  { "@langchain/core": "1.3.7", "@langchain/langgraph": "1.5.3", langchain: "1.5.20", "@langchain/anthropic": "1.5.13", "@langchain/openai": "1.6.3" },
  { "@langchain/core": "1.4.2", "@langchain/langgraph": "1.6.1", langchain: "1.6.0", "@langchain/anthropic": "1.6.0", "@langchain/openai": "1.7.1" },
  { "@langchain/core": "1.5.0", "@langchain/langgraph": "1.7.5", langchain: "1.6.7", "@langchain/anthropic": "1.6.6", "@langchain/openai": "1.8.5" },
];

export interface LangChainSupport extends Support {
  live_provider_verified: false;
}

/** Whether the installed LangChain packages are inside the tested range. Loads none of them. */
export function langchainSupport(installed?: Record<string, string | null>): LangChainSupport {
  const found: Record<string, string | null> = {};
  for (const name of [...Object.keys(LANGCHAIN_RANGES), ...LANGCHAIN_PROVIDERS]) {
    found[name] = installed ? (installed[name] ?? null) : installedVersion(name);
  }
  const report = support(LANGCHAIN_RANGES, LANGCHAIN_TESTED_COMBINATIONS, found);
  report.installed = found;
  report.supported = Object.entries(LANGCHAIN_RANGES).every(([name, bounds]) =>
    found[name] ? inRange(found[name], bounds) : !LANGCHAIN_REQUIRED.includes(name),
  );
  return { ...report, live_provider_verified: false };
}

/**
 * What the adapter uses of `@langchain/core/context`: pass the module itself
 * (`import * as context from "@langchain/core/context"`).
 */
export interface LangChainContext {
  registerConfigureHook(config: { contextVar?: string; inheritable?: boolean }): void;
  setContextVariable(name: string, value: unknown): void;
  getContextVariable?(name: string): unknown;
}

type Dict = Record<string, unknown>;

interface Run {
  trace: string;
  span: string;
  parent: string;
  root: string;
  start: string;
  data: Dict;
  alias?: boolean;
}

const isObject = (value: unknown): value is Dict => value !== null && typeof value === "object";

/** A JSON value at its top level: nothing with a class of its own. */
function plain(value: unknown): boolean {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return true;
  if (!isObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const positive = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

const ident = (value: unknown, size = 160): string | null => (typeof value === "string" && value ? value.slice(0, size) : null);

/** Whether the error, or a class it extends, is one LangGraph uses to pause or route. */
function isControlFlow(error: unknown): boolean {
  if (!isObject(error)) return false;
  if (typeof error.name === "string" && CONTROL_FLOW.includes(error.name)) return true;
  let proto: unknown = Object.getPrototypeOf(error);
  for (let depth = 0; isObject(proto) && depth < 16; depth++) {
    const name = (proto.constructor as { name?: unknown } | undefined)?.name;
    if (typeof name === "string" && CONTROL_FLOW.includes(name)) return true;
    proto = Object.getPrototypeOf(proto);
  }
  return false;
}

/**
 * LangGraph ends a graph whose `signal` was aborted with a plain `Error("Abort")`
 * (pregel/runner.js); the application's own `invoke` rejects with the AbortError.
 */
function isGraphAbort(error: unknown): boolean {
  return error instanceof Error && error.constructor === Error && error.name === "Error" && error.message === "Abort";
}

/** The HTTP status an error carries (`status` or `statusCode`), if it carries one. */
function statusCode(error: unknown): number | null {
  if (!isObject(error)) return null;
  for (const value of [error.status, error.statusCode]) {
    if (typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599) return value;
  }
  return null;
}

/** A chat message as plain role and content (and tool fields). */
function message(value: unknown): Dict {
  const m = isObject(value) ? value : {};
  const item: Dict = { role: typeof m.type === "string" ? m.type : null, content: plain(m.content) ? m.content : null };
  for (const key of ["tool_calls", "tool_call_id", "name", "status"]) {
    const found = m[key];
    if (found && plain(found) && !(Array.isArray(found) && found.length === 0)) item[key] = found;
  }
  return item;
}

/**
 * Counters the message reports, in canonical names; null when it reports none.
 *
 * `@langchain/anthropic` writes `cache_read: 0` when the provider's usage has no
 * cache counter at all, so a zero in the details is kept only when the provider's own
 * usage (`response_metadata.usage`) carries that counter; a count above zero always is.
 */
function usage(reply: unknown): Dict | null {
  const reported = isObject(reply) ? reply.usage_metadata : null;
  if (!isObject(reported)) return null;
  const meta = isObject(reply) && isObject(reply.response_metadata) ? reply.response_metadata : {};
  const raw = isObject(meta.usage) ? meta.usage : {};
  const said = (...paths: string[][]): boolean =>
    paths.some((path) => {
      let at: unknown = raw;
      for (const key of path) at = isObject(at) ? at[key] : undefined;
      return typeof at === "number";
    });
  const counts: Dict = {};
  for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
    const n = count(reported[key]);
    if (n !== null) counts[key] = n;
  }
  const cached = count(isObject(reported.input_token_details) ? reported.input_token_details.cache_read : null);
  if (cached !== null && (cached > 0 || said(["cache_read_input_tokens"], ["prompt_tokens_details", "cached_tokens"], ["input_tokens_details", "cached_tokens"]))) {
    counts.input_tokens_details = { cached_tokens: cached };
  }
  const reasoning = count(isObject(reported.output_token_details) ? reported.output_token_details.reasoning : null);
  if (reasoning !== null && (reasoning > 0 || said(["completion_tokens_details", "reasoning_tokens"], ["output_tokens_details", "reasoning_tokens"]))) {
    counts.output_tokens_details = { reasoning_tokens: reasoning };
  }
  return Object.keys(counts).length ? counts : null;
}

/** Characters per content field so it fits the client's per-field budget. */
function textLimit(client: Client): number {
  const budget = Math.max(256, Math.floor(client.maxEventBytes / 2) - 512);
  return Math.max(64, Math.min(4096, Math.floor(budget / 8)) - 400);
}

/**
 * Prompts, replies, arguments and results: dev profile only, bounded and redacted
 * like manual observations, keeping start and end.
 */
function content(client: Client, data: Dict, key: string, value: unknown): void {
  if (client.captureContent && value !== null && value !== undefined) data[key] = capturedText(value, textLimit(client));
}

/**
 * Records LangChain runs for one nomi client. Use `instrument` to attach it; the
 * returned object can also be passed in a run's `callbacks`.
 */
export class NomiCallbackHandler {
  /** The name LangChain uses to tell handlers apart: one per process, never added twice. */
  readonly name = "nomi_langchain";
  /** Called in the run's own asynchronous context, in order: needed to find the nomi scope around a run. */
  readonly awaitHandlers = true;
  readonly raiseError = false;
  enabled = true;

  readonly #client: WeakRef<Client>;
  readonly #runs = new Map<string, Run>();
  // Tool-call IDs a tool ran with (insertion-ordered, bounded).
  readonly #ran = new Set<string>();

  constructor(client: Client) {
    this.#client = new WeakRef(client);
  }

  /** LangChain copies a manager's handlers when it makes a child manager; this one is shared. */
  copy(): this {
    return this;
  }

  /** @internal The client, while it is open. */
  _live(): Client | null {
    const client = this.#client.deref();
    if (!this.enabled || client === undefined) return null;
    return client.diagnostics().closed === true ? null : client;
  }

  #guard(work: (client: Client) => void): void {
    let client: Client | null = null;
    try {
      client = this._live();
      if (client === null) return;
      work(client);
    } catch {
      try {
        client?.count("callback_errors");
      } catch {
        // nothing to do
      }
    }
  }

  // -- run bookkeeping ---------------------------------------------------------

  #begin(client: Client, runId: unknown, parentRunId: unknown, data: Dict, metadata: unknown): Run {
    const key = String(runId);
    const parentKey = parentRunId ? String(parentRunId) : null;
    const parent = parentKey ? this.#runs.get(parentKey) : undefined;
    const root = parent ? parent.root : key;
    let trace: string;
    let parentSpan: string;
    if (parent) {
      trace = parent.trace;
      parentSpan = parent.span;
    } else {
      const frame = currentFrame();
      if (frame && frame.client === client) {
        trace = frame.trace;
        parentSpan = frame.span;
      } else {
        trace = wireId(key, 16);
        parentSpan = "";
      }
    }
    const meta = isObject(metadata) ? metadata : {};
    const step = meta.langgraph_node;
    if (typeof step === "string" && step === data.name) {
      data.step = step.slice(0, 64);
      const graphStep = positive(meta.langgraph_step);
      if (graphStep !== null) data.graph_step = graphStep;
      const task = ident(meta.langgraph_checkpoint_ns, 256);
      if (task) data.graph_task = task;
    }
    data.provider_trace_id = root;
    data.provider_span_id = key;
    data.provider_parent_id = parentKey;
    const run: Run = { trace, span: wireId(key, 8), parent: parentSpan, root, start: now(), data };
    this.#runs.set(key, run);
    if (this.#runs.size > MAX_OPEN_RUNS) {
      const oldest = this.#runs.keys().next().value;
      if (oldest !== undefined) this.#runs.delete(oldest);
      client.count("dropped");
    }
    client.lifecycle("start", trace, run.span, parentSpan, client.metadata(data as Metadata, FRAMEWORK), run.start);
    return run;
  }

  /**
   * An event's metadata, with what failed. The error's type and HTTP status are
   * recorded under either profile (they are not content); its message only with
   * content capture, where `client.metadata` has already bounded and masked it.
   */
  #metadata(client: Client, data: Dict, failure: Dict | null): Metadata {
    const meta = client.metadata(data as Metadata, FRAMEWORK);
    if (failure !== null && !client.captureContent) {
      meta.source_data = { error: { ...failure, message: { state: "omitted", reason: "inspector_policy" } } };
    }
    return meta;
  }

  /**
   * Tool calls the framework answered with an error without running a tool.
   *
   * LangGraph's ToolNode answers a call naming no tool it has with an error
   * ToolMessage and runs nothing, so no tool callback fires; the message is in the
   * node's output. Each such message whose tool-call ID no tool ran with is a failed
   * tool step under the node. Nothing else is inferred.
   */
  #rejectedToolCalls(client: Client, run: Run, outputs: unknown): void {
    const messages = isObject(outputs) && !Array.isArray(outputs) ? outputs.messages : outputs;
    if (!Array.isArray(messages)) return;
    for (const m of messages) {
      if (!isObject(m) || m.type !== "tool" || m.status !== "error") continue;
      const callId = ident(m.tool_call_id, 128);
      // Enclosing graphs pass the same message on in their outputs: once only.
      if (callId === null || this.#ran.has(callId)) continue;
      this.#remember(callId);
      const data: Dict = {
        type: "function", name: String(ident(m.name) ?? "unknown tool").slice(0, 128), run_type: "tool",
        tool_call_id: callId, tool_call_id_basis: "callback", rejected_by_framework: REJECTED, code_location_unavailable: REJECTED,
      };
      const failure: Dict = { type: "tool_call_rejected" };
      if (client.captureContent) {
        if (typeof m.content === "string" && m.content) failure.message = capturedText(m.content, Math.min(ERROR_MESSAGE_CHARACTERS, textLimit(client)));
        data.error = failure;
      }
      const at = now();
      const span = wireId(callId + ":rejected", 8);
      const meta = this.#metadata(client, data, failure);
      client.lifecycle("start", run.trace, span, run.span, meta, at);
      client.completed(run.trace, span, run.span, at, at, meta, { error: true });
    }
  }

  #remember(callId: string): void {
    this.#ran.add(callId);
    if (this.#ran.size > MAX_OPEN_RUNS) {
      const oldest = this.#ran.values().next().value;
      if (oldest !== undefined) this.#ran.delete(oldest);
    }
  }

  #end(client: Client, runId: unknown, options: { error?: unknown; raised?: boolean; failed?: boolean; update?: Dict; failure?: Dict } = {}): void {
    const key = String(runId);
    const run = this.#runs.get(key);
    if (run === undefined) return;
    this.#runs.delete(key);
    const data = run.data;
    Object.assign(data, options.update ?? {});
    let failed = options.failed === true;
    let failure: Dict | null = options.failure ?? null;
    let cancelled = false;
    let ended = true; // false when the run stopped without finishing: paused or cancelled
    if (options.raised) {
      const error = options.error;
      if (isControlFlow(error)) {
        data.deferred = { type: errorType(error) };
        ended = false;
      } else if (isCancellation(error) || isGraphAbort(error)) {
        cancelled = true;
        ended = false;
      } else {
        failed = true;
        failure = { type: errorType(error) };
        const status = statusCode(error);
        if (status !== null) failure.status_code = status;
        if (client.captureContent) {
          let text: string | null = null;
          try {
            text = error instanceof Error ? error.message : String(error);
          } catch {
            text = null;
          }
          if (text) failure.message = capturedText(text, Math.min(ERROR_MESSAGE_CHARACTERS, textLimit(client)));
        }
      }
    }
    if (failure !== null && client.captureContent) data.error = failure;
    const meta = this.#metadata(client, data, failure);
    if (cancelled) client.lifecycle("cancelled", run.trace, run.span, run.parent, meta);
    client.completed(run.trace, run.span, run.parent, run.start, now(), meta, { error: failed, success: !failed && ended });
  }

  // -- chains and graph nodes ----------------------------------------------------

  handleChainStart(chain: unknown, _inputs: unknown, runId: unknown, parentRunId?: unknown, tags?: unknown, metadata?: unknown, _runType?: unknown, runName?: unknown): void {
    this.#guard((client) => {
      if (Array.isArray(tags) && tags.includes("langsmith:hidden")) {
        // Internal plumbing: its children report to its parent.
        const parent = parentRunId ? this.#runs.get(String(parentRunId)) : undefined;
        if (parent) this.#runs.set(String(runId), { ...parent, alias: true });
        return;
      }
      const serialized = isObject(chain) ? chain : {};
      const id = Array.isArray(serialized.id) ? serialized.id : [];
      const name = ident(runName) ?? ident(serialized.name) ?? ident(id[id.length - 1]) ?? "chain";
      this.#begin(client, runId, parentRunId, { type: "chain", name: name.slice(0, 128), run_type: "chain" }, metadata);
    });
  }

  handleChainEnd(outputs: unknown, runId: unknown): void {
    this.#guard((client) => {
      const run = this.#runs.get(String(runId));
      if (run?.alias) {
        this.#runs.delete(String(runId));
        return;
      }
      if (run) this.#rejectedToolCalls(client, run, outputs);
      this.#end(client, runId);
    });
  }

  handleChainError(error: unknown, runId: unknown): void {
    this.#guard((client) => {
      const run = this.#runs.get(String(runId));
      if (run?.alias) {
        this.#runs.delete(String(runId));
        return;
      }
      this.#end(client, runId, { error, raised: true });
    });
  }

  // -- model calls -----------------------------------------------------------------

  #modelStart(client: Client, llm: unknown, input: unknown, runId: unknown, parentRunId: unknown, extraParams: unknown, metadata: unknown, runName: unknown, spanType: string): void {
    const meta = isObject(metadata) ? metadata : {};
    const serialized = isObject(llm) ? llm : {};
    const params = isObject(extraParams) && isObject(extraParams.invocation_params) ? extraParams.invocation_params : {};
    const id = Array.isArray(serialized.id) ? serialized.id : [];
    const name = ident(runName) ?? ident(id[id.length - 1]) ?? "model";
    const data: Dict = { type: "response", name: name.slice(0, 128), run_type: "llm", provider_span_type: spanType };
    const provider = ident(meta.ls_provider) ?? (id.length > 2 ? ident(id[2]) : null);
    if (provider) data.provider = provider;
    // ChatOpenAI pointed at another server (Ollama, vLLM, ...) still says "openai";
    // its serialized base URL says where the request went.
    const kwargs = isObject(serialized.kwargs) ? serialized.kwargs : {};
    const configuration = isObject(kwargs.configuration) ? kwargs.configuration : {};
    const base = ident(configuration.baseURL, 2048) ?? ident(configuration.base_url, 2048) ?? ident(kwargs.openai_api_base, 2048);
    if (provider === "openai" && base) {
      delete data.provider;
      Object.assign(data, openaiClientEndpoint(base));
    }
    const model = ident(params.model) ?? ident(params.model_name) ?? ident(meta.ls_model_name);
    if (model) data.requested_model = model;
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      const cap = positive(params[key]);
      if (cap !== null) {
        data.requested_max_output_tokens = cap;
        data.requested_max_output_tokens_source = "request";
        break;
      }
    }
    content(client, data, "input", input);
    this.#begin(client, runId, parentRunId, data, metadata);
  }

  handleChatModelStart(llm: unknown, messages: unknown, runId: unknown, parentRunId?: unknown, extraParams?: unknown, _tags?: unknown, metadata?: unknown, runName?: unknown): void {
    this.#guard((client) => {
      const groups = Array.isArray(messages) ? messages : [];
      const batch = groups.map((group) => (Array.isArray(group) ? group.map(message) : []));
      this.#modelStart(client, llm, batch.length === 1 ? batch[0] : batch, runId, parentRunId, extraParams, metadata, runName, "chat_model");
    });
  }

  handleLLMStart(llm: unknown, prompts: unknown, runId: unknown, parentRunId?: unknown, extraParams?: unknown, _tags?: unknown, metadata?: unknown, runName?: unknown): void {
    this.#guard((client) => {
      const texts = (Array.isArray(prompts) ? prompts : []).filter((p) => typeof p === "string");
      this.#modelStart(client, llm, texts, runId, parentRunId, extraParams, metadata, runName, "llm");
    });
  }

  handleLLMEnd(output: unknown, runId: unknown): void {
    this.#guard((client) => {
      const update: Dict = {};
      const generations = isObject(output) && Array.isArray(output.generations) ? output.generations : [];
      const first = Array.isArray(generations[0]) ? generations[0][0] : null;
      const generation = isObject(first) ? first : {};
      const reply = isObject(generation.message) ? generation.message : null;
      const meta = reply && isObject(reply.response_metadata) ? reply.response_metadata : {};
      const info = isObject(generation.generationInfo) ? generation.generationInfo : {};
      // The provider's own reply fields, which @langchain/anthropic also keeps on the
      // message (the only place a streamed reply has them in its older releases).
      const raw = reply && isObject(reply.additional_kwargs) ? reply.additional_kwargs : {};
      const model = ident(meta.model_name) ?? ident(meta.model) ?? ident(raw.model);
      if (model) update.model = model;
      // A streamed reply's metadata has no ID; the message carries the provider's
      // (LangChain's own placeholder, "run-<run id>", is not one).
      const messageId = reply ? ident(reply.id) : null;
      const responseId = ident(meta.id) ?? (messageId && !/^(lc_)?run-/.test(messageId) ? messageId : null);
      if (responseId) update.response_id = responseId;
      const stop =
        ident(meta.stop_reason, 64) ?? ident(meta.finish_reason, 64) ?? ident(meta.done_reason, 64) /* ChatOllama */ ?? ident(info.finish_reason, 64) ?? ident(raw.stop_reason, 64);
      if (stop) update.status = stop;
      const counts = usage(reply);
      if (counts) update.usage = counts;
      update.usage_state = counts ? "reported" : "missing";
      // A reply that reports no finish reason and carries no content and no tool
      // call: recorded as what it lacks (a stream that ended early looks like this).
      const text = reply ? reply.content : generation.text;
      const empty = !text || (Array.isArray(text) && text.length === 0);
      const calls = reply && Array.isArray(reply.tool_calls) ? reply.tool_calls.length : 0;
      if (!stop && empty && !calls) update.reply_ended_without = ["finish_reason", "content", "tool_calls", ...(counts ? [] : ["usage"])];
      if (reply) {
        content(client, update, "output", message(reply));
        // Reasoning text where the chat model passes it on; kept apart from the
        // reply, under the same rules.
        const reasoning = raw.reasoning_content;
        if (typeof reasoning === "string" && reasoning) content(client, update, "reasoning", reasoning);
      } else if (typeof generation.text === "string") {
        content(client, update, "output", generation.text);
      }
      // Neither LangChain's retry loop nor the provider client reports its attempts
      // to a callback, so how many requests this call made is unknown.
      update.provider_attempts_unavailable = ATTEMPTS_NOT_REPORTED;
      this.#end(client, runId, { update });
    });
  }

  handleLLMError(error: unknown, runId: unknown): void {
    this.#guard((client) => {
      this.#end(client, runId, { error, raised: true, update: { provider_attempts_unavailable: ATTEMPTS_NOT_REPORTED } });
    });
  }

  // -- tool calls ------------------------------------------------------------------

  handleToolStart(tool: unknown, input: unknown, runId: unknown, parentRunId?: unknown, _tags?: unknown, metadata?: unknown, runName?: unknown, toolCallId?: unknown): void {
    this.#guard((client) => {
      const serialized = isObject(tool) ? tool : {};
      const id = Array.isArray(serialized.id) ? serialized.id : [];
      const name = (ident(runName) ?? ident(serialized.name) ?? ident(id[id.length - 1]) ?? "tool").slice(0, 128);
      const data: Dict = { type: "function", name, run_type: "tool" };
      const callId = ident(toolCallId, 128);
      if (callId) {
        this.#remember(callId);
        data.tool_call_id = callId;
        data.tool_call_id_basis = "callback";
      } else {
        data.tool_call_id_basis = "unknown";
      }
      data.code_location_unavailable = TOOL_CODE_UNAVAILABLE;
      content(client, data, "input", typeof input === "string" ? input : null);
      this.#begin(client, runId, parentRunId, data, metadata);
    });
  }

  handleToolEnd(output: unknown, runId: unknown): void {
    this.#guard((client) => {
      const update: Dict = {};
      let failed = false;
      let failure: Dict | undefined;
      const isMessage = isObject(output) && "content" in output;
      const result = isMessage ? (output as Dict).content : output;
      const callId = isObject(output) ? ident(output.tool_call_id, 128) : null;
      if (callId) {
        update.tool_call_id = callId;
        update.tool_call_id_basis = "callback";
      }
      // A tool error the tool (or a wrapper around it) handled comes back as an error
      // message: its text is the error; the framework passes no error type.
      if (isObject(output) && output.status === "error") {
        failed = true;
        if (client.captureContent && typeof result === "string" && result) {
          failure = { message: capturedText(result, Math.min(ERROR_MESSAGE_CHARACTERS, textLimit(client))) };
        }
      }
      if (plain(result)) content(client, update, "output", result);
      else if (client.captureContent) update.output_omitted = "unsupported_object_no_stringification";
      this.#end(client, runId, { failed, failure, update });
    });
  }

  handleToolError(error: unknown, runId: unknown): void {
    this.#guard((client) => {
      this.#end(client, runId, { error, raised: true });
    });
  }
}

const METHODS = [
  "handleChainStart", "handleChainEnd", "handleChainError", "handleChatModelStart", "handleLLMStart", "handleLLMEnd", "handleLLMError",
  "handleToolStart", "handleToolEnd", "handleToolError",
] as const;
type Method = (typeof METHODS)[number];

/** The name of the context variable the configure hook reads. */
export const CONTEXT_VARIABLE = "nomi_langchain";

/** The one handler LangChain sees; forwards to each instrumented client's handler. */
class Dispatcher {
  readonly name = "nomi_langchain";
  readonly awaitHandlers = true;
  readonly raiseError = false;
  handlers: NomiCallbackHandler[] = [];

  copy(): this {
    return this;
  }

  /** @internal Nothing thrown here may reach LangChain: it would print "Error in handler" for every call. */
  _forward(method: Method, args: unknown[]): void {
    for (const handler of [...this.handlers]) {
      try {
        (handler[method] as (...a: unknown[]) => void)(...args);
      } catch {
        try {
          handler._live()?.count("callback_errors");
        } catch {
          // nothing to do
        }
      }
    }
  }
}
interface Dispatcher extends Record<Method, (...args: unknown[]) => void> {}
for (const method of METHODS) {
  (Dispatcher.prototype as unknown as Dict)[method] = function (this: Dispatcher, ...args: unknown[]) {
    this._forward(method, args);
  };
}

let dispatcher: Dispatcher | null = null;
const handlers = new WeakMap<Client, NomiCallbackHandler>();

/** An Observer gives its client; a nomi client gives itself. */
function clientOf(target: unknown): Client | null {
  if (!isObject(target)) return null;
  if ("client" in target && "notes" in target) return (target.client as Client | null) ?? null;
  return target as unknown as Client;
}

/**
 * Attach the handler for an Observer (or nomi client), once; calling it again is
 * harmless, and calling it again from another asynchronous context registers the
 * hook there too.
 *
 * `context` is the application's `@langchain/core/context` module. Returns the
 * handler, or null for a disabled Observer. When the installed LangChain packages
 * are outside the tested range it attaches nothing, returns null and says so once
 * (the agent runs unchanged); `strict: true` throws instead.
 */
export function instrument(target: unknown, context: LangChainContext, options: { strict?: boolean } = {}): NomiCallbackHandler | null {
  const client = clientOf(target);
  if (client === null) return null;
  const found = langchainSupport();
  if (!found.supported) {
    // The line names the gated packages; provider packages are not why it is off.
    const gated = Object.fromEntries(Object.keys(LANGCHAIN_RANGES).map((name) => [name, found.installed[name] ?? null]));
    untested("LangChain", { ...found, installed: gated }, target as { notes?: unknown }, { strict: options.strict, check: "langchainSupport() in runnomi-sdk/integrations/langchain" });
    return null;
  }
  const off = (why: string): null => {
    if (options.strict) throw new Error(`nomi LangChain adapter: ${why}`);
    const note = `LangChain adapter off: ${why}; it records nothing, the app's own scopes and declarations still are`;
    const notes = (target as { notes?: unknown }).notes;
    if (Array.isArray(notes) && !notes.includes(note)) notes.push(note);
    noticeOnce("adapter-off:LangChain", "nomi: " + note);
    return null;
  };
  if (!isObject(context) || typeof context.registerConfigureHook !== "function" || typeof context.setContextVariable !== "function") {
    return off('instrument(observer, context) needs the application\'s "@langchain/core/context" module as its second argument');
  }
  let handler = handlers.get(client);
  if (handler === undefined) {
    handler = new NomiCallbackHandler(client);
    handlers.set(client, handler);
  }
  dispatcher ??= new Dispatcher();
  dispatcher.handlers = [...dispatcher.handlers.filter((h) => h !== handler && h._live() !== null), handler];
  try {
    const registered = typeof context.getContextVariable === "function" ? context.getContextVariable(CONTEXT_VARIABLE) : undefined;
    if (registered !== dispatcher) {
      context.registerConfigureHook({ contextVar: CONTEXT_VARIABLE, inheritable: true });
      context.setContextVariable(CONTEXT_VARIABLE, dispatcher);
    }
  } catch (error) {
    return off(`@langchain/core's configure hook could not be registered (${errorType(error)})`);
  }
  return handler;
}
