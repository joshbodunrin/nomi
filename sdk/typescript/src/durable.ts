/**
 * Durable delivery: events go to the spool on disk (journal.ts) and are removed only
 * when nomi's answer says they are synced to its disk. The port of the Python SDK's
 * `_durable_work`. The client (client.ts) sends each request with its own transport,
 * timing and retries; this module decides what to send and what an answer means.
 */
import { Journal, SpoolRefused, type Binding, type Entry, type Signal } from "./journal";

export type SendKind = "traces" | "lifecycle" | "lifecycle_batch";
export type SendResult = "retry" | "accepted" | "partial" | "rejected" | "unavailable";

/** What durable delivery needs from its client. */
export interface Link {
  /** One request with the client's retries; the result of its last attempt. */
  send(kind: SendKind, payload: Buffer): Promise<SendResult>;
  /** The HTTP status of the last answer (null for none). */
  lastStatus(): number | null;
  /** The delay nomi asked for (Retry-After), at least 0.05 s. */
  retryDelay(): number;
  /** Waits between attempts; true when delivery is stopping. */
  pause(seconds: number): Promise<boolean>;
  stopped(): boolean;
  count(name: "delivered" | "delivery_failed", amount: number): void;
}

export interface DurableOptions {
  spoolDirectory: string;
  journalBytes?: number;
  journalRecords?: number;
  recoveryBatch: number;
  rotateToken?: boolean;
  maxRequestBytes: number;
}

// Each event keeps its exact bytes, so its receipt matches a single send.
function batchBody(events: Buffer[]): Buffer {
  const parts: Buffer[] = [Buffer.from('{"version":1,"events":[')];
  events.forEach((event, index) => {
    if (index) parts.push(Buffer.from(","));
    parts.push(event);
  });
  parts.push(Buffer.from("]}"));
  return Buffer.concat(parts);
}

export class Durable {
  readonly journal: Journal;
  readonly #link: Link;
  readonly #batch: number;
  readonly #maxRequest: number;
  // Cleared when the receiver predates the lifecycle batch endpoint.
  #lifecycleBatch = true;

  constructor(binding: Binding, options: DurableOptions, link: Link) {
    this.journal = new Journal(options.spoolDirectory, binding, {
      maxBytes: options.journalBytes,
      maxRecords: options.journalRecords,
      rotateToken: options.rotateToken,
    });
    this.#link = link;
    this.#batch = options.recoveryBatch;
    this.#maxRequest = options.maxRequestBytes;
  }

  /** Take one event (a whole request's payload for spans); whether the spool holds it. */
  append(kind: Signal, payload: Buffer): boolean {
    return this.journal.append(kind, payload) !== null;
  }

  hasUnsent(): boolean {
    return this.journal.unsent(1).length > 0;
  }

  /** Requests of one kind within the request bound, spans first (Python's `_requests`). */
  #requests(items: Entry[]): Array<[Signal, Entry[]]> {
    const groups: Array<[Signal, Entry[]]> = [];
    for (const kind of ["traces", "lifecycle"] as const) {
      let current: Entry[] = [];
      let size = 0;
      for (const item of items) {
        if (item.kind !== kind) continue;
        if (current.length && size + item.payload.length > this.#maxRequest) {
          groups.push([kind, current]);
          current = [];
          size = 0;
        }
        current.push(item);
        size += item.payload.length;
      }
      if (current.length) groups.push([kind, current]);
    }
    return groups;
  }

  /** Send events in one request; [count, result] for each part (Python's `_send_group`). */
  async #sendGroup(kind: Signal, payloads: Buffer[]): Promise<Array<[number, SendResult]>> {
    const link = this.#link;
    if (kind === "traces") {
      // Serialized ExportTraceServiceRequests concatenate into one valid request.
      return [[payloads.length, await link.send("traces", Buffer.concat(payloads))]];
    }
    if (payloads.length > 1 && this.#lifecycleBatch) {
      const result = await link.send("lifecycle_batch", batchBody(payloads));
      if (result !== "rejected" || link.lastStatus() !== 404) return [[payloads.length, result]];
      this.#lifecycleBatch = false;
    }
    const results: Array<[number, SendResult]> = [];
    let sent = 0;
    for (const payload of payloads) {
      const result = await link.send("lifecycle", payload);
      results.push([1, result]);
      sent += 1;
      if (!["accepted", "rejected", "partial"].includes(result)) {
        if (payloads.length > sent) results.push([payloads.length - sent, result]);
        break;
      }
    }
    return results;
  }

  /** Delivers what the spool holds until it is empty or delivery stops. */
  async work(): Promise<void> {
    const link = this.#link;
    const journal = this.journal;
    let failures = 0;
    while (!link.stopped()) {
      const items = journal.unsent(this.#batch);
      if (!items.length) return;
      for (const item of items) item.inFlight = true;
      let progressed = false;
      let delay = 0.05;
      try {
        for (const [kind, group] of this.#requests(items)) {
          if (link.stopped()) break;
          const sent = await this.#sendGroup(kind, group.map((e) => e.payload));
          let rest = group;
          for (const [count, result] of sent) {
            const done = rest.slice(0, count);
            rest = rest.slice(count);
            if (result === "accepted" || result === "rejected" || result === "partial") {
              journal.finish(done, result);
              link.count(result === "accepted" ? "delivered" : "delivery_failed", count);
              progressed = true;
              failures = 0;
            } else {
              link.count("delivery_failed", count);
              failures = Math.min(7, failures + 1);
              delay = Math.max(link.retryDelay(), Math.min(5.0, 0.05 * 2 ** failures));
            }
          }
          if (delay > 0.05) break;
        }
      } finally {
        for (const item of items) item.inFlight = false;
      }
      if (!progressed || delay > 0.05) {
        if (await link.pause(delay)) return;
      }
    }
  }
}

export { SpoolRefused };
