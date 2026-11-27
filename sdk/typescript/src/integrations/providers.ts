/**
 * Provider-neutral model-call facts, plus readers for common response shapes; the
 * port of the Python SDK's `integrations/providers.py`.
 *
 * Readers take an already-returned, non-streaming response object and return the
 * arguments for `ModelCall.finish()`; they never call a provider and never iterate a
 * stream. Each reads only well-known properties and returns what it finds.
 */
import { encoded } from "../content";

const IDENTIFIER = /^[A-Za-z0-9_.:-]{1,160}$/;

// Accepted usage names, mapped to the canonical counters nomi stores.
const USAGE: Record<string, [string] | [string, string]> = {
  input_tokens: ["input_tokens"],
  prompt_tokens: ["input_tokens"],
  output_tokens: ["output_tokens"],
  completion_tokens: ["output_tokens"],
  total_tokens: ["total_tokens"],
  cached_input_tokens: ["input_tokens_details", "cached_tokens"],
  cache_read_input_tokens: ["input_tokens_details", "cached_tokens"],
  reasoning_tokens: ["output_tokens_details", "reasoning_tokens"],
  // Ollama's native /api/chat counters.
  prompt_eval_count: ["input_tokens"],
  eval_count: ["output_tokens"],
};

type Dict = Record<string, unknown>;

function isObject(value: unknown): value is Dict {
  return value !== null && typeof value === "object";
}

/**
 * The names in a usage object that are not token counters nomi reads (up to 16),
 * so an unread name is said, never silently ignored.
 */
export function usageKeysNotRead(usage: unknown): string[] {
  if (!isObject(usage) || Array.isArray(usage)) return [];
  return Object.keys(usage)
    .filter((k) => !Object.prototype.hasOwnProperty.call(USAGE, k))
    .map((k) => k.slice(0, 64))
    .sort()
    .slice(0, 16);
}

/** A token count: a nonnegative whole number; anything else is unknown. */
export function count(value: unknown): number | bigint | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value === "bigint") return value >= 0n && value < 2n ** 63n ? value : null;
  return null;
}

/** Canonical usage from an object using OpenAI, Anthropic or plain counter names. */
export function usageCounts(usage: unknown): Dict {
  const counts: Dict = {};
  if (!isObject(usage)) return counts;
  for (const [name, value] of Object.entries(usage)) {
    const target = Object.prototype.hasOwnProperty.call(USAGE, name) ? USAGE[name] : undefined;
    const n = count(value);
    if (target === undefined || n === null) continue;
    if (target.length === 1) {
      counts[target[0]] = n;
    } else {
      const group = (counts[target[0]] ??= {}) as Dict;
      group[target[1]] = n;
    }
  }
  return counts;
}

export function identifier(value: unknown): string | null {
  return typeof value === "string" && IDENTIFIER.test(value) ? value : null;
}

function attr(object: unknown, ...path: string[]): unknown {
  let at: unknown = object;
  for (const name of path) {
    if (!isObject(at)) return null;
    at = at[name];
    if (at === null || at === undefined) return null;
  }
  return at;
}

export const ATTEMPTS_NOT_REPORTED = "retries by the provider client are not reported on this route";

/**
 * Who an OpenAI-format client sent its request to. The OpenAI client format is used
 * for many servers (Ollama, vLLM, LiteLLM, ...), so the provider is "openai" only
 * when the request went to api.openai.com. Otherwise the provider is left unknown
 * and the endpoint it went to (host and port only) is recorded.
 */
export function openaiClientEndpoint(baseUrl: unknown): { provider?: string; provider_endpoint?: string } {
  try {
    const parts = new URL(String(baseUrl));
    const host = parts.hostname;
    if (!host) return {};
    if (host === "api.openai.com") return { provider: "openai" };
    return { provider_endpoint: (parts.port ? `${host}:${parts.port}` : host).slice(0, 160) };
  } catch {
    return {};
  }
}

/**
 * Attempts the provider client made for one call, or null when it does not say.
 *
 * The official JavaScript clients (`@anthropic-ai/sdk`, `openai`) send
 * `x-stainless-retry-count` on every request, but neither an API error nor a
 * `.withResponse()` result keeps the request, so the count cannot be read without
 * patching the client. It is read here only from a value that does carry its
 * request headers (`value.request.headers`), which the official clients do not.
 */
export function clientAttempts(value: unknown): number | null {
  try {
    const headers = attr(value, "request", "headers");
    let n: unknown = null;
    if (isObject(headers)) {
      n = typeof (headers as { get?: unknown }).get === "function"
        ? (headers as { get(name: string): unknown }).get("x-stainless-retry-count")
        : headers["x-stainless-retry-count"];
    }
    return typeof n === "string" && /^\d+$/.test(n) ? Number(n) + 1 : null;
  } catch {
    return null;
  }
}

/** Put the call's attempts on a model call's metadata, or say they are not reported. */
export function recordAttempts(data: Dict, value: unknown): void {
  const n = clientAttempts(value);
  if (n) {
    delete data.provider_attempts_unavailable;
    data.provider_attempts = n;
    data.provider_attempts_basis = "client_retry_count_header";
  } else if (!("provider_attempts" in data)) {
    data.provider_attempts_unavailable = ATTEMPTS_NOT_REPORTED;
  }
}

function isRawResponse(value: unknown): boolean {
  return isObject(value) && typeof value.status === "number" && isObject(value.headers) && typeof value.json === "function" && typeof value.text === "function";
}

/**
 * What kind of result a provider call returned:
 * - `body`: a parsed reply (the result itself, or `.data` of a `.withResponse()` result);
 * - `stream`: a stream the application reads after the call returned;
 * - `raw`: an unread HTTP response (`.asResponse()`), whose body nomi must not consume.
 */
export function resultKind(result: unknown): { kind: "body"; body: unknown } | { kind: "stream" } | { kind: "raw" } {
  let body = result;
  if (isObject(result) && "data" in result && isRawResponse(result.response)) body = result.data;
  if (isRawResponse(body)) return { kind: "raw" };
  if (isObject(body) && (typeof body[Symbol.asyncIterator as unknown as string] === "function" || typeof body.getReader === "function")) {
    return { kind: "stream" };
  }
  return { kind: "body", body };
}

// As Python's json.dumps(value, default=str): spaced separators, ASCII only.
function json(value: unknown): string {
  try {
    return encoded(value, true);
  } catch {
    return encoded(String(value));
  }
}

export interface FinishFacts {
  output?: unknown;
  reasoning?: unknown;
  usage?: unknown;
  returnedModel?: unknown;
  responseId?: unknown;
  status?: unknown;
}

function present(usage: Dict): Dict {
  return Object.fromEntries(Object.entries(usage).filter(([, v]) => v !== null && v !== undefined));
}

/** Anthropic Messages: text blocks as output; tool_use blocks as name+input JSON. */
export function anthropicResult(response: unknown): FinishFacts {
  const parts: string[] = [];
  const content = attr(response, "content");
  for (const block of Array.isArray(content) ? content : []) {
    const kind = attr(block, "type");
    if (kind === "text" && typeof attr(block, "text") === "string") {
      parts.push(attr(block, "text") as string);
    } else if (kind === "tool_use") {
      parts.push(`{"tool_use": ${json(attr(block, "name"))}, "input": ${json(attr(block, "input"))}}`);
    }
  }
  const usage: Dict = {};
  for (const name of ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]) {
    usage[name] = attr(response, "usage", name);
  }
  return {
    output: parts.length ? parts.join("\n") : null,
    usage: present(usage),
    returnedModel: attr(response, "model"),
    responseId: attr(response, "id"),
    status: attr(response, "stop_reason"),
  };
}

/** OpenAI-style Chat Completions: first choice's content and tool call names. */
export function chatCompletionResult(response: unknown): FinishFacts {
  const choices = attr(response, "choices");
  const choice = Array.isArray(choices) ? choices[0] : null;
  const message = attr(choice, "message");
  const parts: string[] = [];
  const content = attr(message, "content");
  if (typeof content === "string") parts.push(content);
  const calls = attr(message, "tool_calls");
  for (const call of Array.isArray(calls) ? calls : []) {
    parts.push(`{"tool_call": ${json(attr(call, "function", "name"))}, "arguments": ${json(attr(call, "function", "arguments"))}}`);
  }
  const usage: Dict = {
    prompt_tokens: attr(response, "usage", "prompt_tokens"),
    completion_tokens: attr(response, "usage", "completion_tokens"),
    total_tokens: attr(response, "usage", "total_tokens"),
    cached_input_tokens: attr(response, "usage", "prompt_tokens_details", "cached_tokens"),
    reasoning_tokens: attr(response, "usage", "completion_tokens_details", "reasoning_tokens"),
  };
  // Reasoning text as OpenAI-compatible servers return it beside the reply: Ollama
  // names it "reasoning", vLLM and DeepSeek "reasoning_content". Absent: null.
  let reasoning = attr(message, "reasoning");
  if (typeof reasoning !== "string") reasoning = attr(message, "reasoning_content");
  return {
    output: parts.length ? parts.join("\n") : null,
    reasoning: typeof reasoning === "string" && reasoning ? reasoning : null,
    usage: present(usage),
    returnedModel: attr(response, "model"),
    responseId: attr(response, "id"),
    status: attr(choice, "finish_reason"),
  };
}
