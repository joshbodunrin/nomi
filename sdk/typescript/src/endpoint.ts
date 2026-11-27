// The SDK endpoint rule: which receiver URLs a client accepts.
//
// - `https://HOST[:PORT]` for any host name or IP address (port 443 by default).
// - `http://127.x.x.x:PORT` and `http://[::1]:PORT` (numeric loopback, explicit
//   port), exactly as before.
// - `http://` to any other host only with `allowInsecureHttp: true`, because the
//   write token then crosses a network unencrypted; the client says so once on stderr.
//
// No user name, query or fragment; the path is empty or `/`. The Python SDK's
// nomi/endpoint.py applies the same rule, and the wire-parity test proves the two
// agree case by case (test/parity.test.mjs, "the endpoint rule").
//
// `deliveryKind` says which delivery timing an endpoint gets: "remote" for https, for
// plain http off numeric loopback, and for any endpoint when the person says nomi is
// on another machine (`remote: true`, `{prefix}_REMOTE=1`, for a tunnel such as
// `ssh -L` whose local end is loopback); "loopback" otherwise.
import { BlockList, isIPv6 } from "node:net";

export const REFUSED =
  "nomi endpoint must be https://HOST[:PORT], or http://127.x.x.x:PORT or " +
  "http://[::1]:PORT on this machine; plain http to another host sends the write " +
  "token unencrypted and is refused unless allowInsecureHttp: true " +
  "(NOMI_ALLOW_INSECURE_HTTP=1 for Observer.fromEnv)";

const FORM = /^(https?):\/\/(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::([0-9]{1,5}))?\/?$/;
const LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/;
const OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const QUAD = new RegExp(`^${OCTET}(?:\\.${OCTET}){3}$`);
const LOOPBACK_V6 = new BlockList();
LOOPBACK_V6.addAddress("::1", "ipv6");

export interface Endpoint {
  scheme: "http" | "https";
  /** The host without brackets, lower case. */
  host: string;
  port: number;
  /** Plain http to a host that is not numeric loopback (allowInsecureHttp). */
  insecure: boolean;
}

/** host:port as written in a URL (IPv6 in brackets). */
export function authority(endpoint: Pick<Endpoint, "host" | "port">): string {
  return `${endpoint.host.includes(":") ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`;
}

/**
 * The durable spool's binding: for http byte-identical to the form Python's spools
 * always used (`http://HOST:PORT`, IPv6 unbracketed), for https with its scheme and
 * the host as written in a URL (Python's `spool_identity`).
 */
export function spoolIdentity(endpoint: Pick<Endpoint, "scheme" | "host" | "port">): string {
  return endpoint.scheme === "http" ? `http://${endpoint.host}:${endpoint.port}` : `https://${authority(endpoint)}`;
}

/** The one stderr line a client says at construction, or null. */
export function warning(endpoint: Endpoint): string | null {
  if (!endpoint.insecure) return null;
  return `nomi: the write token is sent unencrypted to http://${authority(endpoint)} (insecure http allowed)`;
}

// The rule the SDK always applied, kept exactly so a loopback endpoint that was
// accepted still is, read the same way.
function loopbackBefore(endpoint: string): Endpoint | null {
  const match = /^http:\/\/(127(?:\.\d{1,3}){3}|\[::1\]):(\d{1,5})\/?$/.exec(endpoint);
  const port = match ? Number(match[2]) : 0;
  if (!match || port < 1 || port > 65535 || match[1]!.split(".").some((part) => Number(part) > 255)) return null;
  return { scheme: "http", host: match[1]!.replace(/^\[|\]$/g, ""), port, insecure: false };
}

// The host, lower case and without brackets, or null when it is not a valid IPv6
// address in brackets, IPv4 address or DNS-style name.
function hostOf(raw: string): string | null {
  const text = raw.toLowerCase();
  // IPv6 in its canonical form (RFC 5952), as the URL parser writes it.
  if (text.startsWith("[")) return isIPv6(text.slice(1, -1)) ? canonicalV6(text.slice(1, -1)) : null;
  if (QUAD.test(text)) return text;
  const labels = text.split(".");
  if (text.length > 253 || !labels.every((label) => LABEL.test(label))) return null;
  // A name whose last label is a number reads as an IPv4 address elsewhere (127.1,
  // 0x7f.1): refused rather than guessed.
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) return null;
  return text;
}

function canonicalV6(host: string): string {
  return new URL(`http://[${host}]/`).hostname.slice(1, -1);
}

function isLoopback(host: string): boolean {
  if (QUAD.test(host)) return host.startsWith("127.");
  if (host.includes(":")) return LOOPBACK_V6.check(host, "ipv6");
  return false;
}

/** The accepted endpoint; throws RangeError(REFUSED) otherwise. */
export function parseEndpoint(endpoint: unknown, allowInsecureHttp: unknown = false): Endpoint {
  if (typeof endpoint !== "string") throw new RangeError(REFUSED);
  const before = loopbackBefore(endpoint);
  if (before) return before;
  const match = FORM.exec(endpoint);
  const host = match ? hostOf(match[2]!) : null;
  if (!match || host === null) throw new RangeError(REFUSED);
  const scheme = match[1] as "http" | "https";
  if (match[3] === undefined && scheme === "http") throw new RangeError(REFUSED);
  const port = match[3] === undefined ? 443 : Number(match[3]);
  if (port < 1 || port > 65535) throw new RangeError(REFUSED);
  if (scheme === "https") return { scheme, host, port, insecure: false };
  if (isLoopback(host)) return { scheme, host, port, insecure: false };
  if (allowInsecureHttp !== true) throw new RangeError(REFUSED);
  return { scheme, host, port, insecure: true };
}

/**
 * "loopback" or "remote": the delivery timing `endpoint` gets (REMOTE_* in client.ts
 * for "remote"). `endpoint` is a URL (read by the endpoint rule, so a refused one
 * throws RangeError(REFUSED)) or an Endpoint. `remote: true` (only true) says nomi is
 * on another machine behind a loopback address, such as an SSH tunnel: it changes
 * the timing only, prints nothing and needs no insecure setting. https, and plain
 * http off loopback, are remote without it.
 */
export function deliveryKind(
  endpoint: string | Endpoint,
  options: { remote?: unknown; allowInsecureHttp?: unknown } = {},
): "loopback" | "remote" {
  const target = typeof endpoint === "string" ? parseEndpoint(endpoint, options.allowInsecureHttp) : endpoint;
  return target.scheme === "https" || target.insecure || options.remote === true ? "remote" : "loopback";
}

/**
 * True when `url` (an OTLP endpoint) names this client's receiver: the same scheme,
 * host and port (443 by default for https). A loopback http client is matched as
 * always by the callers (any loopback name, same port).
 */
export function sameReceiver(client: Pick<Endpoint, "scheme" | "host" | "port">, url: unknown): boolean {
  try {
    const u = new URL(String(url ?? ""));
    const scheme = u.protocol.replace(/:$/, "");
    const port = u.port ? Number(u.port) : scheme === "https" ? 443 : scheme === "http" ? 80 : null;
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const own = client.host.includes(":") ? canonicalV6(client.host) : client.host.toLowerCase();
    return scheme === client.scheme && host === own && port === client.port;
  } catch {
    return false;
  }
}
