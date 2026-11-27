/**
 * Process-wide state, one per process however the package is loaded.
 *
 * The package's code exists once (the ESM entry points re-export the CommonJS
 * build), and this state is also kept on `globalThis` under a registered symbol, so a
 * second copy of the package in the same process (a duplicate install, or a bundle
 * that inlined it beside an external copy) shares the scope state too.
 */
import { AsyncLocalStorage } from "node:async_hooks";

/** One open scope: the client's wire scope and, when an Observer opened it, its data. */
export interface Frame {
  readonly client: object;
  readonly trace: string;
  readonly span: string;
  readonly observer?: object;
  readonly label?: string;
  readonly data?: Record<string, unknown>;
  readonly tick?: bigint;
  /** The abort signal the application gave the scope, for adapters recording under it. */
  readonly signal?: AbortSignal;
  readonly parent: Frame | undefined;
}

interface State {
  scopes: AsyncLocalStorage<Frame | undefined>;
  said: Set<string>;
  sink: ((line: string) => void) | null;
  exporterQuiet: unknown;
}

const KEY = Symbol.for("runnomi-sdk.process-state.v1");

function create(): State {
  return { scopes: new AsyncLocalStorage<Frame | undefined>(), said: new Set(), sink: null, exporterQuiet: null };
}

const holder = globalThis as unknown as Record<symbol, State | undefined>;
export const state: State = holder[KEY] ?? (holder[KEY] = create());

export function currentFrame(): Frame | undefined {
  return state.scopes.getStore();
}

/**
 * Write one `nomi: ...` line. To stderr unless `setNoticeSink` replaced the sink;
 * never throws.
 */
export function notice(line: string): void {
  try {
    if (state.sink) state.sink(line);
    else process.stderr.write(line + "\n");
  } catch {
    // A notice that cannot be written is dropped; the agent is never affected.
  }
}

/** Say `line` at most once per process for `key`. */
export function noticeOnce(key: string, line: string): boolean {
  if (state.said.has(key)) return false;
  state.said.add(key);
  notice(line);
  return true;
}

/**
 * Send nomi's own lines somewhere other than stderr (a logger), or pass `null` to
 * restore stderr. The Python SDK uses the `nomi` logger for the same lines.
 */
export function setNoticeSink(sink: ((line: string) => void) | null): void {
  state.sink = typeof sink === "function" ? sink : null;
}
