/**
 * Metadata mapping for OpenAI Responses results; the port of the Python SDK's
 * `integrations/responses.py`.
 *
 * `responseMetadata` never reads output bodies; `responseText` does, and is only
 * called when the application opted in to content capture.
 */
import { count } from "./providers";

type Dict = Record<string, unknown>;
const get = (object: unknown, key: string): unknown =>
  object !== null && typeof object === "object" ? (object as Dict)[key] : undefined;

export function responseMetadata(response: unknown): Dict {
  const usage = get(response, "usage");
  const counts: Dict = {};
  for (const key of ["input_tokens", "output_tokens", "total_tokens"]) {
    const value = count(get(usage, key));
    if (value !== null) counts[key] = value;
  }
  for (const [group, category] of [
    ["input_tokens_details", "cached_tokens"],
    ["output_tokens_details", "reasoning_tokens"],
  ] as const) {
    const value = count(get(get(usage, group), category));
    if (value !== null) counts[group] = { [category]: value };
  }
  const result: Dict = {
    usage: counts,
    usage_state: usage !== null && usage !== undefined ? "reported" : "missing",
  };
  for (const [key, attr] of [
    ["returned_model", "model"],
    ["model", "model"],
    ["response_id", "id"],
    ["status", "status"],
  ] as const) {
    const value = get(response, attr);
    if (typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value)) result[key] = value;
  }
  return result;
}

/** Reply text from output_text, else from output message parts; null if absent. */
export function responseText(response: unknown): string | null {
  const text = get(response, "output_text");
  if (typeof text === "string") return text;
  const parts: string[] = [];
  const output = get(response, "output");
  for (const item of Array.isArray(output) ? output : []) {
    const content = get(item, "content");
    for (const part of Array.isArray(content) ? content : []) {
      const value = get(part, "text");
      if (typeof value === "string") parts.push(value);
    }
  }
  return parts.length ? parts.join("") : null;
}
