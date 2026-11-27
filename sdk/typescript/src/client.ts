/**
 * Delivery to a nomi receiver; the port of the Python SDK's `client.py`. Asynchronous
 * by default; durable (a spool on disk, kept until nomi says it is synced) with
 * `delivery: "durable"` (durable.ts, journal.ts).
 *
 * The agent's code never waits on nomi: events are queued in memory within count and
 * byte bounds and sent in the background on the event loop. Every socket and timer
 * used for delivery is unreferenced, so nomi never keeps the process alive; only
 * `flush()` and `close()` hold it, within their bounds.
 */
import { createHash, randomBytes } from "node:crypto";
import * as http from "node:http";
import * as https from "node:https";

import { boundedStructure, capturedText, encoded, field, fields, redact, redactStructure, type Info } from "./content";
import * as otelContext from "./otel-context";
import { Durable, type SendResult } from "./durable";
import { decodeTraceResponse, encodeResourceSpans, encodeSpan, encodeTraceRequest, STATUS_ERROR, STATUS_OK, STATUS_UNSET } from "./protobuf";
import { deliveryKind, parseEndpoint, spoolIdentity, warning } from "./endpoint";
import { currentFrame, notice, state, type Frame } from "./state";
import { VERSION } from "./version";

const SPANS_NOTICE = (n: number) =>
  `nomi: ${n} exports of the framework's spans to nomi failed; those spans are not in nomi.`;

// One request stays below the receiver's 1 MiB body limit, leaving room for framing.
export const MAX_REQUEST_BYTES = 1_000_000;
// The most of nomi's answer the client reads. Above this the answer is not trusted
// and the attempt fails.
export const MAX_RESPONSE_BYTES = 256 * 1024;
// How long close() waits for nomi to answer the attempt in flight: CLOSE_ANSWER_WAIT
// plus CLOSE_ANSWER_PER_MB for each MB the attempt sent, counted from close (or from
// the attempt, if it starts later), and never past the attempt's own request timeout.
// The same bounds as the Python client (seconds).
export const CLOSE_ANSWER_WAIT = 0.25;
export const CLOSE_ANSWER_PER_MB = 1.0;
// A remote endpoint (https to any host, plain http off loopback with
// allowInsecureHttp, or any endpoint with remote: true: nomi on another machine behind
// a loopback address, such as an SSH tunnel) gets its own timing; loopback http keeps the values above and a
// new connection per attempt, exactly as before. The same values as the Python client
// (docs/remote-timing.md):
// - close() waits at most REMOTE_CLOSE_ANSWER_WAIT (plus CLOSE_ANSWER_PER_MB for the
//   attempt it waits on), counted from close for every attempt, not per attempt: a
//   new https connection costs about 3 round trips before nomi answers;
// - the request timeout, when not set, is REMOTE_REQUEST_TIMEOUT;
// - one connection is kept between attempts while it has been idle less than
//   REMOTE_REUSE_IDLE seconds (the receiver closes idle connections after 10 s), which
//   saves the TCP and TLS handshakes. A kept connection found closed before any
//   answer is replaced once at once; the receiver gives identical bytes the same receipt.
export const REMOTE_CLOSE_ANSWER_WAIT = 1.0;
export const REMOTE_REQUEST_TIMEOUT = 2.0;
export const REMOTE_REUSE_IDLE = 5.0;
// A batch nomi refuses with 429 during close (its request slots are busy: several
// processes closing at once) is sent again inside the wait close already had for that
// attempt (_answerBy), never past it: after Retry-After when that fits with
// CLOSE_RESEND_ANSWER left for the answer, else after CLOSE_RESEND_BACKOFF when that
// fits, else not at all (lost, and said, as before).
export const CLOSE_RESEND_BACKOFF = 0.05;
export const CLOSE_RESEND_ANSWER = 0.05;
// Matches the receiver's lifecycle batch limit.
export const MAX_BATCH = 1024;
export const DEFAULT_MAX_QUEUE_BYTES = 16 * 1024 * 1024;

const SCOPE_NAME = "agent-inspector.experimental";
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
// nomi's own group names; a run declaring them would be merged into those groups.
const RESERVED = ["unknown", "conflicting"];

// "framework": one span a framework ended, serialized, with the index of its resource
// and scope in the client's list (frameworkSpans).
type Kind = "traces" | "lifecycle" | "framework";
type SendKind = "traces" | "lifecycle" | "lifecycle_batch";
type Item = [Kind, Buffer, number?];
// How many different resource and scope pairs of framework spans one client keeps.
const MAX_ENVELOPES = 16;
// One framework span may be this large: a request holding only it still fits.
const MAX_FRAMEWORK_SPAN_BYTES = MAX_REQUEST_BYTES - 65536;

export type Metadata = Record<string, unknown>;

/** Seconds on a monotonic clock. */
export function monotonic(): number {
  return Number(process.hrtime.bigint()) / 1e9;
}

let anchorWall = BigInt(Date.now()) * 1000n;
let anchorMono = process.hrtime.bigint();

/** Wall-clock microseconds since the epoch, with sub-millisecond resolution. */
function wallMicros(): bigint {
  const mono = process.hrtime.bigint();
  const wall = BigInt(Date.now()) * 1000n;
  const computed = anchorWall + (mono - anchorMono) / 1000n;
  const apart = computed > wall ? computed - wall : wall - computed;
  if (apart > 50_000n) {
    // The system clock was set, or the two clocks drifted: follow the wall clock.
    anchorWall = wall;
    anchorMono = mono;
    return wall;
  }
  return computed;
}

function isoFromMicros(micros: bigint): string {
  const millis = Number(micros / 1000n);
  const fraction = Number(micros % 1_000_000n);
  const base = new Date(millis).toISOString().slice(0, 19);
  return base + (fraction ? "." + String(fraction).padStart(6, "0") : "") + "+00:00";
}

/** The time now as RFC 3339 in UTC, to the microsecond, as the Python SDK writes it. */
export function now(): string {
  return isoFromMicros(wallMicros());
}

/** A `Date` as RFC 3339 in UTC. */
export function isoFromDate(date: Date): string {
  return isoFromMicros(BigInt(date.getTime()) * 1000n);
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/;

/** Unix nanoseconds of an RFC 3339 time (microsecond precision). Throws if invalid. */
export function nanos(value: string): bigint {
  const m = ISO.exec(value);
  if (!m) throw new RangeError("invalid RFC 3339 time");
  const [, year, month, day, hour, minute, second, fraction, zone] = m;
  const utc = Date.UTC(+year!, +month! - 1, +day!, +hour!, +minute!, +(second ?? 0));
  if (Number.isNaN(utc)) throw new RangeError("invalid RFC 3339 time");
  let offset = 0;
  if (zone && zone !== "Z" && zone !== "z") {
    const digits = zone.slice(1).replace(":", "");
    offset = (zone[0] === "-" ? -1 : 1) * (+digits.slice(0, 2) * 60 + +(digits.slice(2, 4) || 0));
  }
  const micros = BigInt((fraction ?? "").padEnd(6, "0").slice(0, 6) || "0");
  return (BigInt(utc) - BigInt(offset) * 60_000n) * 1_000_000n + micros * 1000n;
}

export function hexId(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

function nodes(value: unknown): number {
  if (Array.isArray(value)) return 1 + value.reduce((sum: number, item) => sum + nodes(item), 0);
  if (value !== null && typeof value === "object") {
    return 1 + Object.values(value).reduce((sum: number, item) => sum + 2 + nodes(item), 0);
  }
  return 1;
}

/**
 * The text budget for a model call's input list recorded as its JSON text: one
 * content field's share of an event (as `fields` gives it), less room for the
 * captured-text wrapper.
 */
function inputTextLimit(maxEventBytes: number): number {
  const budget = Math.max(256, Math.floor(maxEventBytes / 2) - 512);
  const perField = Math.max(64, Math.min(4096, Math.floor(Math.floor(budget / 2) / 4)));
  return Math.max(64, perField - 256);
}

/**
 * A model call's input list (the conversation so far: OpenAI Agents' Responses
 * items or Chat Completions messages) as its JSON text, start and end kept like
 * other captured text, for when the list itself is over a bound. A later turn of a
 * conversation is then recorded in part rather than not at all. Null for anything
 * but a list, or when no text can be made.
 */
function inputAsText(value: unknown, limit: number): Info | null {
  if (!Array.isArray(value)) return null;
  const text = capturedText(value, limit);
  return typeof text.text === "string" ? text : null;
}

/**
 * An end event over the structure bound, without its largest captured content
 * fields: the model, usage, status and timing are kept and each removed field is
 * named in field_limits. An input list is first tried as its JSON text (one value
 * in place of many). Null if removing all content is not enough.
 */
function withoutLargestContent(metadata: Metadata, limit: number): Metadata | null {
  const original = metadata.source_data;
  if (original === null || typeof original !== "object" || Array.isArray(original)) return null;
  const source: Metadata = { ...(original as Metadata) };
  const limits: Metadata = { ...((metadata.field_limits as Metadata | undefined) ?? {}) };
  let triedText = false;
  for (;;) {
    const keys = Object.keys(source).filter((k) => k !== "redactions" && k !== "_additional_fields_omitted");
    if (!keys.length) return null;
    // The prompt first (usually the largest, and repeated in the next call), then
    // the largest remaining field, so the reply is the last content to go.
    let key = keys[0]!;
    if (keys.includes("input")) key = "input";
    else for (const k of keys) if (nodes(source[k]) > nodes(source[key])) key = k;
    if (key === "input" && !triedText) {
      triedText = true;
      const text = inputAsText(source.input, inputTextLimit(limit));
      if (text !== null) {
        const bytes = encoded(source.input).length;
        source.input = text;
        const trial: Metadata = { ...metadata, source_data: source };
        if (text.state === "truncated") {
          limits["source_data.input"] = { state: "truncated", reason: "structure_budget", original_json_bytes: bytes };
          trial.truncated = true;
        }
        if (Object.keys(limits).length) trial.field_limits = { ...limits };
        // Text escapes its quotes: the event must still fit as well as fit the bound.
        if (boundedStructure(trial, limit) && encoded(trial).length <= limit - 4096) return trial;
        delete limits["source_data.input"];
        continue;
      }
    }
    delete source[key];
    limits["source_data." + key] = { state: "omitted", reason: "structure_budget" };
    const trial = { ...metadata, source_data: source, field_limits: limits };
    if (boundedStructure(trial, limit)) return trial;
  }
}

export interface RunIdentity {
  project?: string;
  agent: string;
  agent_basis: "declared" | "producer_name";
  repository: Metadata;
}

/**
 * What every event says about whose run it is: the project (one codebase), the
 * agent in it, and the repository's root commits. An unset or invalid project is
 * left out (unknown); the agent defaults to the producer name, saying so.
 */
export function runIdentity(producer: string, project?: unknown, agent?: unknown, repository?: unknown): RunIdentity {
  const out = {} as RunIdentity;
  const named = (value: unknown): value is string | number =>
    value !== null && value !== undefined && NAME.test(String(value)) && !RESERVED.includes(String(value));
  if (named(project)) out.project = String(project);
  if (named(agent)) {
    out.agent = String(agent);
    out.agent_basis = "declared";
  } else {
    out.agent = producer;
    out.agent_basis = "producer_name";
  }
  const repo: Metadata =
    repository !== null && typeof repository === "object" && !Array.isArray(repository) ? (repository as Metadata) : {};
  const roots = repo.root_commits;
  if (
    Array.isArray(roots) &&
    roots.length > 0 &&
    roots.length <= 8 &&
    roots.every((r) => typeof r === "string" && /^[0-9a-f]{7,64}$/.test(r)) &&
    ["git", "release_file", "environment"].includes(repo.source as string)
  ) {
    out.repository = { root_commits: [...roots], source: repo.source };
  } else if (Object.keys(repo).length && repo.state === "unknown" && NAME.test(String(repo.reason ?? ""))) {
    out.repository = { state: "unknown", reason: String(repo.reason).slice(0, 64) };
  } else {
    out.repository = { state: "unknown", reason: "not_reported" };
  }
  return out;
}

export interface ClientOptions {
  /** Record prompts, replies and error messages (masked and bounded). Default false. */
  captureContent?: boolean;
  /** Most events queued, 1 to 4096. Default 4096. */
  queueSize?: number;
  /** Largest single event in bytes, 1024 to 32768. Default 32768. */
  maxEventBytes?: number;
  /** Most events per request, 1 to 1024. Default 256. */
  batchSize?: number;
  /** Most bytes queued, including the batch in flight. Default: queueSize * maxEventBytes, at most 16 MiB. */
  maxQueueBytes?: number | null;
  /** Retries per request after the first attempt, 0 to 5. Default 2. */
  retries?: number;
  /** Seconds one attempt may take, 0.01 to 2. Default 0.5. */
  requestTimeout?: number;
  project?: string | null;
  agent?: string | null;
  repository?: Metadata | null;
  /**
   * "async" (the default) holds events in memory; "durable" keeps each one in a
   * private spool on disk (`spoolDirectory`) until nomi's answer says it is on nomi's
   * disk, so an outage, a dropped connection or a restart delays events instead of
   * losing them. Requires `spoolDirectory` and `source`.
   */
  delivery?: "async" | "durable";
  /** Durable only: an absolute private directory (mode 0700, owned by this user) for this process alone. */
  spoolDirectory?: string | null;
  /** Durable only: the receiver's source name; the spool is bound to it. */
  source?: string | null;
  /** Durable only: the spool's byte bound, 64 KiB to 256 MiB. Default 16 MiB. */
  journalBytes?: number;
  /** Durable only: the spool's record bound, 1 to 4096. Default 1024. */
  journalRecords?: number;
  /** Durable only: events per delivery round, 1 to 128. Default 128. */
  recoveryBatch?: number;
  /** Durable only: accepted for the Python option's sake; a cut-short record is always recovered. */
  recoverTail?: boolean;
  /** Durable only: the write token changed; rebind the spool to the new one. */
  rotateToken?: boolean;
  /**
   * Allow a plain `http://` endpoint on a host that is not this machine (the write
   * token then crosses the network unencrypted; the client says so once on stderr).
   * Does nothing for `https://` or loopback endpoints. Default false.
   */
  allowInsecureHttp?: boolean;
  /**
   * nomi is on another machine behind a loopback endpoint, such as an SSH tunnel
   * (`ssh -L`): the endpoint gets the remote delivery timing (close's wait, request
   * timeout, one kept connection). Prints nothing and needs no insecure setting;
   * https and plain http elsewhere are remote without it. Default false.
   */
  remote?: boolean;
}

// Metadata an adapter may put on an event; anything else is content unless opted in.
const ALLOWED = new Set([
  "type", "name", "model", "usage", "response_id", "from_agent", "to_agent", "provider_trace_id",
  "provider_span_id", "provider_parent_id", "group_id", "workflow_name", "explanation_capture", "session",
  "trigger", "agent_name", "action_relationships", "run_context", "logical_action", "external_ids",
  "run_relationships", "provider", "provider_endpoint", "reply_not_observed", "reply_ended_without",
  "provider_span_type", "requested_model", "requested_max_output_tokens", "requested_max_output_tokens_source",
  "status", "tool_call_id", "tool_call_id_basis", "tool_call_id_candidates", "code_location",
  "code_location_unavailable", "step", "graph_step", "graph_task", "deferred", "usage_state",
  "stop_reason_unavailable", "usage_keys_not_read", "run_type", "rejected_by_framework", "provider_attempts",
  "provider_attempts_basis", "provider_attempts_unavailable", "tool_qualified_name", "mcp_server", "subagent_id",
  "subagent_type", "requested_model_unavailable",
]);

const COUNTERS = [
  "enqueued", "delivered", "dropped", "delivery_failed", "callback_errors", "retries", "partial_rejected",
  "high_water", "synchronized", "not_retained", "loss_summaries", "journal_errors", "dropped_too_large",
] as const;
type Counter = (typeof COUNTERS)[number];

export interface ExplainOptions {
  traceId?: string | null;
  spanId?: string | null;
  sourceTime?: string | null;
  actionIds?: string[];
  contentAllowed?: boolean;
  captureSensitive?: boolean | null;
  decisionKind?: string | null;
}

export interface OperationOptions {
  runContext?: unknown;
  logicalAction?: unknown;
  externalIds?: unknown;
  runRelationships?: unknown;
  workflowName?: unknown;
  trigger?: unknown;
  session?: unknown;
  agentName?: unknown;
  actionRelationships?: unknown[];
}

class Timeout extends Error {}

// A certificate the CA store does not trust, a name that does not match, or a failed
// handshake: counted like an unreachable nomi, named as its own category.
function tlsFailure(code: unknown): boolean {
  return (
    typeof code === "string" &&
    (/^ERR_(TLS|SSL)_/.test(code) ||
      /^(UNABLE_TO_|CERT_|DEPTH_ZERO_SELF_SIGNED_CERT$|SELF_SIGNED_CERT_IN_CHAIN$|HOSTNAME_MISMATCH$|INVALID_CA$|INVALID_PURPOSE$|PATH_LENGTH_EXCEEDED$)/.test(code))
  );
}

/**
 * The delivery failure category of an attempt that failed with `error` (the
 * connection check, nomi-check, starts from the same one).
 */
export function failureCategory(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  const network = typeof code === "string" && !code.startsWith("HPE_");
  return code === "ECONNREFUSED"
    ? "connection_refused"
    : error instanceof Timeout || code === "ETIMEDOUT"
      ? "timeout"
      : tlsFailure(code)
        ? "tls_error"
        : network
          ? "transport_error"
          : "invalid_response";
}

/** True for the request timeout this client applies itself. */
export function isTimeout(error: unknown): boolean {
  return error instanceof Timeout;
}

export interface Reply {
  status: number;
  body: Buffer;
  retryAfter: string | undefined;
  tooLarge: boolean;
  /** The answer's Nomi-Synced-To-Disk header (durable delivery asks for the sync). */
  synced: string | undefined;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === "object" || typeof value === "function") && typeof (value as { then?: unknown }).then === "function";
}

/** Whether an error says the work was cancelled (an abort), rather than that it failed. */
export function isCancellation(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const e = error as { name?: unknown; code?: unknown; constructor?: { name?: unknown } };
  return e.name === "AbortError" || e.code === "ABORT_ERR" || e.constructor?.name === "APIUserAbortError";
}

export class Client {
  /** Use explicit managed-home configuration: the home's receiver address and write token. */
  static fromHome(home: string, producer: string, options: ClientOptions = {}): Client {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { managedConfiguration } = require("./config") as typeof import("./config");
    const config = managedConfiguration(home);
    return new Client(config.endpoint, config.token, producer, options);
  }

  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: number;
  /** Plain http to a host that is not this machine (allowInsecureHttp). */
  readonly insecureHttp: boolean;
  /** https, plain http off loopback, or `remote: true`: delivered with the remote timing. */
  readonly remote: boolean;
  readonly producer: string;
  readonly boot: string;
  readonly identity: RunIdentity;
  readonly captureContent: boolean;
  readonly maxEventBytes: number;
  readonly batchSize: number;
  readonly retries: number;
  readonly requestTimeout: number;
  readonly maxQueueBytes: number;
  readonly queueSize: number;
  /** "async", or "durable" with a spool on disk. */
  readonly delivery: "async" | "durable";
  /** Routes in this process whose telemetry reaches nomi in batches after the fact. */
  readonly batchedRoutes = new Set<string>();

  readonly #token: string;
  #queue: Item[] = [];
  // The resource and scope of each kind of framework span queued (frameworkSpans).
  #envelopes: Array<[Buffer, Buffer]> = [];
  #queuedBytes = 0;
  // Events queued or in the batch being delivered.
  #unfinished = 0;
  #lastSend: "retry" | "accepted" | "partial" | "rejected" | "unavailable" = "retry";
  #retryDelay = 0.05;
  // An event taken from the queue that did not fit the current request.
  #carry: Item | null = null;
  // Cleared when the receiver predates the lifecycle batch endpoint.
  #lifecycleBatch = true;
  // Events dropped or undelivered since this boot, and the total last reported to
  // the receiver. Reports carry the running total, so a report that is itself lost
  // is superseded by the next one.
  #lostTotal = 0;
  #lostReported = 0;
  // One line per boot when the receiver refuses the write token.
  #tokenWarned = false;
  // Attempts that found nomi unreachable; close() stops waiting after one.
  #unavailable = 0;
  #lastResult: string | null = null;
  // The delivery attempt now waiting for nomi's answer: [monotonic start, bytes].
  #attempt: [number, number] | null = null;
  #request: http.ClientRequest | null = null;
  // Remote only: the agent holding the one kept connection, and when an attempt on
  // it was last answered (monotonic).
  #agent: http.Agent | null = null;
  #answeredAt = 0;
  #closeWait = CLOSE_ANSWER_WAIT;
  #reuseIdle = 0;
  #abandonedAtClose = false;
  // 429 at close: when close started waiting, the 429 answers seen, whether the last
  // attempt got one and its Retry-After, the deadline for resending the batch it
  // refused (null: no 429 during close), and whether that was given up.
  #waitingSince: number | null = null;
  #busy = 0;
  #busyLast = false;
  #busyRetryAfter = 0;
  #busyResendBy: number | null = null;
  #busyGaveUp = false;
  /** @internal Counts for the tests and the measurement (not in diagnostics()). */
  readonly _closeBusy = { refused: 0, resent: 0, given_up: 0 };
  // Events in the batch being delivered (sent at least once).
  #sending = 0;
  // Set once close() has counted what delivery still held as lost; delivery then
  // counts none of it again, whatever its attempt still in flight returns.
  #countedAtClose = false;
  #lostClosingReported = 0;
  #spanFailures = 0;
  #spanFailuresSaid = 0;
  #stop = false;
  #closed = false;
  #sequence = 0;
  #working = false;
  #workDone: Promise<void> = Promise.resolve();
  #wakers = new Set<() => void>();
  #transport: Record<string, string | number | null> = {
    last_delivery_attempt_at: null,
    last_delivery_failure_at: null,
    last_delivery_failure_category: null,
    last_delivery_http_status: null,
    last_delivery_success_at: null,
  };
  #counts = Object.fromEntries(COUNTERS.map((name) => [name, 0])) as Record<Counter, number>;
  // Durable delivery: the spool, and events it could not keep since the last report.
  #durable: Durable | null = null;
  #lossPending = 0;
  #durableSaid = "0/0/0";
  #refusedAtStart = 0;

  /**
   * `endpoint` is the receiver: `http://127.0.0.1:<port>` on this machine, or
   * `https://host[:port]` (see `allowInsecureHttp` for plain http elsewhere); `token` the home's write
   * token; `producer` names this process's role. Throws on invalid arguments, as
   * the Python constructor raises: create it at startup (`Observer.fromEnv` and
   * `Observer.optional` never throw).
   */
  constructor(endpoint: string, token: string, producer: string, options: ClientOptions = {}) {
    const target = parseEndpoint(String(endpoint), options.allowInsecureHttp);
    if (typeof producer !== "string" || !NAME.test(producer)) throw new RangeError("invalid producer identity");
    if (typeof token !== "string" || token.length < 32 || token.length > 256 || !/^[\x21-\x7f]+$/.test(token)) {
      throw new RangeError("invalid write token");
    }
    const delivery = options.delivery ?? "async";
    const recoveryBatch = options.recoveryBatch ?? 128;
    if (
      (delivery !== "async" && delivery !== "durable") ||
      !(typeof recoveryBatch === "number" && Number.isInteger(recoveryBatch) && recoveryBatch >= 1 && recoveryBatch <= 128)
    ) {
      throw new RangeError("delivery must be async/durable; recovery_batch must be 1–128");
    }
    if (delivery === "durable" && (!options.spoolDirectory || !options.source || !NAME.test(String(options.source)))) {
      throw new RangeError("durable delivery requires explicit spool_directory and receiver source");
    }
    if (delivery === "async" && (options.spoolDirectory || options.source || options.recoverTail || options.rotateToken)) {
      throw new RangeError("spool options require durable delivery");
    }
    const queueSize = options.queueSize ?? 4096;
    const maxEventBytes = options.maxEventBytes ?? 32768;
    const batchSize = options.batchSize ?? 256;
    const retries = options.retries ?? 2;
    // remote: true: nomi is on another machine behind a loopback address (an SSH
    // tunnel); the endpoint gets the remote timing and nothing else changes.
    const remote = deliveryKind(target, { remote: options.remote }) === "remote";
    const requestTimeout = options.requestTimeout ?? (remote ? REMOTE_REQUEST_TIMEOUT : 0.5);
    const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n);
    if (
      !(whole(queueSize) && queueSize >= 1 && queueSize <= 4096) ||
      !(whole(maxEventBytes) && maxEventBytes >= 1024 && maxEventBytes <= 32768) ||
      !(whole(batchSize) && batchSize >= 1 && batchSize <= MAX_BATCH) ||
      !(whole(retries) && retries >= 0 && retries <= 5) ||
      !(typeof requestTimeout === "number" && requestTimeout >= 0.01 && requestTimeout <= 2)
    ) {
      throw new RangeError("invalid delivery bounds");
    }
    const maxQueueBytes =
      options.maxQueueBytes ?? Math.max(maxEventBytes, Math.min(queueSize * maxEventBytes, DEFAULT_MAX_QUEUE_BYTES));
    if (!whole(maxQueueBytes) || maxQueueBytes < maxEventBytes || maxQueueBytes > 134217728) {
      throw new RangeError("invalid queue byte bound");
    }
    this.scheme = target.scheme;
    this.host = target.host;
    this.port = target.port;
    this.insecureHttp = target.insecure;
    this.remote = remote;
    if (this.remote) {
      this.#closeWait = REMOTE_CLOSE_ANSWER_WAIT;
      this.#reuseIdle = REMOTE_REUSE_IDLE;
    }
    this.#token = token;
    this.producer = producer;
    this.boot = hexId(16);
    this.identity = runIdentity(producer, options.project, options.agent, options.repository);
    this.captureContent = options.captureContent === true;
    this.maxEventBytes = maxEventBytes;
    this.batchSize = batchSize;
    this.retries = retries;
    this.requestTimeout = requestTimeout;
    this.maxQueueBytes = maxQueueBytes;
    this.queueSize = queueSize;
    // Said once per client: the token crosses the network unencrypted, which the
    // person turned on by name (allowInsecureHttp).
    const line = warning(target);
    if (line) notice(line);
    this.delivery = delivery;
    if (delivery === "durable") this.#durable = this.#openSpool(options, recoveryBatch);
  }

  /** The spool, bound to this nomi, source, producer and token (as Python binds it). */
  #openSpool(options: ClientOptions, recoveryBatch: number): Durable {
    const durable = new Durable(
      {
        endpoint: spoolIdentity(this),
        source: String(options.source),
        producer: this.producer,
        credential_sha256: createHash("sha256").update(this.#token, "utf8").digest("hex"),
      },
      {
        spoolDirectory: String(options.spoolDirectory),
        journalBytes: options.journalBytes,
        journalRecords: options.journalRecords,
        rotateToken: options.rotateToken === true,
        recoveryBatch,
        maxRequestBytes: MAX_REQUEST_BYTES,
      },
      {
        send: async (kind, payload) => {
          await this._send(kind, payload);
          const result = this.#lastSend as SendResult;
          // The same bounded 429 resend at close as without a spool: its deadline
          // belongs to the request nomi refused, until nomi answers it for good.
          if (result !== "unavailable" && result !== "retry") this.#busyResendBy = null;
          return result;
        },
        lastStatus: () => this.#transport.last_delivery_http_status as number | null,
        retryDelay: () => this.#retryDelay,
        pause: (seconds) => this.#pause(seconds),
        stopped: () => this.#stop,
        count: (name, amount) => this.count(name, amount),
      },
    );
    durable.journal.onPoison((code) => {
      // The spool cannot be written: durable delivery is off from here on, said once.
      notice(
        `nomi: the durable spool could not be written (${code}); from now on events from this process ` +
          "are held in memory only, and those nomi has not taken by exit are lost (said then).",
      );
    });
    if (durable.journal.partial) {
      notice(`nomi: ${durable.journal.partial} events in the durable spool were cut short by a crash and cannot be sent; they are not in nomi.`);
    }
    this.#refusedAtStart = durable.journal.rejected + durable.journal.uncertain;
    if (durable.journal.entries.length) this.#startWork();
    return durable;
  }

  /** Whether this client delivers through a spool on disk (`client_durable` on the wire). */
  get durable(): boolean {
    return this.#durable !== null;
  }

  /** The write token, for an adapter that must hand it to a framework's own exporter. Not shown by `console.log` or JSON. */
  get token(): string {
    return this.#token;
  }

  /** Add to one of the client's counters. */
  count(name: Counter, amount = 1): void {
    this.#counts[name] += amount;
    if (this.#durable) {
      // Durable: what never reached the spool is not retained; an attempt that
      // failed leaves its events on disk, so it loses nothing.
      if (name === "dropped" || name === "callback_errors") {
        this.#counts.not_retained += amount;
        this.#lossPending += amount;
      }
    } else if (name === "dropped" || name === "delivery_failed") {
      this.#lostTotal += amount;
    }
  }

  /** Counts and the last delivery result; never payloads or the token. */
  diagnostics(): Record<string, unknown> {
    return {
      ...this.#counts,
      ...this.#transport,
      queued: this.#queue.length + (this.#carry ? 1 : 0),
      queued_bytes: this.#queuedBytes,
      max_queue_bytes: this.maxQueueBytes,
      client_durable: this.#durable !== null,
      lost_since_boot: this.#lostTotal,
      producer: this.producer,
      current_boot: this.boot,
      journal: this.#durable ? this.#durable.journal.status() : null,
      closed: this.#closed,
      worker_alive: this.#working,
    };
  }

  #enqueue(kind: Kind, payload: Buffer, envelope?: number): boolean {
    if (this.#durable) return this.#enqueueDurable(kind, payload, envelope);
    if (
      this.#closed ||
      payload.length > (kind === "framework" ? MAX_FRAMEWORK_SPAN_BYTES : this.maxEventBytes) ||
      this.#queuedBytes + payload.length > this.maxQueueBytes ||
      this.#queue.length >= this.queueSize
    ) {
      this.#counts.dropped += 1;
      this.#lostTotal += 1;
      return false;
    }
    this.#queue.push(envelope === undefined ? [kind, payload] : [kind, payload, envelope]);
    this.#queuedBytes += payload.length;
    this.#unfinished += 1;
    this.#counts.enqueued += 1;
    this.#counts.high_water = Math.max(this.#counts.high_water, this.#queue.length);
    this.#startWork();
    return true;
  }

  /**
   * Durable: each event goes to the spool as the request it will be sent in (a span
   * wrapped in its own trace request, as the Python client keeps it).
   */
  #enqueueDurable(kind: Kind, payload: Buffer, envelope?: number): boolean {
    let record = payload;
    if (kind === "traces") record = encodeTraceRequest(SCOPE_NAME, VERSION, [payload]);
    else if (kind === "framework") {
      const [resource, scope] = this.#envelopes[envelope ?? 0] ?? [Buffer.alloc(0), Buffer.alloc(0)];
      record = encodeResourceSpans(resource, scope, [payload]);
    }
    if (
      !this.#closed &&
      payload.length <= (kind === "framework" ? MAX_FRAMEWORK_SPAN_BYTES : this.maxEventBytes) &&
      this.#durable!.append(kind === "lifecycle" ? "lifecycle" : "traces", record)
    ) {
      this.#counts.enqueued += 1;
      this.#counts.synchronized += 1;
      this.#startWork();
      return true;
    }
    this.#counts.dropped += 1;
    this.#counts.not_retained += 1;
    this.#lossPending += 1;
    return false;
  }

  /**
   * Queue one event; one that could not be queued (a fault in nomi itself) is lost
   * like an undelivered one, so the closing notice and loss reports count it.
   */
  #enqueueCounted(kind: Kind, payload: Buffer, envelope?: number): boolean {
    try {
      return this._enqueue(kind, payload, envelope);
    } catch {
      this.count("dropped");
      if (!this.#transport.last_delivery_failure_category) {
        this.#transport.last_delivery_failure_category = "nomi_internal_error";
      }
      return false;
    }
  }

  /** @internal The queueing step, replaceable in tests that break nomi on purpose. */
  _enqueue(kind: Kind, payload: Buffer, envelope?: number): boolean {
    return this.#enqueue(kind, payload, envelope);
  }

  /**
   * Queue spans a framework ended (each a serialized OTLP `Span`), to be sent to
   * `/v1/traces` under their own `resource` and `scope` (serialized messages, empty
   * for none) by this client's sender, with its bounds and its close. Returns how
   * many were queued; one that could not be (the queue is full, the client is
   * closed, the span is larger than a request) is counted as lost like any event.
   * After close, the loss is said once, since the closing line has been written.
   * Never throws. See otel-spans.ts.
   */
  frameworkSpans(resource: Buffer, scope: Buffer, spans: Buffer[]): number {
    let queued = 0;
    try {
      let envelope = this.#envelopes.findIndex(([r, s]) => r.equals(resource) && s.equals(scope));
      if (envelope < 0 && this.#envelopes.length < MAX_ENVELOPES) envelope = this.#envelopes.push([resource, scope]) - 1;
      for (const span of spans) {
        if (envelope < 0) {
          this.count("dropped");
        } else if (span.length > MAX_FRAMEWORK_SPAN_BYTES) {
          this.count("dropped");
          this.#counts.dropped_too_large += 1;
        } else if (this.#enqueueCounted("framework", span, envelope)) {
          queued += 1;
        }
      }
      if (queued < spans.length && this.#closed) this.spanExportFailed();
    } catch {
      this.count("callback_errors");
    }
    return queued;
  }

  /**
   * Allowlisted metadata for a framework adapter's event. Unknown fields are content
   * unless content capture is on. `framework` names the adapter's wire mapping (not
   * a package version).
   */
  metadata(data: Metadata, framework = "openai-agents/2"): Metadata {
    let safe: Metadata = {};
    for (const [key, value] of Object.entries(data)) if (ALLOWED.has(key) && value !== undefined) safe[key] = value;
    const trigger = safe.trigger;
    if (!this.captureContent && trigger !== null && typeof trigger === "object" && !Array.isArray(trigger)) {
      const { excerpt: _excerpt, ...rest } = trigger as Metadata;
      safe.trigger = rest;
    }
    safe.content_policy = this.captureContent ? "opt_in" : "metadata_only";
    safe.client_durable = this.#durable !== null;
    safe.sampling = "no_inspector_sampling; upstream_unknown";
    // Wire mapping version, not the installed package version.
    safe.framework = data.type === "manual" ? "manual/1" : framework;
    // Reserve half an entry for envelope/protobuf overhead. Bound source fields
    // separately so a huge tool output cannot erase IDs, usage or a small input.
    const budget = Math.max(256, Math.floor(this.maxEventBytes / 2) - 512);
    let limits: Record<string, Info>;
    [safe, limits] = fields(safe, Math.floor(budget / 2));
    if (this.captureContent) {
      // An input list over one field's size bound is kept as its JSON text, start
      // and end, rather than left out whole (see inputAsText).
      let content = data;
      let inputLimit: Info | null = null;
      if (Array.isArray(data.input)) {
        const limit = inputTextLimit(this.maxEventBytes);
        let bytes = -1;
        try {
          bytes = boundedStructure(data.input, this.maxEventBytes) ? encoded(data.input).length : -1;
        } catch {
          bytes = -1;
        }
        const text = bytes > limit + 256 ? inputAsText(data.input, limit) : null;
        if (text !== null) {
          content = { ...data, input: text };
          if (text.state === "truncated") inputLimit = { state: "truncated", reason: "field_budget", original_json_bytes: bytes };
        }
      }
      const [bounded, sourceLimits] = fields(content, Math.floor(budget / 2));
      if (inputLimit !== null && !sourceLimits.input) sourceLimits.input = inputLimit;
      // Content from framework adapters is masked like manual observations.
      const [source, redactions] = redactStructure(bounded);
      if (redactions) source.redactions = redactions;
      safe.source_data = source;
      for (const [key, value] of Object.entries(sourceLimits)) limits["source_data." + key] = value;
    } else {
      safe.omitted = "inputs_outputs_error_details_and_unknown_fields";
    }
    if (Object.keys(limits).length) {
      safe.field_limits = limits;
      safe.truncated = Object.values(limits).some((v) => v.state === "truncated");
    }
    return safe;
  }

  /** @internal Wire emission of one bounded text block per explanation. */
  _explanation(
    trace: string,
    span: string,
    parent: string,
    details: Metadata,
    text: unknown,
    options: { allowed?: boolean; captureSensitive?: boolean | null } = {},
  ): void {
    try {
      const allowed = options.allowed ?? true;
      const sensitive = options.captureSensitive ?? null;
      const capture = sensitive === null ? this.captureContent : sensitive;
      details = { ...details };
      details.explanation_version = 1;
      details.content_policy = sensitive ? "context_opt_in" : capture ? "opt_in" : "metadata_only";
      if (!capture || !allowed) {
        details.content = { state: "omitted", reason: !capture ? "inspector_policy" : "application_policy" };
      } else {
        const [masked, redactions] = typeof text === "string" ? redact(text) : [text, 0];
        const [retained, found] = field(masked, Math.max(64, Math.floor(this.maxEventBytes / 2) - 1024));
        const info = redactions ? { ...found, redactions } : found;
        details.content = { ...info, text: retained };
      }
      // Never silently drop just because identity/relationship metadata is large.
      if (!boundedStructure(details, this.maxEventBytes) || encoded(details).length > this.maxEventBytes - 512) {
        this.count("dropped");
        return;
      }
      this.lifecycle("explanation", trace, span, parent, details);
    } catch {
      this.count("callback_errors");
    }
  }

  /**
   * Emit an application-authored plan or decision, never provider reasoning.
   *
   * Uses the current scope or an explicitly supplied wire scope. Each call is a new
   * event, even if its text repeats. Returns the explanation's ID. Throws on invalid
   * arguments, as the Python method raises (`Observer.explain` never throws).
   */
  explain(category: "developer_plan" | "developer_decision", text: string, options: ExplainOptions = {}): string {
    if (category !== "developer_plan" && category !== "developer_decision") {
      throw new RangeError("category must be developer_plan or developer_decision");
    }
    let trace = options.traceId ?? null;
    let span = options.spanId ?? null;
    const frame = currentFrame();
    if (trace === null && span === null && frame && frame.client === this) {
      trace = frame.trace;
      span = frame.span;
    }
    if (typeof trace !== "string" || !/^[0-9a-f]{32}$/.test(trace) || /^0+$/.test(trace)) {
      throw new RangeError("explicit wire trace_id or current manual operation required");
    }
    if (typeof span !== "string" || !/^[0-9a-f]{16}$/.test(span) || /^0+$/.test(span)) {
      throw new RangeError("explicit wire span_id or current manual operation required");
    }
    const actionIds = options.actionIds ?? [];
    if (
      typeof text !== "string" ||
      actionIds.length > 16 ||
      actionIds.some((x) => typeof x !== "string" || x.length < 1 || x.length > 128)
    ) {
      throw new RangeError("text must be a string; at most 16 action identifiers of 128 characters");
    }
    const sourceTime = options.sourceTime ?? null;
    // Validate a caller-supplied timestamp without substituting now.
    if (sourceTime !== null) nanos(sourceTime);
    const identifier = hexId(16);
    const decisionKind = options.decisionKind;
    this._explanation(
      trace,
      span,
      "",
      {
        explanation_id: identifier,
        category,
        ...(decisionKind === "result" || decisionKind === "issue" ? { decision_kind: decisionKind } : {}),
        origin: "application_provided",
        source_surface: "Inspector.explain",
        source_time: sourceTime === null ? null : { value: sourceTime, scope: "application_event", format: "RFC3339" },
        action_relationships: actionIds.map((x) => ({ kind: "application_declared", action_id: x })),
      },
      text,
      { allowed: options.contentAllowed ?? true, captureSensitive: options.captureSensitive ?? null },
    );
    return identifier;
  }

  /** Queue one lifecycle event; whether it was queued. Never throws. */
  lifecycle(kind: string, trace: string, span: string, parent = "", metadata?: Metadata | null, timestamp?: string | null): boolean {
    try {
      this.#sequence += 1;
      const seq = String(this.#sequence);
      const data = {
        version: 1,
        producer: this.producer,
        boot: this.boot,
        event_id: seq,
        sequence: seq,
        kind,
        trace_id: trace,
        span_id: span,
        parent_span_id: parent,
        time: timestamp || now(),
        metadata: metadata || {},
        sdk_version: VERSION,
        ...this.identity,
      };
      if (!boundedStructure(data, this.maxEventBytes)) {
        this.count("dropped");
        return false;
      }
      const accepted = this.#enqueueCounted("lifecycle", Buffer.from(encoded(data), "ascii"));
      if (accepted && kind !== "producer" && this.#durable && this.#lossPending) {
        // Durable: events the spool could not keep, reported as Python reports them.
        const lost = this.#lossPending;
        this.#lossPending = 0;
        const said = this.lifecycle("producer", trace, span, "", {
          coverage_loss: { not_retained: lost, scope: "producer_boot", accounting: "best_effort" },
          client_durable: true,
        });
        if (said) this.count("loss_summaries");
        else this.#lossPending += lost;
      }
      if (accepted && kind !== "producer" && this.#lostTotal > this.#lostReported) {
        const report = (this.#lostReported = this.#lostTotal);
        const said = this.lifecycle("producer", trace, span, "", {
          coverage_loss: {
            lost_since_boot: report,
            scope: "producer_boot",
            accounting: "best_effort",
            basis: "async_dropped_or_undelivered",
          },
          client_durable: false,
        });
        if (said) this.count("loss_summaries");
      }
      return accepted;
    } catch {
      this.count("callback_errors");
      return false;
    }
  }

  /** Queue the end of an operation as one span. Never throws. */
  completed(
    trace: string,
    span: string,
    parent: string,
    start: string,
    end: string,
    metadata: Metadata,
    options: { error?: boolean; success?: boolean } = {},
  ): void {
    try {
      let meta: Metadata | null = metadata;
      if (!boundedStructure(meta, this.maxEventBytes)) meta = withoutLargestContent(meta, this.maxEventBytes);
      if (meta === null) {
        this.count("dropped");
        this.#counts.dropped_too_large += 1;
        return;
      }
      const type = meta.type;
      const payload = encodeSpan({
        trace,
        span,
        parent,
        name: String(type === undefined || type === null ? "operation" : type),
        startNanos: nanos(start),
        endNanos: nanos(end),
        status: options.error ? STATUS_ERROR : options.success ? STATUS_OK : STATUS_UNSET,
        attributes: [
          ["inspector.source_json", encoded(meta)],
          ["inspector.producer", this.producer],
          ["inspector.boot", this.boot],
          ["inspector.sdk_version", VERSION],
          ...this.#identityAttributes(),
        ],
      });
      this.#enqueueCounted("traces", payload);
    } catch {
      this.count("callback_errors");
    }
  }

  #identityAttributes(): Array<[string, string]> {
    const out: Array<[string, string]> = [
      ["inspector.agent", this.identity.agent],
      ["inspector.agent_basis", this.identity.agent_basis],
      ["inspector.repository_json", encoded(this.identity.repository)],
    ];
    if (this.identity.project !== undefined) out.push(["inspector.project", this.identity.project]);
    return out;
  }

  #transportResult(category: string, status: number | null = null): void {
    // Fixed-size state only. Never retain payloads, exception text or bodies.
    this.#lastResult = category;
    this.#transport.last_delivery_http_status = status;
    if (category === "accepted") {
      this.#transport.last_delivery_success_at = now();
    } else {
      this.#transport.last_delivery_failure_at = now();
      this.#transport.last_delivery_failure_category = category;
    }
  }

  /**
   * The agent for a remote attempt: the one that keeps the connection while it has
   * been idle less than REMOTE_REUSE_IDLE, else a new one. False (a new connection
   * for every attempt) for loopback.
   */
  #agentFor(): http.Agent | false {
    if (!this.#reuseIdle) return false;
    if (this.#agent && monotonic() - this.#answeredAt >= this.#reuseIdle) this.#dropKept();
    if (!this.#agent) {
      const options = { keepAlive: true, maxSockets: 1, maxFreeSockets: 1 };
      this.#agent = this.scheme === "https" ? new https.Agent(options) : new http.Agent(options);
    }
    return this.#agent;
  }

  /** Closes the kept connection (only `which`'s, when given). */
  #dropKept(which?: http.Agent): void {
    if (which !== undefined && this.#agent !== which) return;
    this.#agent?.destroy();
    this.#agent = null;
  }

  /**
   * One HTTP attempt, its socket unreferenced so it never holds the process. Loopback:
   * a new connection each attempt. Remote: the kept connection when there is one
   * (#agentFor); over https a new connection is a TCP connection and TLS handshake,
   * checked against Node's CA store plus NODE_EXTRA_CA_CERTS (never switched off).
   * Proxy settings (HTTPS_PROXY) are not used, for either scheme.
   */
  #post(path: string, payload: Buffer, contentType: string): Promise<Reply> {
    return new Promise<Reply>((resolve, reject) => {
      let responded = false;
      let settled = false;
      const finish = (error: Error | null, reply?: Reply) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.#request = null;
        if (error) reject(error);
        else resolve(reply!);
      };
      const agent = this.#agentFor();
      const request = (this.scheme === "https" ? https : http).request({
        host: this.host,
        port: this.port,
        method: "POST",
        path,
        agent,
        headers: {
          Authorization: "Bearer " + this.#token,
          "Content-Type": contentType,
          "Content-Length": payload.length,
          ...(agent ? {} : { Connection: "close" }),
          // The spooled copy is deleted on this answer, so ask the receiver to have
          // the request on disk before it answers (durable only).
          ...(this.#durable ? { "Nomi-Sync": "required" } : {}),
        },
      });
      this.#request = request;
      const timer = setTimeout(() => {
        finish(new Timeout("timeout"));
        request.destroy();
        if (agent) this.#dropKept(agent);
      }, this.requestTimeout * 1000);
      timer.unref();
      request.on("socket", (socket) => socket.unref());
      request.on("error", (error) => {
        const code = (error as { code?: unknown }).code;
        if (agent && request.reusedSocket && !responded && (code === "ECONNRESET" || code === "EPIPE")) {
          // The kept connection was closed by nomi (or on the way) before any answer.
          (error as { staleKept?: boolean }).staleKept = true;
        }
        if (agent) this.#dropKept(agent);
        finish(error);
      });
      request.on("response", (response) => {
        responded = true;
        const chunks: Buffer[] = [];
        let size = 0;
        const reply = (tooLarge: boolean): Reply => ({
          status: response.statusCode ?? 0,
          body: Buffer.concat(chunks),
          retryAfter: response.headers["retry-after"],
          tooLarge,
          synced: response.headers["nomi-synced-to-disk"] as string | undefined,
        });
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            finish(null, reply(true));
            request.destroy();
          } else {
            chunks.push(chunk);
          }
        });
        response.on("end", () => {
          if (agent) this.#answeredAt = monotonic();
          finish(null, reply(false));
        });
        response.on("error", (error) => finish(error));
        response.on("aborted", () => finish(Object.assign(new Error("aborted"), { code: "ECONNRESET" })));
      });
      request.end(payload);
    });
  }

  async #send(kind: SendKind, payload: Buffer): Promise<boolean> {
    this.#lastSend = "retry";
    this.#retryDelay = 0.05;
    const path = { traces: "/v1/traces", lifecycle: "/inspector/v1/lifecycle", lifecycle_batch: "/inspector/v1/lifecycle/batch" }[kind];
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      this.#lastSend = "retry";
      if (this.#stop) return false;
      this.#transport.last_delivery_attempt_at = now();
      let status: number | null = null;
      let retry = true;
      let retryAfter = 0;
      this.#busyLast = false;
      try {
        this.#attempt = [monotonic(), payload.length];
        const contentType = kind === "traces" ? "application/x-protobuf" : "application/json";
        let response: Reply;
        try {
          response = await this.#post(path, payload, contentType);
        } catch (error) {
          if (!(error as { staleKept?: boolean } | null)?.staleKept || this.#stop) throw error;
          // Once, at once, on a new connection.
          this.#attempt = [monotonic(), payload.length];
          response = await this.#post(path, payload, contentType);
        }
        if (this.#countedAtClose) return false;
        status = response.status;
        if (status === 200 && this.#durable && response.synced === "false") {
          // Answered before its sync: keep the spooled copy and send again. A receiver
          // that predates this header synced before every answer.
          this.#transportResult("not_synced_to_disk", status);
          this.#lastSend = "unavailable";
          if (attempt === this.retries) break;
          this.count("retries");
          if (await this.#pause(0.05 * 2 ** attempt)) break;
          continue;
        }
        if (response.tooLarge) {
          this.#transportResult("response_too_large", status);
          return false;
        }
        if (status === 200) {
          if (kind === "traces") {
            const ack = decodeTraceResponse(response.body);
            this.count("partial_rejected", ack.rejectedSpans);
            if (ack.rejectedSpans || ack.errorMessage) {
              this.#transportResult("partial_rejection", status);
              this.#lastSend = "partial";
              return true;
            }
          } else if ((JSON.parse(response.body.toString("utf8")) as { durable?: unknown }).durable !== true) {
            this.#transportResult("invalid_acknowledgement", status);
            return false;
          }
          this.#transportResult("accepted", status);
          this.#lastSend = "accepted";
          return true;
        }
        this.#transportResult("http_rejection", status);
        if (status === 429) this.#noteBusy();
        if ((status === 401 || status === 403) && !this.#tokenWarned) {
          this.#tokenWarned = true;
          notice(
            `nomi: the receiver rejected the write token (HTTP ${status}); ` +
              "nothing from this process is being recorded. Check the token file " +
              "belongs to this nomi home.",
          );
        }
        retry = [429, 502, 503, 504].includes(status);
        this.#lastSend = retry ? "unavailable" : "rejected";
        // Remote: any 5xx stops close's wait, as a refused connection does (a healthy
        // receiver never answers 500). Loopback: retryable only.
        if (retry || (this.remote && status >= 500 && status < 600)) this.#unavailable += 1;
        const header = response.retryAfter;
        if (retry && header) {
          if (/^\d+$/.test(header)) {
            retryAfter = Number(header);
          } else {
            const at = Date.parse(header);
            retryAfter = Number.isNaN(at) ? 0 : Math.max(0, (at - Date.now()) / 1000);
          }
          if (status === 429) this.#busyRetryAfter = retryAfter;
          this.#retryDelay = Math.max(0.05, retryAfter);
          // Do not retry earlier than requested.
          if (retryAfter > 5) {
            // Delivery pauses until the requested time, holding the batch; the wait
            // is interruptible.
            this.#retryDelay = retryAfter;
            return false;
          }
        }
      } catch (error) {
        // An attempt close() abandoned was counted there; it says nothing new.
        if (this.#countedAtClose) return false;
        const code = (error as { code?: unknown } | null)?.code;
        const network = typeof code === "string" && !code.startsWith("HPE_");
        this.#transportResult(failureCategory(error), status);
        if (network || error instanceof Timeout) {
          // nomi is not reachable right now; delivery holds the batch.
          this.#lastSend = "unavailable";
          this.#unavailable += 1;
        }
      } finally {
        this.#attempt = null;
      }
      if (!retry || attempt === this.retries) break;
      this.count("retries");
      if (await this.#pause(Math.max(retryAfter, 0.05 * 2 ** attempt))) break;
    }
    return false;
  }

  /**
   * nomi answered 429 (its request slots are busy). During close, the batch is sent
   * again within the wait close already had for this attempt.
   */
  #noteBusy(): void {
    this.#busy += 1;
    this.#busyLast = true;
    this.#busyRetryAfter = 0;
    if (this.#closed && this.#waitingSince !== null && this.#attempt !== null) {
      this._closeBusy.refused += 1;
      // Never later than close would have waited for this attempt's answer.
      if (this.#busyResendBy === null) this.#busyResendBy = this._answerBy(this.#attempt, this.#waitingSince);
    }
  }

  /** Closing, after a 429: seconds to wait before sending again, or null when no resend fits. */
  #closeResendWait(): number | null {
    const remaining = (this.#busyResendBy ?? 0) - monotonic();
    for (const wait of [this.#busyRetryAfter, CLOSE_RESEND_BACKOFF]) {
      if (wait + CLOSE_RESEND_ANSWER <= remaining) return wait;
    }
    return null;
  }

  /** @internal One request with its retries, replaceable in tests. */
  _send(kind: SendKind, payload: Buffer): Promise<boolean> {
    return this.#send(kind, payload);
  }

  // Each event keeps its exact bytes, so its receipt matches a single send.
  static #batchBody(events: Buffer[]): Buffer {
    const parts: Buffer[] = [Buffer.from('{"version":1,"events":[')];
    events.forEach((event, index) => {
      if (index) parts.push(Buffer.from(","));
      parts.push(event);
    });
    parts.push(Buffer.from("]}"));
    return Buffer.concat(parts);
  }

  /** Take queued events for one delivery round, within batchSize and MAX_REQUEST_BYTES. */
  #nextBatch(): Item[] | null {
    let first: Item | undefined;
    if (this.#carry !== null) {
      first = this.#carry;
      this.#carry = null;
    } else {
      first = this.#queue.shift();
    }
    if (!first) return null;
    const items: Item[] = [first];
    let size = first[1].length;
    while (items.length < this.batchSize) {
      const item = this.#queue.shift();
      if (!item) break;
      if (size + item[1].length > MAX_REQUEST_BYTES) {
        this.#carry = item;
        break;
      }
      items.push(item);
      size += item[1].length;
    }
    return items;
  }

  #startWork(): void {
    if (this.#working || this.#stop) return;
    this.#working = true;
    // After the current turn of the event loop, so events queued together travel
    // together and nothing is sent from inside the application's call.
    this.#workDone = new Promise<void>((resolve) => {
      setImmediate(() => {
        (this.#durable ? this.#durable.work() : this.#work())
          .catch(() => this.count(this.#durable ? "journal_errors" : "callback_errors"))
          .finally(() => {
            this.#working = false;
            resolve();
            if (!this.#stop && (this.#queue.length || this.#carry || this.#durable?.hasUnsent())) this.#startWork();
          });
      }).unref();
    });
  }

  async #work(): Promise<void> {
    while (!this.#stop && !this.#busyGaveUp) {
      const items = this.#nextBatch();
      if (items === null) return;
      const spans = items.filter(([k]) => k === "traces").map(([, p]) => p);
      const events = items.filter(([k]) => k === "lifecycle").map(([, p]) => p);
      const framework = new Map<number, Buffer[]>();
      for (const [k, p, envelope] of items) {
        if (k === "framework") framework.set(envelope ?? 0, [...(framework.get(envelope ?? 0) ?? []), p]);
      }
      this.#sending = items.length;
      const results: Array<[number, boolean]> = [];
      if (spans.length) {
        results.push([spans.length, await this.#deliver("traces", encodeTraceRequest(SCOPE_NAME, VERSION, spans))]);
      }
      // A framework's spans go after the client's own (their parents, where a scope
      // is open) and before the events, one request per resource and scope.
      for (const [envelope, held] of framework) {
        const [resource, scope] = this.#envelopes[envelope] ?? [Buffer.alloc(0), Buffer.alloc(0)];
        results.push([held.length, await this.#deliver("traces", encodeResourceSpans(resource, scope, held))]);
      }
      if (events.length) results.push(...(await this.#deliverLifecycle(events)));
      if (!this.#countedAtClose) {
        for (const [count, ok] of results) this.count(ok ? "delivered" : "delivery_failed", count);
      }
      this.#sending = 0;
      this.#queuedBytes -= items.reduce((sum, [, p]) => sum + p.length, 0);
      this.#unfinished -= items.length;
    }
    // Stopped: whatever is still queued will not be sent, so it counts as lost.
    const leftover: Item[] = this.#carry !== null ? [this.#carry] : [];
    this.#carry = null;
    leftover.push(...this.#queue.splice(0));
    for (const [, payload] of leftover) {
      if (!this.#countedAtClose) this.count("delivery_failed");
      this.#queuedBytes -= payload.length;
      this.#unfinished -= 1;
    }
  }

  async #deliverLifecycle(events: Buffer[]): Promise<Array<[number, boolean]>> {
    if (events.length > 1 && this.#lifecycleBatch) {
      const ok = await this.#deliver("lifecycle_batch", Client.#batchBody(events));
      if (ok || this.#transport.last_delivery_http_status !== 404) return [[events.length, ok]];
      // Older receiver without the batch endpoint: send one at a time from now on.
      this.#lifecycleBatch = false;
    }
    const results: Array<[number, boolean]> = [];
    for (const event of events) results.push([1, await this.#deliver("lifecycle", event)]);
    return results;
  }

  /**
   * While nomi is unreachable (refused, timed out, or 429/502/503/504), hold this
   * batch and retry, backing off 0.5 s to 5 s. New events keep queuing within the
   * count and byte bounds; events that do not fit are dropped and counted as lost
   * when they arrive. The agent's code never waits on this.
   */
  async #deliver(kind: SendKind, payload: Buffer): Promise<boolean> {
    let delay = 0.5;
    // Close gave up on a batch nomi refused with 429: the rest of this round (spans
    // before events) is not sent either, so close holds no longer.
    if (this.#busyGaveUp) return false;
    try {
      for (;;) {
        if (await this._send(kind, payload)) return true;
        if (this.#lastSend !== "unavailable" || this.#stop) return false;
        if (await this.#pause(Math.max(delay, this.#retryDelay))) return false;
        delay = Math.min(5.0, delay * 2);
      }
    } finally {
      // A resend deadline belongs to the batch nomi refused.
      this.#busyResendBy = null;
    }
  }

  /** An unreferenced wait, ended early by `#wake()`. */
  #sleep(seconds: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#wakers.delete(done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, seconds) * 1000);
      timer.unref();
      this.#wakers.add(done);
    });
  }

  #wake(): void {
    for (const waker of [...this.#wakers]) waker();
  }

  /** Wait between attempts; true when stopped. Once closing, retry at once. */
  async #pause(seconds: number): Promise<boolean> {
    const end = monotonic() + seconds;
    for (;;) {
      if (this.#stop) return true;
      if (this.#closed && this.#busyLast && this.#busyResendBy !== null) {
        // Refused with 429 during close: again only inside close's wait.
        const wait = this.#closeResendWait();
        if (wait === null) {
          this.#busyGaveUp = true;
          this._closeBusy.given_up += 1;
          return true;
        }
        await this.#sleep(wait);
        if (this.#stop) return true;
        this._closeBusy.resent += 1;
        return false;
      }
      if (this.#closed) {
        // Closing: one short wait (so a refused attempt is not repeated in a tight
        // loop), then the next attempt.
        await this.#sleep(0.05);
        return this.#stop;
      }
      const remaining = end - monotonic();
      if (remaining <= 0) return false;
      await this.#sleep(remaining);
    }
  }

  /**
   * @internal One empty POST to `path` over this client's own transport, as a delivery
   * attempt would make it (the same connection reuse, timeout and TLS checks), for the
   * connection check. Rejects as an attempt fails; sends nothing else.
   */
  _probe(path: string): Promise<Reply> {
    return this.#post(path, Buffer.alloc(0), "application/json");
  }

  /** @internal Closes the connection kept for the next attempt, if any. */
  _dropKept(): void {
    this.#dropKept();
  }

  /** @internal The delivery timing this client uses (the tests and the wire-parity test). */
  _timing(): { remote: boolean; request_timeout: number; close_wait: number; reuse_idle: number } {
    return { remote: this.remote, request_timeout: this.requestTimeout, close_wait: this.#closeWait, reuse_idle: this.#reuseIdle };
  }

  /** @internal When close() stops waiting for `attempt` [start, bytes] to be answered. */
  _answerBy(attempt: [number, number], waitingSince: number): number {
    const [started, size] = attempt;
    const wait = this.#closeWait + (CLOSE_ANSWER_PER_MB * size) / 1_000_000;
    // Loopback: from close, or from the attempt if it starts later. Remote: from close
    // for every attempt, so one wait bounds the whole of close's hold.
    const since = this.remote ? waitingSince : Math.max(started, waitingSince);
    return Math.min(since + wait, started + this.requestTimeout);
  }

  /**
   * Wait for queued events to be sent, at most `timeout` seconds (0 to 300).
   * Resolves to whether the queue was emptied: true even when nomi refused what was
   * sent (see `diagnostics().lost_since_boot`), false when time ran out. Never rejects.
   */
  async flush(timeout = 5, options: { untilUnreachable?: boolean } = {}): Promise<boolean> {
    try {
      const untilUnreachable = options.untilUnreachable === true;
      const deadline = monotonic() + clampSeconds(timeout);
      const unreachable = this.#unavailable;
      const busy = this.#busy;
      const waitingSince = monotonic();
      if (this.#durable && this.#stop) return this.#durableFlushed();
      if (untilUnreachable) this.#waitingSince = waitingSince;
      if (untilUnreachable && this.#held() && this.#abandonedAtClose) {
        // An earlier close stopped waiting for nomi's answer: what it left is already lost.
        return false;
      }
      if (untilUnreachable && this.#held() && this.#lastResult === "timeout") {
        // The last attempt waited out its timeout: nomi accepts and never answers.
        // Another attempt would hold the agent's exit for a full request timeout.
        // Durable alike: close's wait is the one it has without a spool, never longer
        // (what is left stays on disk for the next process).
        return false;
      }
      while (this.#held()) {
        if (monotonic() >= deadline) {
          // Remote: close's own limit (1 s at exit for fromEnv) can end before its 1 s
          // wait does; the attempt in flight is just as unanswered.
          if (untilUnreachable && this.remote && this.#attempt !== null) this.#abandonedAtClose = true;
          return false;
        }
        // Unreachable, or a batch refused with 429 that no resend fits.
        if (untilUnreachable && (this.#busyGaveUp || this.#unavailable - unreachable > this.#busy - busy)) return false;
        // Refused with 429 only: delivery sends it again, within the wait close already
        // had for the refused attempt.
        const resendBy = untilUnreachable ? this.#busyResendBy : null;
        if (resendBy !== null && monotonic() >= resendBy) {
          if (this.#attempt !== null) {
            // Read what nomi sent while this process was not running before deciding.
            await new Promise<void>((resolve) => setImmediate(resolve));
            if (!this.#unfinished) break;
            if (this.#attempt === null && this.#busyResendBy === null) continue;
            if (this.#attempt !== null) this.#abandonedAtClose = true;
          }
          return false;
        }
        const attempt = this.#attempt;
        if (untilUnreachable && attempt !== null && monotonic() >= this._answerBy(attempt, waitingSince)) {
          // Timers run before the event loop reads sockets, so what nomi sent while
          // this process was not running (its answer, or that it is reading) has not
          // been read yet. Read it (one turn of the loop, no added wait) before deciding.
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (this.#attempt === attempt && monotonic() >= this._answerBy(attempt, waitingSince)) {
            // nomi has not answered this attempt in the time a healthy nomi needs.
            this.#abandonedAtClose = true;
            return false;
          }
          continue;
        }
        // A referenced timer: the process stays up while the caller waits on this.
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }
      // A batch refused with 429 that no resend fitted was given up, not emptied.
      if (untilUnreachable && this.#busyGaveUp) return false;
      return this.#durable ? this.#durableFlushed() : true;
    } catch {
      return false;
    }
  }

  /** Events not delivered yet: queued or being sent, or (durable) held by the spool. */
  #held(): number {
    return this.#durable ? this.#durable.journal.unfinished : this.#unfinished;
  }

  /** Durable: flushed means nothing is left and nothing was refused or lost (as Python's flush). */
  #durableFlushed(): boolean {
    const journal = this.#durable!.journal;
    return !(
      journal.unfinished ||
      journal.rejected ||
      journal.uncertain ||
      journal.partial ||
      journal.poisoned ||
      this.#counts.dropped ||
      this.#counts.callback_errors ||
      this.#counts.journal_errors
    );
  }


  /**
   * Deliver what is queued and stop, within `timeout` seconds (0 to 300, default 5).
   * Resolves to whether the queue was emptied before it stopped (what nomi refused
   * is counted in `diagnostics().lost_since_boot`, not here). Never rejects.
   *
   * It stops waiting as soon as one attempt made during close finds nomi
   * unreachable, at once when the last attempt already timed out, and when the
   * attempt in flight has gone unanswered longer than a healthy nomi needs for its
   * size; what is left counts as lost and is said in one `nomi:` line.
   */
  async close(timeout = 5): Promise<boolean> {
    try {
      const seconds = clampSeconds(timeout);
      this.#closed = true;
      this.#wake();
      const deadline = monotonic() + seconds;
      const flushed = await this.flush(seconds, { untilUnreachable: true });
      this.#stop = true;
      this.#wake();
      // Delivery still waiting on a nomi that never answers is not waited for; what
      // it holds counts as lost below.
      const hanging = this.#lastResult === "timeout" || this.#abandonedAtClose;
      if (this.#working && !hanging) {
        let timer: NodeJS.Timeout | undefined;
        const limit = new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, deadline - monotonic()) * 1000);
        });
        await Promise.race([this.#workDone, limit]);
        clearTimeout(timer);
      }
      if (this.#durable) return await this.#closeDurable(flushed, deadline);
      // Events still held by delivery that has not stopped yet are lost too, and
      // counted so (delivery counts none of them again).
      const held = this.#working ? this.#unfinished : 0;
      const sent = Math.min(this.#sending, held);
      if (held && !this.#countedAtClose) {
        this.#countedAtClose = true;
        this.count("delivery_failed", held);
      }
      // The attempt nomi did not answer is given up, so no socket outlives close.
      this.#request?.destroy();
      this.#dropKept();
      const lost = this.#lostTotal;
      let category = this.#transport.last_delivery_failure_category as string | null;
      const abandoned = this.#abandonedAtClose && held > 0;
      if (abandoned) category = "no answer within close's wait";
      // A status belongs to the last failure; without one, the last HTTP status seen
      // was a success and says nothing about the loss. The attempt close gave up on
      // had no answer, so no status is its.
      const status = category && !abandoned ? this.#transport.last_delivery_http_status : null;
      const tooLarge = this.#counts.dropped_too_large;
      const report = lost > this.#lostClosingReported;
      this.#lostClosingReported = lost;
      const spans = this.#spanFailures - this.#spanFailuresSaid;
      this.#spanFailuresSaid = this.#spanFailures;
      if (report) {
        const failure = `${category || "unknown"}${status ? `, HTTP ${status}` : ""}`;
        const reason =
          tooLarge && tooLarge >= lost
            ? `${tooLarge} too large to send`
            : tooLarge
              ? `${tooLarge} too large to send; last delivery failure: ${failure}`
              : `last failure: ${failure}`;
        const where = !sent
          ? "they are not in nomi"
          : sent >= lost
            ? "they were sent and nomi may or may not have stored them"
            : `the ${sent} in the attempt nomi did not answer may or may not be stored there, the other ${lost - sent} are not in nomi`;
        notice(
          `nomi: ${lost} events from this process were not delivered (${reason})` +
            `${spans ? `, and ${spans} exports of the framework's spans failed` : ""}; ${where}.`,
        );
      } else if (spans) {
        notice(SPANS_NOTICE(spans));
      }
      return flushed;
    } catch {
      return false;
    }
  }

  /**
   * Durable close: the attempt nomi did not answer is given up (its events stay in
   * the spool), the spool's writes finish within close's time, the spool is released,
   * and one `nomi:` line says what is kept on disk for the next process and what was
   * not kept at all.
   */
  async #closeDurable(flushed: boolean, deadline: number): Promise<boolean> {
    this.#request?.destroy();
    this.#dropKept();
    const journal = this.#durable!.journal;
    await journal.drained(Math.max(0, deadline - monotonic()));
    await journal.close();
    const kept = journal.kept;
    const lost = journal.unfinished - kept + this.#counts.not_retained;
    const category = this.#abandonedAtClose ? "no answer within close's wait" : (this.#transport.last_delivery_failure_category as string | null);
    const status = category && !this.#abandonedAtClose ? this.#transport.last_delivery_http_status : null;
    const failure = category ? `last failure: ${category}${status ? `, HTTP ${status}` : ""}` : "not sent before close";
    const parts: string[] = [];
    if (kept) {
      parts.push(
        `${kept} events from this process are kept in the durable spool (${failure}); ` +
          "they are sent when a process next starts with this spool",
      );
    }
    // Refused by nomi in this process: kept on disk for review, never sent again.
    const refused = journal.rejected + journal.uncertain - this.#refusedAtStart;
    if (refused) parts.push(`${refused} events from this process were refused by nomi (${failure}); they are kept in the spool for review and are not in nomi`);
    if (lost) {
      const why = journal.poisoned ? `the spool could not be written (${journal.poisonCode})` : "the spool was full, or an event was too large or came after close";
      parts.push(`${lost} events from this process were not kept (${why}); they are not in nomi`);
    }
    const spans = this.#spanFailures - this.#spanFailuresSaid;
    this.#spanFailuresSaid = this.#spanFailures;
    const line = parts.length ? `nomi: ${parts.join("; ")}${spans ? `; and ${spans} exports of the framework's spans failed` : ""}.` : "";
    if (line && `${kept}/${lost}/${refused}` !== this.#durableSaid) {
      this.#durableSaid = `${kept}/${lost}/${refused}`;
      notice(line);
    } else if (spans) {
      notice(SPANS_NOTICE(spans));
    }
    return flushed;
  }

  /**
   * A root scope's start metadata, naming the routes in this process whose telemetry
   * reaches nomi in batches after the fact (a framework's OpenTelemetry span
   * exporter). The start event arrives at once, so a run whose process ended before
   * the batches were sent can say model calls may be missing.
   */
  withBatched(meta: Metadata, mine: unknown): Metadata {
    if (mine) return meta;
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { sendsTo } = require("./otel-export") as typeof import("./otel-export");
      const routes = new Set(this.batchedRoutes);
      if (sendsTo(this)) routes.add("opentelemetry_spans");
      return routes.size ? { ...meta, batched_telemetry: [...routes].sort() } : meta;
    } catch {
      return meta;
    }
  }

  /**
   * A framework's span export to this nomi failed. Counted for the closing notice;
   * after close (a framework flushing its spans later), said once at that point.
   */
  spanExportFailed(): void {
    this.#spanFailures += 1;
    if (this.#closed && !this.#spanFailuresSaid) {
      this.#spanFailuresSaid = this.#spanFailures;
      notice(SPANS_NOTICE(1));
    }
  }

  /**
   * Declare that this producer is idle on purpose, and why.
   *
   * `reason` is a short label (at most 64 characters), such as "rate_limited",
   * "daily_quota" or "no_work"; `until` is an optional `Date` when the application
   * expects to resume. A declared fact: nomi shows the latest declaration beside the
   * time it last heard from this producer, and never infers idle (or hung) from
   * silence. Each call sends one event outside any run. Never blocks or throws.
   */
  idle(reason: string, until?: Date | null): boolean {
    try {
      const label = String(reason).split(/\s+/).filter(Boolean).join(" ").slice(0, 64);
      if (!label) return false;
      const declared: Metadata = { reason: label };
      if (until instanceof Date && !Number.isNaN(until.getTime())) declared.until = isoFromDate(until);
      // Its own trace, so a declaration is never part of an application run.
      return this.lifecycle("producer", hexId(16), hexId(8), "", { idle: declared, client_durable: this.#durable !== null });
    } catch {
      this.count("callback_errors");
      return false;
    }
  }

  /**
   * Manual, metadata-only observation: runs `fn` with a mutable object for the
   * scope's end metadata. The caller must allowlist metadata. `Observer.observe`
   * is the application-facing form.
   */
  observe<T>(name: string, metadata: Metadata | (() => Metadata) | null | undefined, fn: (data: Metadata) => T): T {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { observation } = require("./manual") as typeof import("./manual");
    return observation(this, name, metadata, fn);
  }

  /**
   * One operation with explicit ledger declarations (session, trigger, run context,
   * logical action, external IDs, relationships). Runs `fn` with the operation's
   * span ID; sync or async. The application's result and errors pass through
   * unchanged.
   */
  operation<T>(name: string, options: OperationOptions, fn: (span: string) => T): T {
    let frame: Frame | undefined;
    let finish: (error: boolean, cancelled: boolean) => void = () => undefined;
    try {
      const current = currentFrame();
      const mine = current && current.client === this ? current : undefined;
      let trace = mine ? mine.trace : hexId(16);
      let parent = mine ? mine.span : "";
      const adopted = mine ? otelContext.parent(mine.trace, mine.span) : otelContext.parent();
      if (adopted) [trace, parent] = adopted;
      const span = hexId(8);
      const start = now();
      const data: Metadata = { type: "manual", name };
      const declared: Array<[string, unknown]> = [
        ["run_context", options.runContext],
        ["logical_action", options.logicalAction],
        ["external_ids", options.externalIds],
        ["run_relationships", options.runRelationships],
        ["workflow_name", options.workflowName],
        ["trigger", options.trigger],
        ["session", options.session],
        ["agent_name", options.agentName],
      ];
      for (const [key, value] of declared) if (value !== null && value !== undefined) data[key] = value;
      if (options.actionRelationships?.length) data.action_relationships = [...options.actionRelationships];
      const meta = this.metadata(data);
      this.lifecycle("start", trace, span, parent, this.withBatched(meta, mine), start);
      frame = { client: this, trace, span, parent: current };
      finish = (error, cancelled) => {
        if (cancelled) this.lifecycle("cancelled", trace, span, parent, meta);
        this.completed(trace, span, parent, start, now(), meta, { error, success: !error });
      };
    } catch {
      this.count("callback_errors");
    }
    if (!frame) return fn("");
    const active = frame;
    return settle(
      () => state.scopes.run(active, () => otelContext.withScope(active.trace, active.span, () => fn(active.span))),
      () => finish(false, false),
      (error) => finish(true, isCancellation(error)),
    );
  }
}

function clampSeconds(value: unknown): number {
  return typeof value === "number" && value > 0 ? Math.min(value, 300) : 0;
}

/**
 * Run the application's function once and call exactly one of `onReturn`/`onThrow`
 * when it is over: at once for a plain value or a thrown error, or when a returned
 * promise settles. The value and the error pass through unchanged; a failure in the
 * callbacks themselves is swallowed.
 */
export function settle<T>(run: () => T, onReturn: (value: unknown) => void, onThrow: (error: unknown) => void): T {
  const guard = (callback: (x: unknown) => void, x: unknown) => {
    try {
      callback(x);
    } catch {
      // Telemetry never changes the application's result.
    }
  };
  let result: T;
  try {
    result = run();
  } catch (error) {
    guard(onThrow, error);
    throw error;
  }
  if (isThenable(result)) {
    return result.then(
      (value) => {
        guard(onReturn, value);
        return value;
      },
      (error) => {
        guard(onThrow, error);
        throw error;
      },
    ) as T;
  }
  guard(onReturn, result);
  return result;
}

/** A wire ID derived from a framework's own ID: the first `size` bytes of its SHA-256, as hex. */
export function wireId(value: string, size: number): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { createHash } = require("node:crypto") as typeof import("node:crypto");
  return createHash("sha256").update(value, "utf8").digest().subarray(0, size).toString("hex");
}
