#!/usr/bin/env node
/**
 * The connection check: `npx nomi-check [--prefix NOMI] [--json]`.
 *
 * Reads the same environment an agent's `Observer.fromEnv` reads ({prefix}_ENDPOINT,
 * {prefix}_TOKEN_FILE, {prefix}_ALLOW_INSECURE_HTTP, {prefix}_SPOOL_DIR,
 * {prefix}_SOURCE, ...), through the SDK's own parsing, builds the client the agent
 * would get, and sends a few requests to the receiver's check route
 * (`POST /inspector/v1/check`) over that client's own transport: the same TLS stack and
 * CA store (Node's roots plus `NODE_EXTRA_CA_CERTS`), the same timeouts and connection
 * reuse. It reports what it saw, as facts; it stores no run and no event, sends nothing
 * else, and never prints the write token or anything made from it.
 *
 * Exit code 0 only when an event would be accepted: nomi was reached, the token was
 * accepted and, over https, the certificate was trusted. 1 otherwise, 2 for a usage
 * error. The Python SDK's `python -m nomi.check` gives the same keys and JSON shape
 * (test/check.test.mjs compares them).
 */
import * as fs from "node:fs";
import * as path from "node:path";

import { CLOSE_ANSWER_PER_MB, Client, failureCategory, isTimeout, monotonic } from "./client";
import { deliveryKind, parseEndpoint, REFUSED } from "./endpoint";
import { spoolFolderFacts } from "./journal";
import { deliverySettings, environment } from "./observer";
import { VERSION } from "./version";

/** Requests sent when the first is answered "accepted"; none starts after DEADLINE s. */
export const REQUESTS = 5;
export const DEADLINE = 4.0;
export const CHECK_PATH = "/inspector/v1/check";
export const CA_VARIABLE = "NODE_EXTRA_CA_CERTS";
export const CERTIFICATE_NOTE =
  "the certificate was not trusted; the proxy and its certificate are yours to fix; " +
  "for a private certificate authority, Node reads " +
  CA_VARIABLE;
const NOT_CHECKED = "the check route answers without touching storage, so whether the receiver has room is not known";
/** The order of the keys, in plain lines and in JSON (both SDKs). */
export const KEYS = [
  "sdk", "prefix", "setup", "endpoint", "kind", "remote_setting", "insecure_http",
  "token_file", "reached", "token", "certificate", "ca_variable", "round_trip_ms",
  "request_timeout_s", "close_wait_s", "connection_reuse", "durable",
  "durable_folder", "source", "receiver_storage", "exit_code",
] as const;

type Fact = { state: string | null; [field: string]: unknown };
export type Facts = Record<Exclude<(typeof KEYS)[number], "exit_code">, Fact> & { exit_code: number };

// Node's certificate error codes, by the class the check names (the Python check maps
// OpenSSL's verify codes to the same classes).
const ISSUER = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN", "DEPTH_ZERO_SELF_SIGNED_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "CERT_UNTRUSTED", "CERT_REJECTED",
]);
const HOSTNAME = new Set(["ERR_TLS_CERT_ALTNAME_INVALID", "HOSTNAME_MISMATCH"]);

function blank(): Facts {
  // Every key's fact before anything is known. Each has every field it can have, so
  // the JSON shape never depends on the case.
  const unknown = "not attempted";
  return {
    sdk: { state: "typescript", version: VERSION },
    prefix: { state: null },
    setup: { state: "unknown", reason: unknown },
    endpoint: { state: "not_set", value: null, reason: null },
    kind: { state: "unknown", reason: unknown },
    remote_setting: { state: "not_set", value: null },
    insecure_http: { state: "unknown", reason: unknown },
    token_file: { state: "not_set", path: null, mode: null, reason: null },
    reached: { state: "unknown", error: null, http_status: null, detail: unknown },
    token: { state: "unknown", http_status: null, reason: unknown },
    certificate: { state: "unknown", error: null, detail: unknown, note: null },
    ca_variable: { state: "not_set", name: CA_VARIABLE, value: null },
    round_trip_ms: { state: "unknown", min: null, median: null, max: null, answered: 0, sent: 0, reason: unknown },
    request_timeout_s: { state: "unknown", value: null },
    close_wait_s: { state: "unknown", value: null, per_mb: null },
    connection_reuse: { state: "unknown", idle_s: null },
    durable: { state: "off", reason: null },
    durable_folder: { state: "not_set", path: null, owner: null, mode: null, writable: null, reason: null },
    source: { state: "not_set", value: null },
    receiver_storage: { state: "not_checked", reason: NOT_CHECKED },
    exit_code: 1,
  };
}

function mode(value: number): string {
  return (value & 0o7777).toString(8).padStart(4, "0");
}

function accessible(file: string, flags: number): boolean {
  try {
    fs.accessSync(file, flags);
    return true;
  } catch {
    return false;
  }
}

/**
 * What the check reports about a spool folder, read without creating, locking or
 * writing anything, by the rules this SDK's spool applies when it opens one
 * (journal.ts spoolFolderFacts: absolute, not a symbolic link, made with its parent
 * already there, owned by this user with mode 0700, writable, not the Python SDK's,
 * not held by a running process). The Python check's nomi.journal.folder_facts.
 */
export function folderFacts(directory: string): Fact {
  return { path: directory, ...spoolFolderFacts(directory) };
}

function tokenFile(facts: Facts, file: string): void {
  // Whether the token file can be read as fromEnv reads it. Never its content.
  Object.assign(facts.token_file, { state: "readable", path: file });
  try {
    facts.token_file.mode = mode(fs.statSync(file).mode);
    fs.readFileSync(file, "utf8").trim();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") Object.assign(facts.token_file, { state: "missing", reason: "no such file" });
    else Object.assign(facts.token_file, { state: "unreadable", reason: String(code ?? "error") });
  }
}

function certificateError(code: string): string {
  if (HOSTNAME.has(code)) return "hostname_mismatch";
  if (code === "CERT_HAS_EXPIRED") return "expired";
  if (code === "CERT_NOT_YET_VALID") return "not_yet_valid";
  if (ISSUER.has(code)) return "untrusted_issuer";
  return "verify_failed";
}

function failure(facts: Facts, error: unknown, scheme: string): void {
  // A request that failed: which class, as facts.
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  const sdk = failureCategory(error);
  let kind: string;
  if (sdk === "tls_error" && !/^ERR_SSL_|^ERR_TLS_(?!CERT_ALTNAME)/.test(code)) {
    kind = "tls";
    Object.assign(facts.certificate, {
      state: "not_trusted",
      error: certificateError(code),
      detail: code,
      note: CERTIFICATE_NOTE,
    });
  } else if (sdk === "tls_error" || code === "EPROTO") {
    kind = "tls";
    Object.assign(facts.certificate, { state: "unknown", error: "handshake_failed", detail: code || "error" });
  } else if (code === "ECONNREFUSED") {
    kind = "refused";
  } else if (isTimeout(error) || code === "ETIMEDOUT") {
    kind = "timeout";
  } else if (code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "EAI_FAIL") {
    kind = "dns";
  } else if (code === "ECONNRESET" || code === "EPIPE") {
    kind = "reset";
  } else if (code && !code.startsWith("HPE_")) {
    kind = "network";
  } else {
    kind = "invalid_response";
  }
  const name = code || (isTimeout(error) ? "timeout" : (error as Error | null)?.constructor?.name ?? "error");
  Object.assign(facts.reached, { state: "no", error: kind, http_status: null, detail: `${name} (delivery category ${sdk})` });
  if (scheme === "https" && kind !== "tls") {
    Object.assign(facts.certificate, { state: "unknown", error: null, detail: "no TLS handshake completed: " + kind });
  }
  Object.assign(facts.token, { state: "unknown", http_status: null, reason: "nomi not reached: " + kind });
}

function answer(facts: Facts, status: number, body: Buffer): boolean {
  // An HTTP answer, as facts. True when it was the receiver's "accepted".
  const { reached, token } = facts;
  if (status === 200) {
    let accepted = false;
    try {
      const parsed = JSON.parse(body.toString("utf8")) as unknown;
      accepted = JSON.stringify(parsed) === '{"accepted":true}';
    } catch {
      accepted = false;
    }
    if (accepted) {
      Object.assign(reached, { state: "yes", error: null, http_status: 200, detail: null });
      Object.assign(token, { state: "accepted", http_status: 200, reason: null });
      return true;
    }
    Object.assign(reached, { state: "no", error: "unexpected_answer", http_status: 200, detail: "HTTP 200 without the check route's answer" });
    Object.assign(token, { state: "unknown", http_status: null, reason: "the answer was not nomi's" });
  } else if (status === 401) {
    Object.assign(reached, { state: "yes", error: null, http_status: 401, detail: null });
    Object.assign(token, { state: "rejected", http_status: 401, reason: "the receiver did not accept this write token" });
  } else if (status === 403) {
    Object.assign(reached, { state: "yes", error: null, http_status: 403, detail: null });
    Object.assign(token, {
      state: "unknown",
      http_status: 403,
      reason:
        "host_rejected: the receiver refuses a Host it does not accept " +
        "(or any Origin, which the check never sends) before it reads the token",
    });
  } else if (status === 404) {
    Object.assign(reached, {
      state: "no",
      error: "http_status",
      http_status: 404,
      detail: "nothing answers " + CHECK_PATH + " here: a proxy that does not forward it, or a nomi older than the check",
    });
    Object.assign(token, { state: "unknown", http_status: null, reason: "nomi not reached: HTTP 404" });
  } else {
    Object.assign(reached, { state: "no", error: "http_status", http_status: status, detail: null });
    Object.assign(token, { state: "unknown", http_status: null, reason: `nomi not reached: HTTP ${status}` });
  }
  return false;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

async function probe(facts: Facts, client: Client): Promise<void> {
  // Up to REQUESTS checks over the client's own transport: a new connection per
  // request for loopback, the kept one for a remote endpoint, as its deliveries would.
  const times: number[] = [];
  let sent = 0;
  const started = monotonic();
  while (sent < REQUESTS && monotonic() - started < DEADLINE) {
    sent += 1;
    const begun = monotonic();
    let reply;
    try {
      reply = await client._probe(CHECK_PATH);
    } catch (error) {
      failure(facts, error, client.scheme);
      break;
    }
    times.push((monotonic() - begun) * 1000);
    if (client.scheme === "https") Object.assign(facts.certificate, { state: "trusted", error: null, detail: null, note: null });
    if (!answer(facts, reply.status, reply.body)) break;
  }
  client._dropKept();
  Object.assign(facts.round_trip_ms, { answered: times.length, sent });
  if (times.length) {
    Object.assign(facts.round_trip_ms, {
      state: "measured",
      min: round1(Math.min(...times)),
      median: round1(median(times)),
      max: round1(Math.max(...times)),
      reason: null,
    });
  } else {
    facts.round_trip_ms.reason = "no answer";
  }
}

function errorType(error: unknown): string {
  return (error as { constructor?: { name?: string } } | null)?.constructor?.name || "Error";
}

/** The facts, in KEYS order. */
export async function check(prefix = "NOMI", credential = "nomi-write-token", env: NodeJS.ProcessEnv = process.env): Promise<Facts> {
  const facts = blank();
  facts.prefix.state = prefix;
  const names = environment(prefix, credential, env);
  if (env[CA_VARIABLE]) Object.assign(facts.ca_variable, { state: "set", value: env[CA_VARIABLE] });
  const remote = env[prefix + "_REMOTE"];
  if (remote) Object.assign(facts.remote_setting, { state: "set", value: remote });
  const endpoint = names.endpoint;
  if (endpoint) {
    Object.assign(facts.endpoint, { state: "set", value: endpoint });
    let target = null;
    let kind: string | null = null;
    try {
      // The endpoint module's decision, with {prefix}_REMOTE as fromEnv reads it (only
      // "1" applies; another value is reported as set and does nothing).
      kind = deliveryKind(endpoint, { remote: names.remote, allowInsecureHttp: names.allowInsecureHttp });
      target = parseEndpoint(endpoint, names.allowInsecureHttp);
    } catch {
      Object.assign(facts.endpoint, { state: "refused", reason: REFUSED });
    }
    if (target) {
      Object.assign(facts.kind, { state: kind, reason: null });
      Object.assign(facts.insecure_http, { state: target.insecure ? "yes" : "no", reason: null });
      if (target.scheme === "http") Object.assign(facts.certificate, { state: "not_applicable", detail: "plain http" });
    }
  } else {
    facts.endpoint.reason = prefix + "_ENDPOINT is not set";
  }
  if (names.tokenFile) tokenFile(facts, names.tokenFile);
  else facts.token_file.reason = `set ${prefix}_TOKEN_FILE or load credential '${credential}'`;
  if (names.source) Object.assign(facts.source, { state: "set", value: names.source });
  if (names.spoolDir) {
    Object.assign(facts.durable_folder, folderFacts(names.spoolDir));
    Object.assign(facts.durable, {
      state: names.source ? "on" : "off",
      reason: names.source ? null : prefix + "_SPOOL_DIR is set without " + prefix + "_SOURCE",
    });
  } else {
    facts.durable.reason = prefix + "_SPOOL_DIR is not set";
  }

  const notes: string[] = [];
  let client: Client | null = null;
  try {
    const found = deliverySettings(prefix, "dev", credential, {}, notes, env);
    if (found) {
      const [url, token, settings] = found;
      // The agent's client, without its durable spool: the check opens, locks and
      // writes nothing there.
      delete settings.delivery;
      delete settings.spoolDirectory;
      delete settings.source;
      try {
        client = new Client(url, token, "nomi-check", settings);
      } catch (error) {
        if ((error as Error).message === "invalid write token") {
          Object.assign(facts.token_file, { state: "not_a_write_token", reason: "its content is not a nomi write token's form" });
        }
        notes.push("setup failed: " + errorType(error));
      }
    }
  } catch (error) {
    notes.push("setup failed: " + errorType(error));
  }
  // A note that is no failure leaves the setup ok, as fromEnv does.
  if (!client) {
    Object.assign(facts.setup, { state: "failed", reason: notes.join("; ") || "unknown" });
    facts.reached.detail = "not attempted: setup failed";
    facts.token.reason = "not attempted: setup failed";
    facts.round_trip_ms.reason = "not attempted: setup failed";
    return facts;
  }
  Object.assign(facts.setup, { state: "ok", reason: null });
  try {
    const timing = client._timing();
    facts.kind.state = timing.remote ? "remote" : "loopback";
    Object.assign(facts.request_timeout_s, { state: "set", value: timing.request_timeout });
    Object.assign(facts.close_wait_s, { state: "set", value: timing.close_wait, per_mb: CLOSE_ANSWER_PER_MB });
    if (timing.reuse_idle) Object.assign(facts.connection_reuse, { state: "kept_while_idle", idle_s: timing.reuse_idle });
    else Object.assign(facts.connection_reuse, { state: "new_per_request", idle_s: null });
    await probe(facts, client);
  } finally {
    await client.close(0);
  }
  const accepted =
    facts.reached.state === "yes" &&
    facts.token.state === "accepted" &&
    (client.scheme !== "https" || facts.certificate.state === "trusted");
  facts.exit_code = accepted ? 0 : 1;
  return facts;
}

function text(value: unknown): string {
  if (value === true) return "yes";
  if (value === false) return "no";
  return String(value);
}

const BARE = new Set(["value", "reason", "detail", "note"]);
// Values Python writes as floats (1.0, 0.25): written the same way here.
const FLOATS = new Set(["min", "median", "max", "value", "per_mb", "idle_s"]);

function fieldText(key: string, name: string, value: unknown): string {
  if (typeof value === "number" && FLOATS.has(name) && key !== "exit_code" && Number.isInteger(value)) {
    return value.toFixed(1);
  }
  return text(value);
}

/**
 * Plain `key: state (field value; ...)` lines, in KEYS order. Fields that are null
 * are left out; value, reason, detail and note are written without their name.
 */
export function lines(facts: Facts): string[] {
  const out: string[] = [];
  for (const key of KEYS) {
    const fact = facts[key];
    if (typeof fact !== "object" || fact === null) {
      out.push(`${key}: ${text(fact)}`);
      continue;
    }
    const extras: string[] = [];
    for (const [name, value] of Object.entries(fact)) {
      if (name === "state" || value === null || value === undefined) continue;
      const shown = fieldText(key, name, value);
      extras.push(BARE.has(name) ? shown : `${name} ${shown}`);
    }
    out.push(`${key}: ${text(fact.state)}` + (extras.length ? ` (${extras.join("; ")})` : ""));
  }
  return out;
}

/** JSON as Python's json.dumps writes it for the same facts (floats keep ".0"). */
export function json(facts: Facts): string {
  const body = JSON.stringify(Object.fromEntries(KEYS.map((key) => [key, facts[key]])), (name, value) =>
    typeof value === "number" && FLOATS.has(name) && Number.isInteger(value) ? `__float__${value}` : value,
  );
  return body.replace(/"__float__(-?\d+)"/g, "$1.0");
}

const USAGE =
  "usage: npx nomi-check [--prefix PREFIX] [--json]\n\n" +
  "Check the connection to nomi with the agent's own settings and transport. Stores\n" +
  "nothing; never prints the write token.\n\n" +
  "  --prefix PREFIX  setting name prefix (default NOMI)\n" +
  "  --json           one JSON object instead of lines\n";

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let prefix = "NOMI";
  let asJson = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--json") asJson = true;
    else if (arg === "--prefix" && i + 1 < argv.length) prefix = argv[++i]!;
    else if (arg.startsWith("--prefix=")) prefix = arg.slice("--prefix=".length);
    else if (arg === "-h" || arg === "--help") {
      process.stdout.write(USAGE);
      return 0;
    } else {
      process.stderr.write(USAGE + `\nnomi-check: unrecognized argument: ${arg}\n`);
      return 2;
    }
  }
  // The client unreferences its sockets and timers so it never holds an agent's
  // process open; the check's own process is held open until it has its answer.
  const hold = setInterval(() => undefined, 1000);
  let facts: Facts;
  try {
    facts = await check(prefix);
  } finally {
    clearInterval(hold);
  }
  process.stdout.write((asJson ? json(facts) : lines(facts).join("\n")) + "\n");
  return facts.exit_code;
}

if (require.main === module) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`nomi-check: ${errorType(error)}\n`);
      process.exitCode = 1;
    },
  );
}
