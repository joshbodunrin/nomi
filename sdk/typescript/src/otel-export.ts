/**
 * Whether a framework's OpenTelemetry span exporter in this process sends to a
 * client's nomi; the counterpart of the Python SDK's `otel_export.py`.
 *
 * A root scope names that route in its start event (`batched_telemetry`), so a run
 * whose process ended before the exporter sent its batch can say model calls may be
 * missing. The exporter is found the documented way first: the OTLP endpoint in the
 * environment (`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`)
 * naming this nomi's port on loopback (for a client sending to another host, its own
 * scheme, host and port). Failing that, the registered tracer
 * provider's exporters are looked at, best effort, through properties the
 * OpenTelemetry SDK does not document; when they cannot be read the answer is no.
 *
 * The Python module also holds back the OTLP exporter's failure log lines while
 * nomi is down. The JavaScript exporter writes none unless the application installs
 * a diagnostics logger of its own, so there is nothing to hold back here; an adapter
 * that sees an export fail reports it with `client.spanExportFailed()`, and the
 * client's one closing notice says how many did.
 */

import { sameReceiver } from "./endpoint";
import { applicationPeer } from "./peer";

const LOCAL = ["127.0.0.1", "localhost", "::1", "[::1]"];

/** The parts of a client that say where its nomi is. */
export interface Receiver {
  port: number;
  scheme?: "http" | "https";
  host?: string;
  insecureHttp?: boolean;
}

/** True for a client that sends to its own machine over plain http (matched as always). */
export function onLoopback(client: Receiver): boolean {
  return client.scheme === undefined || (client.scheme === "http" && client.insecureHttp !== true);
}

function to(client: Receiver, endpoint: unknown): boolean {
  try {
    if (typeof endpoint !== "string" || !endpoint) return false;
    // A remote client: its own scheme, host and port.
    if (!onLoopback(client)) return sameReceiver(client as Required<Receiver>, endpoint);
    const url = new URL(endpoint);
    return url.protocol === "http:" && LOCAL.includes(url.hostname) && Number(url.port || 80) === client.port;
  } catch {
    return false;
  }
}

type Bag = Record<string, unknown>;
const bag = (value: unknown): Bag | null => (value !== null && typeof value === "object" ? (value as Bag) : null);

/** The URLs of the registered tracer provider's OTLP span exporters, or null when they cannot be read. */
function exporterUrls(): string[] | null {
  // The copy the application registered its tracer provider with (peer.ts).
  const otel = applicationPeer("@opentelemetry/api") as { trace?: { getTracerProvider?: () => unknown } } | null;
  if (!otel) return null;
  let provider = bag(otel.trace?.getTracerProvider?.());
  if (provider && typeof provider.getDelegate === "function") provider = bag((provider.getDelegate as () => unknown)());
  const active = bag(provider?._activeSpanProcessor);
  const processors = active?._spanProcessors;
  if (!Array.isArray(processors)) return null;
  const urls: string[] = [];
  for (const processor of processors) {
    const exporter = bag(bag(processor)?._exporter);
    if (!exporter) return null;
    const found = [
      exporter.url,
      bag(bag(bag(bag(exporter._delegate)?._transport)?._transport)?._parameters)?.url,
      bag(bag(exporter._delegate)?._transport)?.url,
    ].find((u) => typeof u === "string");
    if (typeof found !== "string") return null;
    urls.push(found);
  }
  return urls;
}

/** True when some OTLP span exporter in the process sends to `client`'s nomi. */
export function sendsTo(client: Receiver): boolean {
  try {
    const env = process.env;
    if (to(client, env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT) || to(client, env.OTEL_EXPORTER_OTLP_ENDPOINT)) return true;
    return (exporterUrls() ?? []).some((url) => to(client, url));
  } catch {
    return false;
  }
}
