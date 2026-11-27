/**
 * Claude Agent SDK adapter (`@anthropic-ai/claude-agent-sdk`): tool calls from the
 * developer's process. The counterpart of the Python SDK's
 * `integrations/claude_agent_sdk.py`.
 *
 * The SDK starts the Claude Code program as a separate process. Model calls happen
 * there and are recorded from that program's own OpenTelemetry export, which the
 * receiver reads (mapping `claude-code/1`); the application switches it on in the
 * environment the program starts with. Each model call and the turn's prompt come
 * from Claude Code's log events (`api_request`, `user_prompt`,
 * `assistant_response`), with its spans joined to them by request ID when they
 * arrive. This adapter records what only the developer's process sees:
 *
 *     const options = instrument(observer, { ...the application's query() options });
 *     for await (const message of query({ prompt, options })) ...
 *
 * `instrument` returns a copy of the options, using only what the options interface
 * offers (`hooks`, `env`, `mcpServers`):
 *
 * - nomi's `PreToolUse`, `PostToolUse`, `PostToolUseFailure` and `PostToolBatch`
 *   hooks are added after the application's own; none of the application's hooks is
 *   replaced or reordered. Each records and returns `{}`. (`PostToolBatch` ends the
 *   step of a call Claude Code refused before any tool ran, for which neither post
 *   hook fires; the Python adapter has no such hook and leaves that step with a
 *   start and no end.)
 * - `env` (the program's environment) carries the open nomi scope as `TRACEPARENT`,
 *   read when the SDK starts the program, so the program's spans and log events join
 *   the scope's run; the run identity (project, agent, root commits) and the
 *   application's `CLAUDE_CODE_MAX_OUTPUT_TOKENS` as resource attributes; what
 *   switches on the program's own export to this nomi (`withExport`: telemetry, the
 *   OTLP traces exporter, this nomi's receiver and write token), so model calls are
 *   recorded with nothing set at launch; and, with the program exporting its traces
 *   to this nomi, `OTEL_LOGS_EXPORTER=otlp`, with content capture on also
 *   `OTEL_LOG_USER_PROMPTS=1` and `OTEL_LOG_ASSISTANT_RESPONSES=1`, and
 *   `CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS=500`.
 *   A value the application set is never replaced, and nothing is switched on when
 *   the program's telemetry is off or goes to another endpoint.
 *
 * The environment. In this SDK `options.env` replaces the program's environment; it
 * is not merged over the inherited one (Python merges). So:
 *
 * - An application that set `env`: its `env` is the program's whole environment and
 *   the only place settings are read from; nomi's additions are added to a copy.
 * - An application that set no `env`: the program would inherit `process.env`. The
 *   returned options have an `env` that is `process.env` as it is when the SDK reads
 *   it, plus nomi's additions, less what the SDK itself removes from an inherited
 *   environment (its three `CLAUDE_CODE_QUESTION_*` / `..._AGENT_PROGRESS_SUMMARIES`
 *   switches, and an inherited `TRACEPARENT` when an OpenTelemetry span is current).
 *
 * `env` on the returned options is read each time the SDK (or a spread) reads it, so
 * options built once outside any scope work for every `query()`: pass the returned
 * object, or spread it inside the scope of the unit of work.
 *
 * In-process SDK MCP tools. Hooks alone give a tool call's name, arguments, result,
 * error text and tool-use ID. The tool's code location and the nesting of nomi calls
 * made inside the tool need the handler, and the SDK offers no interface to reach a
 * server's handlers after `createSdkMcpServer` (they sit in private fields). So the
 * application passes its tool definitions through `observeTool` where it defines
 * them:
 *
 *     const lookup = observeTool(observer, tool("lookup_order", "...", shape, handler));
 *
 * It returns a copy of the definition whose handler calls the application's handler
 * once, unchanged, inside the tool call's nomi scope (found by the tool-use ID the
 * SDK passes in the call's `_meta`). The code location is where `observeTool` was
 * called: JavaScript gives no file and line for a function value. A tool not passed
 * through `observeTool` is still recorded from the hooks, with
 * `code_location_unavailable`.
 *
 * Recorded as observed facts, per tool call: name, arguments, result, error text,
 * the tool-use ID (basis `hook`), the MCP server, the subagent's ID and type when a
 * subagent made the call, and the location above. Model calls are left to Claude
 * Code's export, so each is counted once; the receiver shows a tool call both report
 * as one step. Decisions, issues, results, effects and logical actions stay the
 * application's to declare.
 *
 * Every hook and wrapper is guarded: it only records, returns nothing that changes
 * the agent's behaviour, and never throws into the agent.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { now, wireId, type Client, type Metadata } from "../client";
import { location } from "../code";
import { support, untested, type Bounds, type Support } from "../compatibility";
import { capturedText } from "../content";
import { sameReceiver } from "../endpoint";
import { onLoopback, type Receiver } from "../otel-export";
import * as otelContext from "../otel-context";
import { currentFrame, state, type Frame } from "../state";

export const FRAMEWORK = "claude-agent-sdk/1";
const PACKAGE = "@anthropic-ai/claude-agent-sdk";

/** Inclusive lower bound, exclusive upper bound, by release number. */
export const CLAUDE_AGENT_SDK_RANGES: Record<string, Bounds> = { [PACKAGE]: [[0, 3, 327], [0, 3, 332]] };
/** Combinations the adapter's tests have run against (2026-11-23), with the Claude Code program each brings. */
export const CLAUDE_AGENT_SDK_TESTED = [
  { [PACKAGE]: "0.3.327", "claude-code": "2.1.327" },
  { [PACKAGE]: "0.3.330", "claude-code": "2.1.330" },
  { [PACKAGE]: "0.3.331", "claude-code": "2.1.331" },
];

/** Tool calls still open (for example a run the app abandoned). Oldest are dropped. */
export const MAX_OPEN_CALLS = 4096;
export const TOOL_CODE_UNAVAILABLE = "tool is not an in-process SDK MCP tool";
export const TOOL_NOT_PASSED = "in-process SDK MCP tool was not passed through observeTool()";
/** Why a tool call Claude Code resolved without running a tool has no result: recorded as `rejected_by_framework`. */
export const DENIED = "Claude Code did not run the tool: the call was refused (permission rules or mode, canUseTool, or a hook)";
const TOOL_USE_META = "claudecode/toolUseId";
// Claude Code's output cap setting, passed to its spans as a resource attribute so the
// receiver can put it on each model call (no span or hook carries the cap).
export const CAP_SETTING = "CLAUDE_CODE_MAX_OUTPUT_TOKENS";
export const CAP_ATTRIBUTE = "agent_inspector.claude_code.max_output_tokens";
export const PROMPTS = "OTEL_LOG_USER_PROMPTS";
export const REPLIES = "OTEL_LOG_ASSISTANT_RESPONSES";
export const LOGS_EXPORTER = "OTEL_LOGS_EXPORTER";
export const SHUTDOWN_TIMEOUT = "CLAUDE_CODE_OTEL_SHUTDOWN_TIMEOUT_MS";
const RESOURCE = "OTEL_RESOURCE_ATTRIBUTES";
// What the SDK deletes from an inherited environment (no `options.env`) unless the
// application asked for the feature, which it then sets itself.
const SDK_REMOVES = ["CLAUDE_CODE_QUESTION_EXTENDED", "CLAUDE_CODE_QUESTION_OPTIONAL_DESCRIPTIONS", "CLAUDE_CODE_AGENT_PROGRESS_SUMMARIES"];

type Env = Record<string, string | undefined>;
type Dict = Record<string, unknown>;

// The few shapes read from the framework; it is never imported here.
/** A hook callback as the SDK calls it. */
export type HookCallback = (input: any, toolUseID: string | undefined, options: any) => Promise<any>;
export interface HookMatcher {
  matcher?: string;
  hooks: HookCallback[];
}
/** The parts of the `query()` options this adapter reads and replaces; every other option passes through as given. */
export interface QueryOptions {
  hooks?: Partial<Record<string, HookMatcher[]>>;
  env?: Env;
  mcpServers?: Record<string, unknown>;
}
/** A tool definition as `tool()` returns it. */
export interface ToolDefinition {
  name: string;
  handler: (args: any, extra: any) => Promise<any>;
}

export interface ClaudeAgentSdkSupport extends Support {
  live_provider_verified: false;
  note: string;
}

function isObject(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** The installed package's `package.json`, as the application resolves it; the package is not loaded. */
function installedPackage(): Dict | null {
  const bases = [process.cwd(), process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : undefined, __dirname];
  for (const base of bases) {
    if (!base) continue;
    try {
      const resolver = createRequire(path.join(base, "noop.js"));
      for (const dir of resolver.resolve.paths(PACKAGE) ?? []) {
        const file = path.join(dir, PACKAGE, "package.json");
        if (!fs.existsSync(file)) continue;
        const found: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
        if (isObject(found) && typeof found.version === "string") return found;
      }
    } catch {
      // try the next place
    }
  }
  return null;
}

/**
 * Whether the installed `@anthropic-ai/claude-agent-sdk` is inside the tested range,
 * with the Claude Code program it brings ("claude-code (included)"). `installed`
 * may be passed to check versions already known.
 */
export function claudeAgentSdkSupport(installed?: Record<string, string | null>): ClaudeAgentSdkSupport {
  let versions = installed;
  if (!versions) {
    const found = installedPackage();
    versions = {
      [PACKAGE]: found ? (found.version as string) : null,
      "claude-code (included)": found && typeof found.claudeCodeVersion === "string" ? found.claudeCodeVersion : null,
    };
  }
  const report = support(CLAUDE_AGENT_SDK_RANGES, CLAUDE_AGENT_SDK_TESTED, versions);
  return {
    ...report,
    installed: { ...report.installed, "claude-code (included)": versions["claude-code (included)"] ?? null },
    live_provider_verified: false,
    note:
      "Model calls come from the Claude Code program's own log events, with its spans joined by ID, both switched on in " +
      "the environment the program starts with; a pathToClaudeCodeExecutable naming another Claude Code build is not covered by this check.",
  };
}

let checked: ClaudeAgentSdkSupport | null = null;

/** @internal Forget the support report (tests). */
export function _resetSupport(report: ClaudeAgentSdkSupport | null = null): void {
  checked = report;
}

function ident(value: unknown, size = 160): string | null {
  return typeof value === "string" && value ? value.slice(0, size) : null;
}

function textLimit(client: Client): number {
  const budget = Math.max(256, Math.floor(client.maxEventBytes / 2) - 512);
  return Math.max(64, Math.min(4096, Math.floor(budget / 8)) - 400);
}

/** Arguments, results and error messages: content capture only, bounded and redacted. */
function content(client: Client, data: Metadata, key: string, value: unknown): void {
  if (client.captureContent && value !== null && value !== undefined) data[key] = capturedText(value, textLimit(client));
}

/** An MCP tool response as text when it is all text blocks, else as given. */
function result(response: unknown): unknown {
  if (Array.isArray(response) && response.length && response.every((b) => isObject(b) && b.type === "text" && typeof b.text === "string")) {
    return response.map((b) => (b as { text: string }).text).join("\n");
  }
  return response;
}

/** The configured MCP server whose `mcp__<server>__` prefix `name` has (the longest, if several match), or null. */
function serverOf(name: string, servers: Iterable<string>): string | null {
  let best: string | null = null;
  for (const s of servers) {
    if (name.startsWith(`mcp__${s}__`) && name.length > s.length + 7 && (best === null || s.length > best.length)) best = s;
  }
  return best;
}

function shortName(name: string, server: string | null): string {
  const prefix = server ? `mcp__${server}__` : null;
  return prefix && name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : name;
}

/** The code root locations are made relative to: NOMI_CODE_ROOT, else the git checkout holding the working directory, else the working directory. */
function codeRoot(): string | null {
  try {
    const explicit = process.env.NOMI_CODE_ROOT;
    if (explicit) return fs.realpathSync(explicit);
    const here = fs.realpathSync(process.cwd());
    for (let dir = here; ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, ".git"))) return dir;
      if (path.dirname(dir) === dir) return here;
    }
  } catch {
    return null;
  }
}

interface OpenCall {
  trace: string;
  span: string;
  parent: string;
  start: string;
  data: Metadata;
  /** The tool runs in this process (an SDK MCP server's). */
  sdk: boolean;
}

/** Records Claude Agent SDK tool calls for one nomi client. */
export class ClaudeAgentRecorder {
  readonly client: Client;
  readonly pid = process.pid;
  /** Names of the MCP servers in the options instrumented, and those that run in this process. */
  readonly servers = new Set<string>();
  readonly sdkServers = new Set<string>();
  readonly calls = new Map<string, OpenCall>();
  #root: string | null | undefined;

  constructor(client: Client) {
    this.client = client;
  }

  get root(): string | null {
    if (this.#root === undefined) this.#root = codeRoot();
    return this.#root;
  }

  /** Run telemetry-only work; a failure is counted and goes no further. */
  guard(work: (client: Client) => void): void {
    const client = this.client;
    if (process.pid !== this.pid) return;
    try {
      work(client);
    } catch {
      try {
        client.count("callback_errors");
      } catch {
        // counted or not, nothing reaches the agent
      }
    }
  }

  readonly preToolUse: HookCallback = async (input, toolUseID) => {
    this.guard((c) => {
      const data: Dict = isObject(input) ? input : {};
      const callId = ident(toolUseID || data.tool_use_id, 128);
      if (callId === null) return;
      const qualified = String(data.tool_name || "tool");
      const provenance = isObject(data.mcp_server) ? data.mcp_server : null;
      const server = ident(provenance?.name, 128) ?? serverOf(qualified, this.servers);
      const record: Metadata = {
        type: "function",
        name: shortName(qualified, server).slice(0, 128),
        tool_qualified_name: qualified.slice(0, 160),
        tool_call_id: callId,
        tool_call_id_basis: "hook",
      };
      if (server) record.mcp_server = server;
      const subagent = ident(data.agent_id, 128);
      if (subagent) record.subagent_id = subagent;
      const subagentType = ident(data.agent_type, 128);
      if (subagentType) record.subagent_type = subagentType;
      content(c, record, "input", data.tool_input);
      const current = currentFrame();
      let trace: string;
      let parent: string;
      if (current && current.client === c) {
        trace = current.trace;
        parent = current.span;
      } else {
        // No nomi scope open: one run per prompt of the session.
        trace = wireId(`${String(data.session_id)}:${String(data.prompt_id)}`, 16);
        parent = "";
      }
      const sdk = provenance?.source === "sdk" || (server !== null && this.sdkServers.has(server));
      const call: OpenCall = { trace, span: wireId("claude-tool:" + callId, 8), parent, start: now(), data: record, sdk };
      this.calls.set(callId, call);
      if (this.calls.size > MAX_OPEN_CALLS) {
        const oldest = this.calls.keys().next().value;
        if (oldest !== undefined) this.calls.delete(oldest);
        c.count("dropped");
      }
      c.lifecycle("start", trace, call.span, parent, c.metadata(record, FRAMEWORK), call.start);
    });
    return {};
  };

  #end(c: Client, callId: unknown, update: Metadata, failed: boolean, cancelled: boolean): void {
    const call = typeof callId === "string" ? this.calls.get(callId) : undefined;
    if (!call) return;
    this.calls.delete(callId as string);
    const data = call.data;
    // A call that never reached its handler keeps no location from an earlier attempt.
    if ("rejected_by_framework" in update) delete data.code_location;
    Object.assign(data, update);
    if (!("code_location" in data) && !("code_location_unavailable" in data)) {
      data.code_location_unavailable = call.sdk ? TOOL_NOT_PASSED : TOOL_CODE_UNAVAILABLE;
    }
    const meta = c.metadata(data, FRAMEWORK);
    if (cancelled) c.lifecycle("cancelled", call.trace, call.span, call.parent, meta);
    c.completed(call.trace, call.span, call.parent, call.start, now(), meta, { error: failed, success: !failed && !cancelled });
  }

  readonly postToolUse: HookCallback = async (input, toolUseID) => {
    this.guard((c) => {
      const data: Dict = isObject(input) ? input : {};
      const update: Metadata = {};
      content(c, update, "output", result(data.tool_response));
      this.#end(c, toolUseID || data.tool_use_id, update, false, false);
    });
    return {};
  };

  /**
   * After each batch of tool calls. A call still open here got `PreToolUse` and
   * neither post hook: Claude Code resolved it without running a tool (its permission
   * rules or mode, `canUseTool`, or a hook refused it). Its step ends here, failed,
   * saying the framework rejected it, with Claude Code's answer to the model as the
   * message.
   */
  readonly postToolBatch: HookCallback = async (input) => {
    this.guard((c) => {
      const data: Dict = isObject(input) ? input : {};
      if (!Array.isArray(data.tool_calls)) return;
      for (const item of data.tool_calls) {
        if (!isObject(item) || typeof item.tool_use_id !== "string" || !this.calls.has(item.tool_use_id)) continue;
        const update: Metadata = { rejected_by_framework: DENIED, code_location_unavailable: DENIED };
        if (c.captureContent) {
          const error: Metadata = { type: "tool_call_rejected" };
          const said = result(item.tool_response);
          if (typeof said === "string" && said) error.message = capturedText(said, textLimit(c));
          update.error = error;
        }
        this.#end(c, item.tool_use_id, update, true, false);
      }
    });
    return {};
  };

  readonly postToolUseFailure: HookCallback = async (input, toolUseID) => {
    this.guard((c) => {
      const data: Dict = isObject(input) ? input : {};
      const update: Metadata = {};
      if (c.captureContent && typeof data.error === "string") {
        update.error = { type: "tool_error", message: capturedText(data.error, textLimit(c)) };
      }
      this.#end(c, toolUseID || data.tool_use_id, update, true, data.is_interrupt === true);
    });
    return {};
  };
}

const recorders = new WeakMap<Client, ClaudeAgentRecorder>();

function recorderFor(client: Client): ClaudeAgentRecorder {
  let recorder = recorders.get(client);
  if (!recorder) {
    recorder = new ClaudeAgentRecorder(client);
    recorders.set(client, recorder);
  }
  return recorder;
}

/** An Observer gives its client; a nomi client gives itself. */
function clientOf(target: unknown): Client | null {
  if (!isObject(target)) return null;
  if ("client" in target && "notes" in target) return (target.client as Client | null) ?? null;
  return typeof target.lifecycle === "function" && typeof target.metadata === "function" ? (target as unknown as Client) : null;
}

// -- the program's environment ---------------------------------------------------------

/** `env` plus the output cap setting as a resource attribute for Claude Code's spans, beside the app's own; unchanged without a valid setting. */
export function withCap(env: Env): Env {
  const cap = env[CAP_SETTING];
  if (typeof cap !== "string" || !/^[0-9]+$/.test(cap) || !(Number(cap) > 0)) return env;
  const kept = (env[RESOURCE] ?? "").split(",").filter((p) => p.trim() && !p.trim().startsWith(CAP_ATTRIBUTE + "="));
  return { ...env, [RESOURCE]: [...kept, `${CAP_ATTRIBUTE}=${Number(cap)}`].join(",") };
}

/**
 * True when an OTLP endpoint is this nomi's receiver (loopback, same port; for a
 * client sending to another host, its own scheme, host and port); a per-signal URL
 * must name the signal's path, the shared one none.
 */
function toHome(url: string | undefined, signalPath: string, client: Receiver): boolean {
  try {
    const u = new URL(url || "");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    const port = u.port ? Number(u.port) : 80;
    const where = u.pathname.replace(/\/+$/, "");
    if (!(signalPath ? ["", signalPath] : [""]).includes(where)) return false;
    if (!onLoopback(client)) return sameReceiver(client as Required<Receiver>, url);
    return u.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(host) && port === client.port && (signalPath ? ["", signalPath] : [""]).includes(where);
  } catch {
    return false;
  }
}

/** True when Claude Code started with `env` would send its traces to `client`'s nomi. */
export function exportsTo(client: Receiver, env: Env): boolean {
  try {
    const own = env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
    return own ? toHome(own, "/v1/traces", client) : toHome(env.OTEL_EXPORTER_OTLP_ENDPOINT, "", client);
  } catch {
    return false;
  }
}

/** What Claude Code needs at launch to export to an OTLP receiver, beside the endpoint and the header. */
export const EXPORT_SETTINGS: Readonly<Record<string, string>> = {
  CLAUDE_CODE_ENABLE_TELEMETRY: "1",
  CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: "1",
  OTEL_TRACES_EXPORTER: "otlp",
  OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
};
const ENDPOINT = "OTEL_EXPORTER_OTLP_ENDPOINT";
const TRACES_ENDPOINT = "OTEL_EXPORTER_OTLP_TRACES_ENDPOINT";
const HEADERS = "OTEL_EXPORTER_OTLP_HEADERS";
const SHOWN = "Authorization=Bearer <nomi write token>";

/** `env` as `console.log` and `JSON.stringify` show it: the write token left out. Its own keys and values, as the program gets them, are unchanged. */
function tokenNotShown(env: Env): Env {
  const shown = (): Env => ({ ...env, [HEADERS]: SHOWN });
  Object.defineProperty(env, Symbol.for("nodejs.util.inspect.custom"), { value: shown, enumerable: false });
  Object.defineProperty(env, "toJSON", { value: shown, enumerable: false });
  return env;
}

/**
 * `env` plus what switches on Claude Code's own export to this nomi: telemetry and
 * its beta tracing, the OTLP traces exporter over HTTP protobuf, this nomi's receiver
 * as the endpoint, and the write token the client already holds as the header (with
 * a literal space: Claude Code does not decode `%20`). The token is only ever in the
 * environment handed to the program; nothing is written or logged.
 *
 * A value the application set is kept. Nothing is switched on when its settings
 * would then not export to this nomi: telemetry it turned off, an endpoint that is
 * another receiver, another protocol, another traces exporter, or headers of its own
 * beside no endpoint (they would be sent here, and nomi's token cannot be added
 * without replacing them).
 */
export function withExport(env: Env, client: Client): Env {
  const unset = (key: string): boolean => env[key] === undefined || env[key] === "";
  const telemetry = env.CLAUDE_CODE_ENABLE_TELEMETRY;
  if (!unset("CLAUDE_CODE_ENABLE_TELEMETRY") && telemetry !== "1" && telemetry !== "true") return env;
  if (!unset("OTEL_TRACES_EXPORTER") && env.OTEL_TRACES_EXPORTER !== "otlp") return env;
  for (const key of ["OTEL_EXPORTER_OTLP_PROTOCOL", "OTEL_EXPORTER_OTLP_TRACES_PROTOCOL"]) {
    if (!unset(key) && env[key] !== "http/protobuf") return env;
  }
  const ownEndpoint = !unset(ENDPOINT) || !unset(TRACES_ENDPOINT);
  if (ownEndpoint && !exportsTo(client, env)) return env;
  if (!ownEndpoint && !unset(HEADERS)) return env;
  const out: Env = { ...env };
  for (const [key, value] of Object.entries(EXPORT_SETTINGS)) if (unset(key)) out[key] = value;
  if (!ownEndpoint) {
    const host = client.host.includes(":") ? `[${client.host}]` : client.host;
    out[ENDPOINT] = `${client.scheme}://${host}:${client.port}`;
  }
  if (unset(HEADERS)) {
    out[HEADERS] = "Authorization=Bearer " + client.token;
    return tokenNotShown(out);
  }
  return out;
}

/**
 * `env` plus the Claude Code log settings a run is built from, when the program
 * sends its telemetry to this nomi: OTLP logs (each model call and the turn's
 * prompt come from Claude Code's log events), with content capture on the prompt and
 * reply text settings, and a bound on the program's wait for its exporters. A value
 * the app set is never replaced. Nothing is switched on when the program's telemetry
 * is off or its logs go elsewhere, so no event reaches another endpoint through nomi.
 */
export function withContent(env: Env, client: Client): Env {
  const telemetry = env.CLAUDE_CODE_ENABLE_TELEMETRY;
  if (telemetry !== "1" && telemetry !== "true") return env;
  const shared = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  const ours = (signal: "traces" | "logs"): boolean => {
    const own = env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_ENDPOINT`];
    const protocol = env[`OTEL_EXPORTER_OTLP_${signal.toUpperCase()}_PROTOCOL`] || env.OTEL_EXPORTER_OTLP_PROTOCOL;
    const home = own ? toHome(own, `/v1/${signal}`, client) : toHome(shared, "", client);
    return home && (protocol === undefined || protocol === "" || protocol === "http/protobuf");
  };
  if (!ours("traces")) return env;
  // Claude Code exports in batches; a turn whose process ends first loses them.
  client.batchedRoutes.add("claude_code");
  const out: Env = { ...env };
  // Claude Code waits up to 2 s at the end of every query() for its exporters; a
  // receiver that accepts and never answers would cost that much a turn.
  if (env[SHUTDOWN_TIMEOUT] === undefined) out[SHUTDOWN_TIMEOUT] = "500";
  const exporter = env[LOGS_EXPORTER];
  const unset = exporter === undefined || exporter === "";
  const logs = ours("logs");
  if (unset && logs) out[LOGS_EXPORTER] = "otlp";
  else if (!unset && exporter !== "none" && !logs) return env; // the app's logs go elsewhere; prompts and replies would follow them
  if (!client.captureContent) return out; // model calls and prompt IDs only: Claude Code redacts the text
  const final = out[LOGS_EXPORTER];
  const replies = final !== undefined && final !== "" && final !== "none";
  if (env[PROMPTS] === undefined) out[PROMPTS] = "1";
  if (replies && env[REPLIES] === undefined) out[REPLIES] = "1";
  return out;
}

/**
 * `env` plus the run identity (project, agent, root commits) as resource attributes,
 * so Claude Code's own spans say whose run they belong to even outside a nomi scope.
 * Values the app set itself are kept, under either spelling (`nomi.agent` or the
 * earlier `agent_inspector.agent`); ours replace only ours.
 */
export function withIdentity(env: Env, identity: Client["identity"] | null | undefined): Env {
  if (!identity) return env;
  const values: Record<string, unknown> = {
    "agent_inspector.agent": identity.agent,
    "agent_inspector.agent_basis": identity.agent_basis,
  };
  if (identity.project) values["agent_inspector.project"] = identity.project;
  const roots = isObject(identity.repository) ? identity.repository.root_commits : null;
  if (Array.isArray(roots) && roots.length) values["agent_inspector.root_commits"] = roots.join(";");
  const pairs = (env[RESOURCE] ?? "").split(",").filter((p) => p.trim());
  const own = new Set(pairs.map((p) => p.split("=", 1)[0]!.trim()));
  for (const key of [...own]) if (key.startsWith("nomi.")) own.add("agent_inspector." + key.slice("nomi.".length));
  if (own.has("agent_inspector.agent")) own.add("agent_inspector.agent_basis"); // the basis describes the app's agent, not ours
  const added = Object.entries(values)
    .filter(([key, value]) => value && !own.has(key))
    .map(([key, value]) => `${key}=${String(value)}`);
  return added.length ? { ...env, [RESOURCE]: [...pairs, ...added].join(",") } : env;
}

/** Everything but the trace: computed from the program's environment as the app left it. */
function settings(base: Env, client: Client): Env {
  try {
    const env = withContent(withExport(withIdentity(withCap({ ...base }), client.identity), client), client);
    return env[HEADERS] === "Authorization=Bearer " + client.token ? tokenNotShown(env) : env;
  } catch {
    try {
      client.count("callback_errors");
    } catch {
      // nothing reaches the agent
    }
    return { ...base };
  }
}

/** The inherited environment as the SDK would pass it on with no `options.env`. */
function inherited(): Env {
  const env: Env = { ...process.env };
  for (const key of Object.keys(env)) if (SDK_REMOVES.includes(key.toUpperCase())) delete env[key];
  return env;
}

/**
 * The trace for the program. With a nomi scope of this client open and no
 * OpenTelemetry span current, the scope goes in as TRACEPARENT. With an
 * OpenTelemetry span current the SDK passes that one itself, as without nomi (a nomi
 * scope bridged to OpenTelemetry is that span). An inherited TRACEPARENT is left for
 * the SDK to treat as it does with no `env`.
 */
function traced(env: Env, client: Client, fromProcess: boolean): Env {
  try {
    const span = otelContext.foreign();
    const current = currentFrame();
    if (current && current.client === client && !span) {
      const { TRACESTATE: _tracestate, ...rest } = env;
      return { ...rest, TRACEPARENT: `00-${current.trace}-${current.span}-01` };
    }
    if (fromProcess && span) {
      // With no `env` the SDK replaces an inherited trace by the current span's; it
      // keeps one named in `env`, so the inherited one is left out here.
      const { TRACEPARENT: _traceparent, TRACESTATE: _tracestate, ...rest } = env;
      return rest;
    }
  } catch {
    // the environment without a trace is still right
  }
  return env;
}

/**
 * Return a copy of `options` that reports tool calls to an Observer (or client).
 *
 * The app's hooks stay first and unchanged; nomi's are added after them. A disabled
 * Observer returns `options` unchanged. When the installed
 * `@anthropic-ai/claude-agent-sdk` is outside the tested range it also returns
 * `options` unchanged and says so once (the agent runs as usual); `strict: true`
 * throws instead. Apart from `strict`, it never throws.
 */
export function instrument<T extends object>(target: unknown, options: T, settingsFor: { strict?: boolean } = {}): T {
  let client: Client | null = null;
  try {
    client = clientOf(target);
  } catch {
    client = null;
  }
  if (client === null) return options;
  let found: ClaudeAgentSdkSupport;
  try {
    found = checked ?? (checked = claudeAgentSdkSupport());
  } catch {
    return options;
  }
  if (!found.supported) {
    untested("Claude Agent SDK", found, target as { notes?: unknown }, {
      strict: settingsFor.strict,
      check: "claudeAgentSdkSupport() in runnomi-sdk/integrations/claude-agent-sdk",
    });
    return options;
  }
  try {
    const active = client;
    const given: QueryOptions = (options ?? {}) as QueryOptions;
    const recorder = recorderFor(active);
    const hooks: Record<string, HookMatcher[]> = {};
    for (const [event, matchers] of Object.entries(given.hooks ?? {})) hooks[event] = [...(matchers ?? [])];
    for (const [event, callback] of [
      ["PreToolUse", recorder.preToolUse],
      ["PostToolUse", recorder.postToolUse],
      ["PostToolUseFailure", recorder.postToolUseFailure],
      ["PostToolBatch", recorder.postToolBatch],
    ] as const) {
      (hooks[event] ??= []).push({ hooks: [callback] });
    }
    if (isObject(given.mcpServers)) {
      for (const [name, config] of Object.entries(given.mcpServers)) {
        if (!name) continue;
        recorder.servers.add(name);
        if (isObject(config) && config.type === "sdk") recorder.sdkServers.add(name);
      }
    }
    const appEnv = isObject(given.env) ? (given.env as Env) : null;
    // With the app's own `env`, read once, here; with none, `process.env` is read
    // when the SDK reads `env`, as it would read it itself. Computed here in both
    // cases, so a root scope opened before the first query() knows the program's
    // telemetry arrives in batches.
    const fixed = settings(appEnv ?? inherited(), active);
    const tracedByApp = appEnv !== null && "TRACEPARENT" in appEnv;
    const out = { ...given, hooks } as QueryOptions;
    Object.defineProperty(out, "env", {
      enumerable: true,
      configurable: true,
      get(): Env {
        try {
          const base = appEnv !== null ? fixed : settings(inherited(), active);
          const env = tracedByApp ? { ...base } : traced({ ...base }, active, appEnv === null);
          return env[HEADERS] === "Authorization=Bearer " + active.token ? tokenNotShown(env) : env;
        } catch {
          return appEnv !== null ? appEnv : { ...process.env };
        }
      },
      set(value: Env) {
        Object.defineProperty(out, "env", { value, enumerable: true, configurable: true, writable: true });
      },
    });
    return out as T;
  } catch {
    try {
      client.count("callback_errors");
    } catch {
      // nothing reaches the agent
    }
    return options;
  }
}

/**
 * Return a copy of an in-process SDK MCP tool definition (what `tool()` returns)
 * whose handler runs the application's handler, once and unchanged, inside the tool
 * call's nomi scope: a nomi call made in the tool (`observer.tool(...)` around an
 * HTTP attempt) nests under the tool's step, and the step carries the code location
 * of this call. Call it where the tool is defined. A disabled Observer returns the
 * definition unchanged. Never throws.
 */
export function observeTool<T extends ToolDefinition>(target: unknown, definition: T): T {
  try {
    const client = clientOf(target);
    if (client === null || !isObject(definition) || typeof definition.handler !== "function") return definition;
    const recorder = recorderFor(client);
    const original = definition.handler;
    const where = location(recorder.root, observeTool);
    const named = typeof original.name === "string" && original.name ? original.name.slice(0, 128) : null;
    const handler = function (this: unknown, args: unknown, extra: unknown): Promise<unknown> {
      let frame: Frame | null = null;
      recorder.guard(() => {
        const meta = isObject(extra) && isObject(extra._meta) ? extra._meta : null;
        const callId = meta ? meta[TOOL_USE_META] : null;
        const call = typeof callId === "string" ? recorder.calls.get(callId) : undefined;
        if (!call) return;
        if (where && "location" in where) call.data.code_location = named ? { ...where.location, function: named } : where.location;
        else if (where) call.data.code_location_unavailable = where.unavailable;
        frame = { client, trace: call.trace, span: call.span, parent: currentFrame() };
      });
      const run = () => original.call(this, args, extra);
      return frame ? state.scopes.run(frame, run) : run();
    };
    return { ...definition, handler };
  } catch {
    return definition;
  }
}
