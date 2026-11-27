/**
 * Explicitly owned, fail-open observations; the port of the Python SDK's
 * `observer.py`. No default client and no execution loop.
 *
 * Python's context managers are callback-taking functions here: each scope method
 * takes the body as its last argument, runs it exactly once, and returns what it
 * returns (a promise when the body is async, in which case the scope ends when the
 * promise settles). Only telemetry callbacks are guarded: the application's body is
 * never caught and rerun, and its errors pass through unchanged.
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { Client, hexId, settle, type ClientOptions, type ExplainOptions, type Metadata } from "./client";
import { detect, location, repository, type CodeVersion } from "./code";
import { deliveryKind } from "./endpoint";
import { pySlice, redact } from "./content";
import { SpoolRefused } from "./journal";
import {
  anthropicResult,
  chatCompletionResult,
  identifier,
  openaiClientEndpoint,
  recordAttempts,
  resultKind,
  usageCounts,
  usageKeysNotRead,
  type FinishFacts,
} from "./integrations/providers";
import { responseMetadata, responseText } from "./integrations/responses";
import { errorType, observation, SOURCE_KEY } from "./manual";
import { declaredSession } from "./profile";
import { currentFrame, notice, noticeOnce, type Frame } from "./state";

export const DECISION_KINDS = ["result", "issue"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export type Profile = "dev" | "metadata";

// Client settings per profile; fromEnv applies these, explicit options override.
// Queues hold a burst while one request is in flight; requests carry up to ~1 MB.
export const PROFILES: Record<Profile, Required<Pick<ClientOptions, "captureContent" | "maxEventBytes" | "maxQueueBytes" | "queueSize" | "batchSize" | "retries" | "requestTimeout">>> = {
  dev: {
    captureContent: true,
    maxEventBytes: 32768,
    maxQueueBytes: 16 * 1024 * 1024,
    queueSize: 4096,
    batchSize: 256,
    retries: 1,
    requestTimeout: 1.0,
  },
  metadata: {
    captureContent: false,
    maxEventBytes: 8192,
    maxQueueBytes: 4 * 1024 * 1024,
    queueSize: 4096,
    batchSize: 256,
    retries: 1,
    requestTimeout: 1.0,
  },
};

/** The delivery settings an agent's environment names, read as `Observer.fromEnv`
 * reads them (the connection check, nomi-check, reports on the same values).
 * Nothing is opened: `tokenFile` is the path from {prefix}_TOKEN_FILE, else
 * $CREDENTIALS_DIRECTORY/<credential>. */
export interface Environment {
  endpoint: string | undefined;
  tokenFile: string | null;
  spoolDir: string | undefined;
  source: string | undefined;
  allowInsecureHttp: boolean;
  /** {prefix}_REMOTE=1: nomi on another machine behind a loopback endpoint (an SSH tunnel). */
  remote: boolean;
  profile: string | undefined;
}

export function environment(prefix = "NOMI", credential = "nomi-write-token", env: NodeJS.ProcessEnv = process.env): Environment {
  return {
    endpoint: env[prefix + "_ENDPOINT"],
    tokenFile: env[prefix + "_TOKEN_FILE"] || (env.CREDENTIALS_DIRECTORY ? path.join(env.CREDENTIALS_DIRECTORY, credential) : null),
    spoolDir: env[prefix + "_SPOOL_DIR"],
    source: env[prefix + "_SOURCE"],
    allowInsecureHttp: env[prefix + "_ALLOW_INSECURE_HTTP"] === "1",
    remote: env[prefix + "_REMOTE"] === "1",
    profile: env[prefix + "_PROFILE"],
  };
}

/**
 * fromEnv's client settings: [endpoint, token, settings], or null after adding the
 * note that says why. Throws what reading the token file throws.
 */
export function deliverySettings(
  prefix: string,
  profile: string,
  credential: string,
  clientOptions: Partial<ClientOptions>,
  notes: string[],
  env: NodeJS.ProcessEnv = process.env,
): [string, string, ClientOptions] | null {
  const names = environment(prefix, credential, env);
  let chosen = names.profile || profile;
  if (!Object.prototype.hasOwnProperty.call(PROFILES, chosen)) {
    notes.push(`unknown profile '${String(chosen).slice(0, 32)}'; used 'metadata'`);
    chosen = "metadata";
  }
  const settings: ClientOptions = { ...PROFILES[chosen as Profile] };
  for (const [key, value] of Object.entries(clientOptions)) {
    if (value !== undefined) (settings as Metadata)[key] = value;
  }
  const size = settings.maxEventBytes as number;
  const bounded = Math.min(32768, Math.max(1024, Math.trunc(Number(size))));
  if (bounded !== size) notes.push(`max_event_bytes ${size} clamped to ${bounded}`);
  settings.maxEventBytes = bounded;
  settings.maxQueueBytes = Math.max(bounded, Math.trunc(Number(settings.maxQueueBytes || bounded)));
  const endpoint = names.endpoint;
  if (!endpoint) {
    notes.push(prefix + "_ENDPOINT is not set");
    return null;
  }
  const tokenFile = names.tokenFile;
  if (!tokenFile) {
    notes.push(`no token: set ${prefix}_TOKEN_FILE or load credential '${credential}'`);
    return null;
  }
  const token = fs.readFileSync(tokenFile, "utf8").trim();
  if (names.spoolDir) {
    // Durable: events are written to a private local spool before sending, so a nomi
    // outage delays them instead of losing them.
    if (!names.source) {
      notes.push(prefix + "_SPOOL_DIR needs " + prefix + "_SOURCE (the receiver's source name)");
      return null;
    }
    Object.assign(settings, { delivery: "durable", spoolDirectory: names.spoolDir, source: names.source });
    delete settings.queueSize;
    delete settings.maxQueueBytes;
  }
  // Plain http to a host that is not this machine, named by the person.
  if (names.allowInsecureHttp) settings.allowInsecureHttp = true;
  // nomi on another machine behind a loopback address (an SSH tunnel), named by the
  // person: the remote timing; nothing is printed.
  if (names.remote) settings.remote = true;
  if (clientOptions.requestTimeout === undefined) {
    // A profile's request timeout is the loopback one; a remote endpoint gets the
    // client's remote default.
    if (deliveryKind(endpoint, settings) === "remote") delete settings.requestTimeout;
  }
  return [endpoint, token, settings];
}

export const STREAM_NOT_OBSERVED =
  "streamed: the reply was read after this step ended, so its text, tokens, stop reason " +
  "and end were not observed; this step's time covers only opening the stream";
export const RAW_RESPONSE_NOT_OBSERVED =
  "raw response: the reply's body was left for the application to read, so its text, tokens " +
  "and stop reason were not observed";

type Scope = Metadata;
type MetadataInput = Metadata | (() => Metadata) | null | undefined;
type ErrorClass = abstract new (...args: never[]) => unknown;

/** Update a scope; filtered-key notes accumulate instead of replacing. */
function merge(target: Scope, values: Metadata): void {
  const { filtered_metadata_keys: dropped, ...rest } = values;
  Object.assign(target, rest);
  if (Array.isArray(dropped) && dropped.length) {
    const before = Array.isArray(target.filtered_metadata_keys) ? (target.filtered_metadata_keys as string[]) : [];
    target.filtered_metadata_keys = [...new Set([...before, ...(dropped as string[])])].sort().slice(0, 16);
  }
}

/** Evaluate telemetry-only work, never an application/provider/tool call. */
export function guarded<T>(callback: () => T): T | undefined;
export function guarded<T>(callback: () => T, fallback: T): T;
export function guarded<T>(callback: () => T, fallback?: T): T | undefined {
  try {
    return callback();
  } catch {
    return fallback;
  }
}

const words = (value: unknown): string => String(value).split(/\s+/).filter(Boolean).join(" ");

export interface ObserverOptions {
  /** How it was set up: "enabled", "disabled" or "setup_failed". */
  setup?: string;
  /** Application policy for scope metadata: returns the keys and values to keep. */
  metadataFilter?: ((data: Metadata) => Metadata) | null;
  /** Error classes that mean "not now" (a pause, a budget wait), not failure. */
  expected?: ErrorClass[];
  notes?: string[];
  /** The code version and root, when already detected. */
  code?: [CodeVersion | null, string | null] | null;
}

export interface ObserveOptions {
  /** The scope's metadata (passed through the metadata filter), or a function returning it. */
  metadata?: MetadataInput;
  /** The kind of work ("support-triage", "code-review"). */
  workflow?: unknown;
  /** Joins scopes from separate runs of one piece of work (a ticket, a pull request) into a session. */
  group?: unknown;
  /** Which stage this scope is ("classify", "draft_reply"); titles the run. */
  step?: unknown;
  /** The name `find()` looks this scope up by; the scope's name by default. */
  scopeKey?: string;
  /** Adds approved declarations after the metadata filter. */
  declarations?: ((initial: Metadata) => Metadata) | null;
  /** May record facts about an error the body threw; must not run application work. */
  onError?: ((scope: Scope, error: unknown) => void) | null;
  /** May record facts when the body is over; must not run application work. */
  onFinish?: ((scope: Scope) => void) | null;
  /** The body's abort signal: an error thrown after it aborted ends the scope as cancelled. */
  signal?: AbortSignal | null;
}

export interface ModelCallOptions {
  provider?: string | null;
  input?: unknown;
  instructions?: unknown;
  metadata?: MetadataInput;
  /** The scope's name. Default "model_call". */
  name?: string;
  /** The output-token cap the application requested, if any. */
  maxOutputTokens?: number | null;
  signal?: AbortSignal | null;
}

export interface ToolOptions {
  /** The tool's arguments, recorded with content capture on. */
  arguments?: unknown;
  /** The logical action ("refund:order-81"). */
  actionId?: string | null;
  /** This try of the action; a new ID each call by default. */
  attempt?: string | null;
  metadata?: MetadataInput;
  signal?: AbortSignal | null;
}

export interface ProviderOptions {
  metadata?: MetadataInput;
  /**
   * The provider client, read only for its `baseURL`: `chatCompletions` and
   * `responses` record the provider as "openai" when it is api.openai.com and the
   * endpoint (host:port) otherwise. Without it, neither is recorded.
   */
  client?: { baseURL?: unknown } | null;
  signal?: AbortSignal | null;
}

export interface FromEnvOptions extends ClientOptions {
  /** The environment variable prefix. Default "NOMI". */
  prefix?: string;
  /** "dev" records prompts and replies; "metadata" records no content. Default "dev". */
  profile?: Profile | string;
  /** The systemd credential name looked up in $CREDENTIALS_DIRECTORY. */
  credential?: string;
  metadataFilter?: ((data: Metadata) => Metadata) | null;
  expected?: ErrorClass[];
}

// Observers set up by fromEnv, closed once when the event loop empties.
const atExit = new Set<Observer>();
let exitHooked = false;

function closeAtExit(observer: Observer): void {
  atExit.add(observer);
  if (exitHooked) return;
  exitHooked = true;
  process.on("beforeExit", () => {
    for (const each of [...atExit]) {
      atExit.delete(each);
      void each.close(1);
    }
  });
}

/**
 * One owner per process; nested scopes are local to this instance and to the
 * asynchronous context they were opened in (`AsyncLocalStorage`).
 *
 * Callbacks (metadata, update, onError, onFinish) must only declare facts. They may
 * fail without affecting the body. `close` is explicitly bounded.
 */
export class Observer {
  readonly client: Client | null;
  readonly setup: string;
  readonly notes: string[];
  readonly metadataFilter: ((data: Metadata) => Metadata) | null;
  readonly expected: ErrorClass[];
  readonly #filtered: Record<string, number> = {};
  readonly #codeVersion: CodeVersion | null;
  readonly #codeRoot: string | null;

  constructor(client: Client | null = null, options: ObserverOptions = {}) {
    this.client = client ?? null;
    this.metadataFilter = options.metadataFilter ?? null;
    this.setup = options.setup ?? (this.client !== null ? "enabled" : "disabled");
    this.expected = [...(options.expected ?? [])];
    this.notes = [...(options.notes ?? [])].slice(0, 16);
    // Which code ran: [version, root]. Detected once; never per scope.
    let code = options.code ?? null;
    if (code === null && this.client !== null) code = detect("NOMI");
    this.#codeVersion = code ? code[0] : null;
    this.#codeRoot = code ? code[1] : null;
  }

  /**
   * An observer from a factory that may fail, or a disabled one. Never throws:
   * when the factory throws, `setup` is "setup_failed" and every call is a no-op.
   */
  static optional(factory?: (() => Client) | null, options: ObserverOptions & { enabled?: boolean } = {}): Observer {
    const { enabled = true, ...rest } = options;
    if (!enabled || !factory) return new Observer(null, rest);
    try {
      return new Observer(factory(), rest);
    } catch {
      return new Observer(null, { ...rest, setup: "setup_failed" });
    }
  }

  /**
   * One-call setup from the environment; always returns a usable observer.
   *
   * {prefix}_ENABLED=1 turns it on; {prefix}_ENDPOINT is the receiver URL; the write
   * token comes from {prefix}_TOKEN_FILE, else $CREDENTIALS_DIRECTORY/<credential>
   * (systemd LoadCredential). {prefix}_ALLOW_INSECURE_HTTP=1 allows a plain http
   * endpoint on another host (the token then crosses the network unencrypted; https
   * needs no setting). {prefix}_REMOTE=1 says nomi is on another machine behind a
   * loopback endpoint (an SSH tunnel): the remote delivery timing, nothing else changes. {prefix}_PROFILE overrides `profile`: "dev" records
   * prompts and replies, "metadata" records no content. When disabled or
   * misconfigured the observer does nothing; `setup` and `notes` say why.
   *
   * `project` names the codebase and `agent` the agent in it; every run carries
   * both, with the repository's root commit, so one home can hold many agents.
   * {prefix}_PROJECT and {prefix}_AGENT override them. Without a project the runs'
   * project is unknown; without an agent the producer name is used.
   *
   * What is still queued when the event loop empties is delivered then, within one
   * second (`close(1)`); call `await observer.close()` yourself before
   * `process.exit()`, which skips that.
   */
  static fromEnv(producer: string, options: FromEnvOptions = {}): Observer {
    const { prefix = "NOMI", profile = "dev", credential = "nomi-write-token", metadataFilter = null, expected = [], project: declaredProject, agent: declaredAgent, ...clientOptions } = options;
    const base: ObserverOptions = { metadataFilter, expected };
    const env = process.env;
    try {
      if (env[prefix + "_ENABLED"] !== "1") return new Observer(null, base);
    } catch {
      return new Observer(null, base);
    }
    const notes: string[] = [];
    const failed = (): Observer => {
      // Said once, so a misconfigured setup is never silent.
      notice(`nomi: not recording (${notes.join("; ")})`);
      return new Observer(null, { ...base, setup: "setup_failed", notes });
    };
    let client: Client;
    let captures = false;
    try {
      base.code = detect(prefix);
      const project = env[prefix + "_PROJECT"] || declaredProject;
      const agent = env[prefix + "_AGENT"] || declaredAgent;
      for (const [label, value] of [["project", project], ["agent", agent]] as const) {
        if (value !== null && value !== undefined && (!/^[A-Za-z0-9_.:-]{1,128}$/.test(String(value)) || ["unknown", "conflicting"].includes(String(value)))) {
          notes.push(`invalid ${label} name '${String(value).slice(0, 32)}': recorded as unknown`);
        }
      }
      const identity = { project, agent, repository: repository(prefix, base.code ? base.code[1] : null) };
      const found = deliverySettings(prefix, profile, credential, clientOptions, notes, env);
      if (!found) return failed();
      const [endpoint, token, settings] = found;
      client = new Client(endpoint, token, producer, { ...settings, ...identity });
      captures = settings.captureContent === true;
    } catch (error) {
      // A refused spool says why (its messages name no path or content).
      notes.push("setup failed: " + (error instanceof SpoolRefused ? "durable spool: " + error.message : errorType(error)));
      return failed();
    }
    if (captures) {
      // Said once at startup, so nobody records prompts without knowing it.
      notes.push(
        "content capture on: prompts, replies and error messages are recorded " +
          `(redacted, bounded); set ${prefix}_PROFILE=metadata to turn it off`,
      );
      noticeOnce("capture", "nomi: " + notes[notes.length - 1]);
    }
    const observer = new Observer(client, { ...base, notes });
    closeAtExit(observer);
    return observer;
  }

  #frames(): Frame[] {
    const found: Frame[] = [];
    for (let frame = currentFrame(); frame; frame = frame.parent) {
      if (frame.observer === this && frame.data) found.push(frame);
    }
    return found;
  }

  /** The innermost open scope's metadata, or null. */
  get current(): Scope | null {
    return this.#frames()[0]?.data ?? null;
  }

  /** The nearest open scope with this name (or `scopeKey`), or null. */
  find(name: string): Scope | null {
    return this.#frames().find((frame) => frame.label === name)?.data ?? null;
  }

  /** Scope metadata through the application's filter; dropped keys are noted, never silent. */
  metadata(values: MetadataInput): Metadata {
    const data = (typeof values === "function" ? values() : values) || {};
    if (!this.metadataFilter) return { ...data };
    const result = this.metadataFilter(data);
    // A filter drops keys and values it doesn't accept; count them so an integration
    // can see what never arrived instead of losing it silently.
    const dropped = Object.keys(data).filter((k) => !(k in result));
    for (const key of dropped.map((k) => k.slice(0, 64))) {
      if (key in this.#filtered || Object.keys(this.#filtered).length < 32) {
        this.#filtered[key] = (this.#filtered[key] ?? 0) + 1;
      }
    }
    if (dropped.length) result.filtered_metadata_keys = dropped.map((k) => k.slice(0, 64)).sort().slice(0, 16);
    return result;
  }

  /** Nanoseconds since the current scope opened (monotonic), or 0 with none open. */
  elapsedNs(): number {
    const tick = this.#frames()[0]?.tick;
    return tick === undefined ? 0 : Math.max(0, Number(process.hrtime.bigint() - tick));
  }

  /** Guard application declarations that update a selected scope in place. */
  declare(callback: (scope: Scope) => void, options: { scope?: Scope | null } = {}): void {
    const target = "scope" in options ? options.scope : this.current;
    if (target) guarded(() => callback(target));
  }

  /** Guard construction and update an explicit or the current scope. */
  update(values: MetadataInput, options: { scope?: Scope | null } = {}): void {
    const target = "scope" in options ? options.scope : this.current;
    if (target) guarded(() => merge(target, this.metadata(values)));
  }

  /**
   * Record an application decision on a scope: a short outcome, optional reason.
   *
   * `kind` says what the decision means, never whether the run failed: "result" is
   * a domain outcome ("refund_declined" is still a successful run); "issue" is a
   * problem the agent's own process caught ("validator_rejected_draft"). The outcome
   * label is kept on the span, outside any metadata filter, at most 64 characters
   * and 16 per scope; issues are also listed under "issues". The reason is content:
   * recorded as a developer_decision explanation, redacted, and only with content
   * capture on. Never throws.
   */
  decision(outcome: unknown, reason?: unknown, options: { kind?: DecisionKind; scope?: Scope | null } = {}): void {
    const target = "scope" in options ? options.scope : this.current;
    if (!target) return;
    guarded(() => {
      const label = pySlice(words(outcome), 0, 64);
      const meaning: DecisionKind = options.kind === "issue" ? "issue" : "result";
      const decisions = (target.decisions ??= []) as string[];
      if (decisions.length < 16) decisions.push(label);
      if (meaning === "issue") {
        const issues = (target.issues ??= []) as string[];
        if (issues.length < 16) issues.push(label);
      }
      if (this.client !== null) {
        const text = label + (reason ? ": " + String(reason) : "");
        this.client.explain("developer_decision", redact(text)[0], { decisionKind: meaning });
      }
    });
  }

  /**
   * Observe one scope around `fn`, which gets the scope's mutable metadata. `fn`
   * runs exactly once; its return value (or promise) and its errors pass through.
   */
  observe<T>(name: string | ((initial: Metadata) => string), fn: (scope: Scope) => T): T;
  observe<T>(name: string | ((initial: Metadata) => string), options: ObserveOptions, fn: (scope: Scope) => T): T;
  observe<T>(name: string | ((initial: Metadata) => string), a: ObserveOptions | ((scope: Scope) => T), b?: (scope: Scope) => T): T {
    const [options, fn] = typeof a === "function" ? [{}, a] : [a ?? {}, b as (scope: Scope) => T];
    return this._observe(name, options, fn, Observer.prototype.observe, null);
  }

  /** @internal `boundary` is the public function the application called; `defaults` are SDK-owned facts. */
  _observe<T>(
    name: string | ((initial: Metadata) => string),
    options: ObserveOptions,
    fn: (scope: Scope) => T,
    boundary: Function,
    defaults: Metadata | null,
  ): T {
    const client = this.client;
    if (client === null) return fn({});
    let label: string;
    let initial: Metadata;
    try {
      initial = { ...(defaults ?? {}), ...guarded(() => this.metadata(options.metadata), {}) };
      if (options.workflow !== null && options.workflow !== undefined) {
        initial.workflow_name = guarded(() => pySlice(String(options.workflow), 0, 128));
      }
      if (options.step !== null && options.step !== undefined) {
        initial.step = guarded(() => pySlice(words(options.step), 0, 64));
      }
      const where = location(this.#codeRoot, boundary);
      if (where && "location" in where) initial.code_location = where.location;
      else if (where) initial.code_location_unavailable = where.unavailable;
      const current = currentFrame();
      if (this.#codeVersion && !(current && current.client === client)) initial.code_version = { ...this.#codeVersion };
      if (options.group !== null && options.group !== undefined) {
        const session = guarded(() =>
          declaredSession(pySlice(String(options.workflow ?? "default"), 0, 128), pySlice(String(options.group), 0, 128)),
        );
        if (session) initial.session = session;
      }
      if (options.declarations) Object.assign(initial, guarded(() => options.declarations!(initial), {}));
      label = typeof name === "function" ? name(initial) : name;
      if (typeof label !== "string") throw new TypeError("scope name must be a string");
    } catch {
      return fn({});
    }
    const scopeLabel = options.scopeKey || label;
    return observation(client, label, initial, fn, {
      signal: options.signal ?? null,
      frame: (data, tick) => ({ observer: this, label: scopeLabel, data, tick }),
      error: (data, error) => {
        if (this.expected.some((kind) => typeof kind === "function" && error instanceof kind)) {
          // Expected: the scope ends without failure, and says why it stopped.
          data.deferred = { type: errorType(error) };
          return true;
        }
        options.onError?.(data, error);
        return false;
      },
      finish: (data) => options.onFinish?.(data),
    });
  }

  /**
   * Observe one model call with any provider or client; `fn` gets a ModelCall.
   *
   * Call `finish({output, usage, returnedModel, responseId, status})` on it once the
   * reply is in (after a stream ends, or after `await`). Usage accepts OpenAI,
   * Anthropic or plain counter names. With content capture on, instructions, input
   * and output are recorded, bounded and redacted. `maxOutputTokens` is the cap the
   * application requested; without one the call records no cap (unknown, not zero).
   */
  modelCall<T>(model: string | null | undefined, fn: (call: ModelCall) => T): T;
  modelCall<T>(model: string | null | undefined, options: ModelCallOptions, fn: (call: ModelCall) => T): T;
  modelCall<T>(model: string | null | undefined, a: ModelCallOptions | ((call: ModelCall) => T), b?: (call: ModelCall) => T): T {
    const [options, fn] = typeof a === "function" ? [{}, a] : [a ?? {}, b as (call: ModelCall) => T];
    return this._modelCall(model, options, fn, Observer.prototype.modelCall);
  }

  /** @internal */
  _modelCall<T>(model: unknown, options: ModelCallOptions, fn: (call: ModelCall) => T, boundary: Function): T {
    const defaults: Metadata = { type: "response" };
    if (identifier(options.provider)) defaults.provider = options.provider;
    if (identifier(model)) defaults.requested_model = model;
    const cap = outputCap(options.maxOutputTokens);
    if (cap !== null) defaults.requested_max_output_tokens = cap;
    const capture = this.client?.captureContent === true;
    return this._observe(
      options.name ?? "model_call",
      { metadata: options.metadata, signal: options.signal },
      (data) => {
        if (capture) data[SOURCE_KEY] = { instructions: options.instructions, input: options.input };
        return fn(new ModelCall(data, capture));
      },
      boundary,
      defaults,
    );
  }

  /**
   * Observe one Anthropic `messages.create(arguments)` call: `call` is invoked once
   * with `arguments`, for example `(a) => client.messages.create(a)`. The client is
   * neither wrapped nor patched. `arguments` may be typed with the client's own
   * parameter interface (`Anthropic.MessageCreateParamsNonStreaming`); the call's
   * return type comes back. A stream (`stream: true`) is returned untouched
   * and the step says its reply was not observed; use `modelCall()` for streams.
   */
  anthropic<A extends object, T>(call: (args: A) => T, args: A, options: ProviderOptions = {}): T {
    const given = args as Metadata;
    return this._modelCall(
      guarded(() => given.model),
      {
        provider: "anthropic",
        input: guarded(() => given.messages),
        instructions: guarded(() => given.system),
        metadata: options.metadata,
        maxOutputTokens: guarded(() => given.max_tokens) as number | undefined,
        signal: options.signal,
      },
      (handle) => observed(handle, () => call(args), given, anthropicResult),
      Observer.prototype.anthropic,
    );
  }

  /**
   * Observe one Chat Completions `create(arguments)` call. Works with any
   * OpenAI-compatible endpoint; pass `provider` to name it. Without one, pass
   * `client` and the provider is "openai" only when it sends to api.openai.com;
   * otherwise the endpoint (host:port) is recorded. With `stream: true` the stream
   * is returned untouched and the step records that its reply was not observed (no
   * status, no tokens); to record a stream, use `modelCall()` and `finish()`.
   */
  chatCompletions<A extends object, T>(call: (args: A) => T, args: A, options: ProviderOptions & { provider?: string | null } = {}): T {
    const given = args as Metadata;
    const endpoint = options.provider ? {} : guarded(() => openaiClientEndpoint(options.client?.baseURL), {});
    return this._modelCall(
      guarded(() => given.model),
      {
        provider: options.provider || endpoint.provider,
        input: guarded(() => given.messages),
        metadata: options.metadata,
        maxOutputTokens: guarded(() => chatCap(given)) as number | undefined,
        signal: options.signal,
      },
      (handle) => {
        if (endpoint.provider_endpoint) handle._data.provider_endpoint = endpoint.provider_endpoint;
        return observed(handle, () => call(args), given, chatCompletionResult);
      },
      Observer.prototype.chatCompletions,
    );
  }

  /**
   * Observe one OpenAI Responses `create(arguments)` call. With content capture on,
   * instructions, input and reply text are attached (bounded and redacted);
   * application metadata filters don't apply to them. A stream is returned
   * untouched and the step says its reply was not observed.
   */
  responses<A extends object, T>(
    call: (args: A) => T,
    args: A,
    options: ProviderOptions & Pick<ObserveOptions, "declarations" | "onError" | "onFinish"> = {},
  ): T {
    const given = args as Metadata;
    const capture = this.client?.captureContent === true;
    // SDK-owned facts: this span is a model call, whatever the app's filter keeps,
    // and where the client sent it ("openai" only for api.openai.com).
    const defaults: Metadata = { type: "response", ...guarded(() => openaiClientEndpoint(options.client?.baseURL), {}) };
    const cap = guarded(() => outputCap(given.max_output_tokens), null);
    if (cap !== null) defaults.requested_max_output_tokens = cap;
    return this._observe(
      "provider_request",
      { metadata: options.metadata, declarations: options.declarations, onError: options.onError, onFinish: options.onFinish, signal: options.signal },
      (data) => {
        if (capture) guarded(() => (data[SOURCE_KEY] = { instructions: given.instructions, input: given.input }));
        return settle(
          () => call(args),
          (result) => {
            guarded(() => recordAttempts(data, result));
            const found = guarded(() => resultKind(result), { kind: "body", body: result } as ReturnType<typeof resultKind>);
            if (found.kind !== "body" || guarded(() => Boolean(given.stream), false)) {
              data.reply_not_observed = found.kind === "raw" ? RAW_RESPONSE_NOT_OBSERVED : STREAM_NOT_OBSERVED;
              return;
            }
            // SDK-derived facts (model, usage, response ID) are not application
            // metadata, so the application's filter does not apply to them.
            guarded(() => merge(data, responseMetadata(found.body)));
            if (capture) guarded(() => ((data[SOURCE_KEY] as Metadata).output = responseText(found.body)));
          },
          (error) => guarded(() => recordAttempts(data, error)),
        );
      },
      Observer.prototype.responses,
      defaults,
    );
  }

  /**
   * Observe one tool call; `fn` gets a ToolCall.
   *
   * `actionId` names the logical action ("refund:order-81") and `attempt` this try
   * of it (default: a new ID each call), so retries of one action are told apart
   * from new actions. On the handle: `result(value)` records the output,
   * `effect(state, reference)` what the call did to the outside world ("committed",
   * "completed", "not_applied", "unknown"), and `reused(namespace, kind, value)`
   * that an earlier result was reused instead of running again. An error ends the
   * attempt as "execution_failed", or "effect_unknown" if an unknown effect was
   * declared.
   */
  tool<T>(name: string, fn: (call: ToolCall) => T): T;
  tool<T>(name: string, options: ToolOptions, fn: (call: ToolCall) => T): T;
  tool<T>(name: string, a: ToolOptions | ((call: ToolCall) => T), b?: (call: ToolCall) => T): T {
    const [options, fn] = typeof a === "function" ? [{}, a] : [a ?? {}, b as (call: ToolCall) => T];
    const toolName = guarded(() => pySlice(words(name), 0, 128), "tool");
    const capture = this.client?.captureContent === true;
    const actionId = options.actionId ?? null;
    return this._observe(
      toolName,
      { metadata: options.metadata, signal: options.signal },
      (data) => {
        if (capture && options.arguments !== null && options.arguments !== undefined) {
          data[SOURCE_KEY] = { input: options.arguments };
        }
        const handle = new ToolCall(data, capture);
        if (actionId === null) return fn(handle);
        return settle(
          () => fn(handle),
          () => handle._declare(actionId, options.attempt || hexId(16), handle._result || "completed"),
          () => handle._declare(actionId, options.attempt || hexId(16), handle._effectState === "unknown" ? "effect_unknown" : "execution_failed"),
        );
      },
      Observer.prototype.tool,
      { type: "function", tool: toolName },
    );
  }

  /**
   * Declare this producer idle on purpose: a short reason, optional resume time.
   * Never throws; returns whether the event was queued.
   */
  idle(reason: string, until?: Date | null): boolean {
    if (this.client === null) return false;
    return guarded(() => this.client!.idle(reason, until), false);
  }

  /** An application-authored plan or decision; see `Client.explain`. Never throws. */
  explain(category: "developer_plan" | "developer_decision", text: string, options: ExplainOptions = {}): string | undefined {
    if (this.client === null) return undefined;
    return guarded(() => this.client!.explain(category, text, options));
  }

  /** How the observer was set up and how delivery is going; never payloads or the token. */
  diagnostics(): Record<string, unknown> {
    return {
      setup: this.setup,
      fork_invalid: false,
      build: {},
      capabilities: ["owned-scopes/1", "responses-sync/1", "decisions/1", "groups/1", "expected-exceptions/1"],
      setup_notes: [...this.notes],
      code_version: this.#codeVersion,
      filtered_metadata: { ...this.#filtered },
      ...(this.client !== null ? guarded(() => this.client!.diagnostics(), {}) : {}),
    };
  }

  /**
   * Deliver what is queued and stop, within `timeout` seconds (default 1). Resolves
   * to whether the queue was emptied (true for a disabled observer); never rejects.
   */
  async close(timeout = 1): Promise<boolean> {
    atExit.delete(this);
    if (this.client === null) return true;
    try {
      return await this.client.close(timeout);
    } catch {
      return false;
    }
  }
}

/** Run a provider call once and record what its result says, without touching it. */
function observed<T>(handle: ModelCall, call: () => T, args: Metadata, read: (body: unknown) => FinishFacts): T {
  return settle(
    call,
    (result) => {
      guarded(() => recordAttempts(handle._data, result));
      const found = guarded(() => resultKind(result), { kind: "body", body: result } as ReturnType<typeof resultKind>);
      if (found.kind !== "body" || guarded(() => Boolean(args.stream), false)) {
        // The stream is read by the caller after this step ends; nothing of the
        // reply is seen here. Use modelCall() and finish() to record a stream.
        handle._data.reply_not_observed = found.kind === "raw" ? RAW_RESPONSE_NOT_OBSERVED : STREAM_NOT_OBSERVED;
        return;
      }
      handle.finish(guarded(() => read(found.body), {}));
    },
    (error) => guarded(() => recordAttempts(handle._data, error)),
  );
}

/** Explicit scalar/usage policy, not a secret detector. Unknown keys omitted. */
export function allowlistedMetadata(
  values: Metadata,
  options: { keys: string[]; identifierPattern?: RegExp },
): Metadata {
  const pattern = options.identifierPattern ?? /^[A-Za-z0-9_.:-]{1,160}$/;
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const result: Metadata = {};
  for (const key of options.keys) {
    const value = values[key];
    if (key === "usage" && value !== null && typeof value === "object" && !Array.isArray(value)) {
      const from = value as Metadata;
      const usage: Metadata = {};
      for (const name of ["input_tokens", "output_tokens", "total_tokens"]) if (whole(from[name])) usage[name] = from[name];
      for (const [group, category] of [["input_tokens_details", "cached_tokens"], ["output_tokens_details", "reasoning_tokens"]] as const) {
        const inner = from[group];
        const v = inner !== null && typeof inner === "object" ? (inner as Metadata)[category] : null;
        if (whole(v)) usage[group] = { [category]: v };
      }
      result[key] = usage;
    } else if (typeof value === "boolean" || whole(value)) {
      result[key] = value;
    } else if (typeof value === "string" && pattern.test(value)) {
      result[key] = value;
    }
  }
  return result;
}

// Chat Completions: max_completion_tokens, or the older max_tokens.
function chatCap(args: Metadata): unknown {
  const cap = outputCap(args.max_completion_tokens);
  return cap !== null ? cap : args.max_tokens;
}

/** The output-token cap the application requested, or null when it set none. */
export function outputCap(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Handle for one observed model call. Every method is fail-safe. */
export class ModelCall {
  /** @internal */
  readonly _data: Scope;
  readonly #capture: boolean;

  constructor(data: Scope, capture: boolean) {
    this._data = data;
    this.#capture = capture;
  }

  /** Record the reply once it is in. Unknown counters are left out, never zero. */
  finish(facts: FinishFacts = {}): void {
    guarded(() => {
      const { output = null, reasoning = null, usage = null, returnedModel, responseId, status } = facts ?? {};
      const found: Metadata = {};
      const counts = usage !== null && usage !== undefined ? usageCounts(usage) : null;
      const reported = counts !== null && Object.keys(counts).length > 0;
      if (reported) found.usage = counts;
      found.usage_state = reported ? "reported" : "missing";
      // Names in the usage the app passed that are not counters nomi reads: said,
      // not dropped. With none read, tokens are unknown, never zero.
      const unread = usageKeysNotRead(usage);
      if (unread.length) found.usage_keys_not_read = unread;
      const named: Array<[string, unknown]> = [
        ["returned_model", returnedModel],
        ["model", returnedModel],
        ["response_id", responseId],
        ["status", status],
      ];
      for (const [key, value] of named) if (identifier(value)) found[key] = value;
      merge(this._data, found);
      const source = this._data[SOURCE_KEY] as Metadata | undefined;
      if (this.#capture && output !== null && output !== undefined && source) source.output = output;
      // The model's reasoning (thinking) text, kept apart from the reply under the
      // same content rules: recorded only with content capture on.
      if (this.#capture && reasoning !== null && reasoning !== undefined && source) source.reasoning = reasoning;
    });
  }
}

/** Handle for one observed tool call. Every method is fail-safe. */
export class ToolCall {
  readonly #data: Scope;
  readonly #capture: boolean;
  #effect: Metadata | null = null;
  /** @internal */
  _effectState: string | null = null;
  /** @internal */
  _result: string | null = null;
  #reuse: Metadata | null = null;

  constructor(data: Scope, capture: boolean) {
    this.#data = data;
    this.#capture = capture;
  }

  /** Record the tool's output (with content capture on). */
  result(value: unknown): void {
    if (!this.#capture) return;
    guarded(() => {
      const source = (this.#data[SOURCE_KEY] ??= {}) as Metadata;
      source.output = value;
    });
  }

  /** What the call did to the outside world, and a reference to it. */
  effect(state: "committed" | "completed" | "not_applied" | "unknown", reference: unknown, options: { authority?: string } = {}): void {
    guarded(() => {
      if (!["committed", "completed", "not_applied", "unknown"].includes(state)) return;
      this._effectState = state;
      this.#effect = { state, authority: pySlice(String(options.authority ?? "application"), 0, 128), reference: pySlice(String(reference), 0, 512) };
    });
  }

  /** An earlier result was reused instead of running again. */
  reused(namespace: unknown, kind: unknown, value: unknown): void {
    guarded(() => {
      this._result = "reused";
      this.#effect = null;
      this._effectState = null;
      this.#reuse = { namespace: pySlice(String(namespace), 0, 128), kind: pySlice(String(kind), 0, 128), value: pySlice(String(value), 0, 512) };
    });
  }

  /** @internal */
  _declare(actionId: unknown, attempt: unknown, result: string): void {
    guarded(() => {
      const action: Metadata = {
        action_id: pySlice(String(actionId), 0, 128),
        attempt_id: pySlice(String(attempt), 0, 128),
        // A reused result means nothing executed: it answers the request.
        role: result === "reused" ? "request" : "execution",
        result,
      };
      if (this.#effect && result !== "reused") action.effect = this.#effect;
      if (this.#reuse && result === "reused") action.reuse_of = this.#reuse;
      this.#data.logical_action = action;
    });
  }
}
