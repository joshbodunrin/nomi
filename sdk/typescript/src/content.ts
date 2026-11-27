/**
 * Content limits and credential masking; the TypeScript port of the Python SDK's
 * `content.py`. Per-field budgets preserve small siblings; no arbitrary object
 * stringification.
 *
 * Lengths are counted the way Python counts them, so both SDKs cut the same text at
 * the same place: characters are Unicode code points (not UTF-16 units), and encoded
 * sizes are those of ASCII-only JSON (`json.dumps(..., ensure_ascii=True)`).
 */

export type Json = null | boolean | number | bigint | string | Json[] | { [key: string]: Json | undefined };
export type Info = Record<string, unknown>;

// Best-effort masking of common credential shapes; not a secret detector. The same
// alternatives, in the same order, as content.py. JavaScript has no inline (?i:...)
// group on Node 22, so the case-insensitive parts are spelled out letter by letter.
function anyCase(word: string): string {
  return word.replace(/[a-z]/g, (c) => `[${c}${c.toUpperCase()}]`);
}
const KEYWORDS = ["api[_-]?key", "access[_-]?token", "secret", "password", "passwd"].map(anyCase).join("|");
const SECRETS = new RegExp(
  "-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----" +
    "|\\bsk-[A-Za-z0-9_-]{16,}" +
    "|\\bgh[pousr]_[A-Za-z0-9]{30,}" +
    "|\\bxox[abprs]-[A-Za-z0-9-]{10,}" +
    "|\\bAKIA[0-9A-Z]{16}\\b" +
    "|\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}" +
    `|(?:\\b${anyCase("bearer")}\\s+)[A-Za-z0-9._~+/=-]{16,}` +
    `|(?:(?<![A-Za-z0-9])(?:${KEYWORDS})["']?\\s*[:=]\\s*["']?)[^\\s"',;]{8,}`,
  "gs",
);
const OWN_PREFIX = ["-----", "sk-", "gh", "xox", "AKIA", "eyJ"];
const KEPT_PREFIX = /^(bearer\s+|[^:=]*[:=]\s*["']?)/is;

/** `[text, count]` with credential-shaped substrings replaced by `[redacted]`. */
export function redact(text: string): [string, number] {
  let count = 0;
  const masked = text.replace(SECRETS, (value) => {
    count += 1;
    // Keep a key=/bearer prefix so the reader still knows what was removed.
    const prefix = OWN_PREFIX.some((p) => value.startsWith(p)) ? null : KEPT_PREFIX.exec(value);
    return (prefix ? prefix[0] : "") + "[redacted]";
  });
  return [masked, count];
}

/** Redact every string in a bounded JSON-like structure; `[value, count]`. */
export function redactStructure<T>(value: T): [T, number] {
  let total = 0;
  const walk = (item: unknown): unknown => {
    if (typeof item === "string") {
      const [text, n] = redact(item);
      total += n;
      return text;
    }
    if (Array.isArray(item)) return item.map(walk);
    if (isPlain(item)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(item)) out[k] = walk(v);
      return out;
    }
    return item;
  };
  return [walk(value) as T, total];
}

export function isPlain(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const SURROGATE = /[\ud800-\udfff]/;

/** Length in Unicode code points, as Python's `len(str)`. */
export function pyLen(text: string): number {
  if (!SURROGATE.test(text)) return text.length;
  let n = 0;
  for (const _ of text) n += 1;
  return n;
}

/** `text[start:end]` by code points, as Python slices a str; negative indexes allowed. */
export function pySlice(text: string, start?: number, end?: number): string {
  if (!SURROGATE.test(text)) return text.slice(start, end);
  return Array.from(text).slice(start, end).join("");
}

function asciiString(text: string): string {
  // JSON.stringify escapes quotes, backslashes, controls and lone surrogates; the
  // rest above ASCII is escaped here, as Python's ensure_ascii does.
  return JSON.stringify(text).replace(/[\u0080-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));
}

/**
 * Compact ASCII-only JSON, as Python's
 * `json.dumps(value, separators=(",", ":"), ensure_ascii=True, allow_nan=False)`.
 * Throws for anything that is not plain JSON data (class instances, functions,
 * NaN, Infinity): application objects are never stringified. An `undefined`
 * property is left out; `undefined` in an array is `null`. `spaced` uses Python's
 * default separators (", " and ": ").
 */
export function encoded(value: unknown, spaced = false): string {
  const comma = spaced ? ", " : ",";
  const colon = spaced ? ": " : ":";
  const seen = new Set<object>();
  const write = (item: unknown, depth: number): string => {
    if (depth > 512) throw new RangeError("structure too deep");
    if (item === null || item === undefined) return "null";
    switch (typeof item) {
      case "string":
        return asciiString(item);
      case "boolean":
        return item ? "true" : "false";
      case "bigint":
        return item.toString();
      case "number":
        if (!Number.isFinite(item)) throw new TypeError("number is not finite");
        return Number.isInteger(item) && Math.abs(item) >= 1e21 ? BigInt(item).toString() : String(item);
      case "object":
        break;
      default:
        throw new TypeError("value is not JSON data");
    }
    const object = item as object;
    if (seen.has(object)) throw new TypeError("circular structure");
    seen.add(object);
    let out: string;
    if (Array.isArray(object)) {
      out = "[" + object.map((x) => write(x, depth + 1)).join(comma) + "]";
    } else if (isPlain(object)) {
      const parts: string[] = [];
      for (const key of Object.keys(object)) {
        const v = object[key];
        if (v !== undefined) parts.push(asciiString(key) + colon + write(v, depth + 1));
      }
      out = "{" + parts.join(comma) + "}";
    } else {
      throw new TypeError("value is not JSON data");
    }
    seen.delete(object);
    return out;
  };
  return write(value, 0);
}

function bitLength(value: bigint): number {
  return (value < 0n ? -value : value).toString(2).length;
}

/** Bound traversal and encoding work before the encoder sees application data. */
export function boundedStructure(value: unknown, limit: number): boolean {
  let remaining = 256;
  let characters = 0;
  const visit = (item: unknown, depth: number): boolean => {
    remaining -= 1;
    if (remaining < 0 || depth > 8) return false;
    if (item === null || item === undefined) return true;
    switch (typeof item) {
      case "string":
        characters += pyLen(item);
        return characters <= limit * 2;
      case "boolean":
        return true;
      case "number":
        return Number.isFinite(item);
      case "bigint":
        return bitLength(item) <= 256;
      case "object":
        break;
      default:
        return false;
    }
    if (Array.isArray(item)) {
      return item.length <= remaining && item.every((x) => visit(x, depth + 1));
    }
    if (isPlain(item)) {
      const keys = Object.keys(item).filter((k) => item[k] !== undefined);
      return keys.length * 2 <= remaining && keys.every((k) => visit(k, depth + 1) && visit(item[k], depth + 1));
    }
    return false;
  };
  return visit(value, 0);
}

const UNSUPPORTED: Info = { state: "omitted", reason: "unsupported_source_structure" };

/** One field within `limit`: `[value or null, how it was captured]`. */
export function field(value: unknown, limit: number): [unknown, Info] {
  if (value === undefined) value = null;
  let originalCharacters: number | null = null;
  if (typeof value === "string" && pyLen(value) > limit) {
    originalCharacters = pyLen(value);
    value = pySlice(value, 0, limit);
  }
  if (!boundedStructure(value, limit)) return [null, { ...UNSUPPORTED }];
  let raw: string;
  try {
    raw = encoded(value);
  } catch {
    return [null, { ...UNSUPPORTED }];
  }
  if (raw.length <= limit && originalCharacters === null) return [value, { state: "captured" }];
  const info: Info = { state: "omitted", reason: "field_budget" };
  if (originalCharacters !== null) info.original_characters = originalCharacters;
  else info.original_json_bytes = raw.length;
  if (typeof value === "string") {
    const text = value;
    let lo = 0;
    let hi = Math.min(pyLen(text), limit);
    while (lo < hi) {
      const mid = Math.floor((lo + hi + 1) / 2);
      if (encoded(pySlice(text, 0, mid)).length <= limit) lo = mid;
      else hi = mid - 1;
    }
    info.state = "truncated";
    info.retained_characters = lo;
    return [pySlice(text, 0, lo), info];
  }
  return [null, info];
}

/** Small fields first; each field has an independent cap and a named omission. */
export function fields(data: Record<string, unknown>, budget: number): [Record<string, unknown>, Record<string, Info>] {
  const result: Record<string, unknown> = {};
  const limits: Record<string, Info> = {};
  const half = Math.floor(budget / 2);
  const perField = Math.max(64, Math.min(4096, Math.floor(budget / 4)));
  const candidates: Array<[number, string, unknown, Info]> = [];
  const keys = Object.keys(data).filter((k) => data[k] !== undefined);
  // Source mapping cardinality is itself bounded; no arbitrary keys beyond it.
  for (const key of keys.slice(0, 64)) {
    if (pyLen(key) > 128) {
      result._additional_fields_omitted = true;
      continue;
    }
    const [bounded, info] = field(data[key], perField);
    candidates.push([encoded(bounded).length, key, bounded, info]);
  }
  candidates.sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  for (const [, key, bounded, found] of candidates) {
    let info = found;
    const trial = { ...result, [key]: bounded };
    if (encoded(trial).length > half) info = { state: "omitted", reason: "aggregate_budget" };
    else if (bounded !== null || info.state === "captured") result[key] = bounded;
    if (info.state !== "captured") limits[key] = info;
  }
  // Limits are also bounded; ordinary native fields fit comfortably.
  while (Object.keys(limits).length && encoded({ values: result, limits }).length > budget) {
    const names = Object.keys(limits);
    delete limits[names[names.length - 1]!];
    result._additional_fields_omitted = true;
  }
  if (keys.length > 64) result._additional_fields_omitted = true;
  return [result, limits];
}

/**
 * Bounded, redacted text with its capture state; JSON for non-string values.
 *
 * Long text keeps its start and its end with a marker between them: the end is often
 * what explains a failure (a reply that ran away, a prompt's last turn).
 */
export function capturedText(value: unknown, limit: number): Info {
  let source: string;
  if (typeof value === "string") {
    source = value;
  } else {
    try {
      source = encoded(value);
    } catch {
      return { ...UNSUPPORTED };
    }
  }
  const original = pyLen(source);
  // Redaction cost stays bounded: at most about twice the budget is ever scanned.
  let [text, redactions] = redact(pySlice(source, 0, limit * 2));
  let [retained, info] = field(text, limit) as [string | null, Info];
  if (info.state === "truncated" || original > limit * 2) {
    const [kept, how, more] = startAndEnd(source, text, limit);
    retained = kept;
    info = how;
    if (more !== null) redactions = more;
  }
  const result: Info = { ...info };
  if (retained !== null && retained !== undefined) result.text = retained;
  if (redactions) result.redactions = redactions;
  return result;
}

/** About two thirds of the budget for the start, the rest for the end. */
function startAndEnd(value: string, headText: string, limit: number): [string | null, Info, number | null] {
  const original = pyLen(value);
  const tailBudget = Math.floor(limit / 3);
  if (limit < 256 || original <= limit) {
    const [retained, found] = field(headText, limit) as [string | null, Info];
    const info: Info = { ...found, state: "truncated", original_characters: original };
    if (!("retained_characters" in info)) info.retained_characters = pyLen(retained ?? "");
    return [retained, info, null];
  }
  // Redact the end with some context before it, so a credential that starts just
  // before the cut is still recognized by its prefix.
  const window = Math.min(original, tailBudget * 2 + 512);
  const [tailSource, tailRedactions] = redact(pySlice(value, -window));
  let lo = 0;
  let hi = Math.min(pyLen(tailSource), tailBudget);
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (encoded(pySlice(tailSource, -mid)).length <= tailBudget) lo = mid;
    else hi = mid - 1;
  }
  const tail = lo ? pySlice(tailSource, -lo) : "";
  const [redactedHead, headRedactions] = redact(pySlice(value, 0, limit * 2));
  const markerRoom = 96;
  const [kept] = field(redactedHead, Math.max(0, limit - encoded(tail).length - markerRoom)) as [string | null, Info];
  const head = kept ?? "";
  const omitted = Math.max(0, original - pyLen(head) - pyLen(tail));
  const marker = `\n\n[... ${omitted} characters not captured ...]\n\n`;
  const info: Info = {
    state: "truncated",
    original_characters: original,
    retained_characters: pyLen(head) + pyLen(tail),
    retained: "start_and_end",
    start_characters: pyLen(head),
    end_characters: pyLen(tail),
  };
  return [head + marker + tail, info, headRedactions + tailRedactions];
}
