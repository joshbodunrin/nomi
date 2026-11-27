/**
 * The shared version gate for framework adapters; the counterpart of the Python
 * SDK's `compatibility.py`. It reads `package.json` files only: no framework or
 * provider client is loaded.
 *
 * Support is a tested range per package, not an exact tuple. An adapter whose
 * framework is outside its tested range turns itself off instead of throwing into
 * the agent, and says so once per process with one line:
 *
 *   nomi: <Adapter> adapter off: installed <package> <version> is outside the tested range (...)
 *
 * `strict: true` throws instead. Each adapter keeps its own ranges and tested
 * combinations in its own file and calls `support()` and `untested()` from here.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

import { noticeOnce, state } from "./state";

/** Inclusive lower bound, exclusive upper bound, by release number: `[[0, 20], [0, 26]]`. */
export type Bounds = [number[], number[]];

export interface Support {
  /** Installed version of each gated package, or null when it is not installed. */
  installed: Record<string, string | null>;
  supported: boolean;
  supported_ranges: Record<string, string>;
  /** Installed pre-releases among the gated packages, as "name version". */
  prereleases: string[];
  tested_combinations: Array<Record<string, string>>;
}

/** Leading numeric release segment ("0.24.1-rc.1" -> [0, 24, 1]), or null. */
export function release(text: string | null | undefined): number[] | null {
  const match = /^\d+(?:\.\d+)*/.exec(text ?? "");
  return match ? match[0].split(".").map(Number) : null;
}

/**
 * Whether `text` is a pre-release: anything after the release number other than
 * build metadata ("1.2.3-beta.1", "2.0.0-rc.2", "7.1.0-dev.20261123.1", "1.0.0-canary.5").
 * No pre-release is tested, so none is in a range.
 */
export function prerelease(text: string | null | undefined): boolean {
  const match = /^\s*v?\d+(?:\.\d+)*/.exec(text ?? "");
  if (!match) return false;
  return (text ?? "").slice(match[0].length).split("+", 1)[0]!.trim() !== "";
}

function compare(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

export function inRange(text: string | null | undefined, bounds: Bounds): boolean {
  const found = release(text);
  return found !== null && !prerelease(text) && compare(bounds[0], found) <= 0 && compare(found, bounds[1]) < 0;
}

export function describe(bounds: Bounds): string {
  return `>=${bounds[0].join(".")},<${bounds[1].join(".")}`;
}

/**
 * The installed version of a package as the application resolves it, or null.
 * Looks from the working directory, the program's entry file and this SDK, reading
 * only the package's `package.json` (the package is not loaded).
 */
export function installedVersion(name: string, from?: string): string | null {
  const bases = [from, process.cwd(), process.argv[1] ? path.dirname(path.resolve(process.argv[1])) : undefined, __dirname];
  for (const base of bases) {
    if (!base) continue;
    try {
      const resolver = createRequire(path.join(base, "noop.js"));
      for (const dir of resolver.resolve.paths(name) ?? []) {
        const file = path.join(dir, name, "package.json");
        if (!fs.existsSync(file)) continue;
        const version = (JSON.parse(fs.readFileSync(file, "utf8")) as { version?: unknown }).version;
        if (typeof version === "string") return version;
      }
    } catch {
      // try the next place
    }
  }
  return null;
}

/**
 * The support report for an adapter: every package in `ranges` must be installed
 * inside its range. `installed` may be passed to check versions already known.
 */
export function support(
  ranges: Record<string, Bounds>,
  testedCombinations: Array<Record<string, string>> = [],
  installed?: Record<string, string | null>,
): Support {
  const found: Record<string, string | null> = {};
  for (const name of Object.keys(ranges)) found[name] = installed ? (installed[name] ?? null) : installedVersion(name);
  return {
    installed: found,
    supported: Object.entries(ranges).every(([name, bounds]) => inRange(found[name], bounds)),
    supported_ranges: Object.fromEntries(Object.entries(ranges).map(([name, bounds]) => [name, describe(bounds)])),
    prereleases: Object.keys(ranges).filter((name) => found[name] && prerelease(found[name])).map((name) => `${name} ${found[name]}`),
    tested_combinations: testedCombinations,
  };
}

/**
 * Handle an adapter whose installed framework is outside its tested range: the
 * adapter records nothing, `target.notes` (an Observer's) gets the reason, and one
 * `nomi: <Adapter> adapter off: ...` line is written, once per process per adapter.
 * With `strict` it throws instead. `check` names the function that reports support,
 * for example "vercelAiSupport() in runnomi-sdk/integrations/vercel-ai".
 */
export function untested(
  adapter: string,
  found: Pick<Support, "installed" | "supported_ranges"> & { prereleases?: string[] },
  target: { notes?: unknown } | null | undefined,
  options: { strict?: boolean; check: string },
): void {
  if (options.strict) {
    throw new Error(`untested dependency combination; run ${options.check} before instrumenting`);
  }
  const installed =
    Object.entries(found.installed ?? {})
      .filter(([, v]) => v)
      .map(([k, v]) => `${k} ${v}`)
      .join(", ") || "unknown versions";
  const ranges = Object.entries(found.supported_ranges ?? {})
    .map(([k, v]) => `${k} ${v}`)
    .join(", ");
  const prereleases = found.prereleases ?? [];
  const why = prereleases.length
    ? `${prereleases.join(", ")} ${prereleases.length === 1 ? "is a pre-release" : "are pre-releases"}, and no pre-release is tested`
    : `is outside the tested range${ranges ? " (" + ranges + ")" : ""}`;
  const note =
    `${adapter} adapter off: installed ${installed} ${why}; it records nothing, the app's own scopes ` +
    `and declarations still are (see ${options.check})`;
  const notes = target?.notes;
  if (Array.isArray(notes) && !notes.includes(note)) notes.push(note);
  noticeOnce("adapter-off:" + adapter, "nomi: " + note);
}

/** @internal Forget which adapters have said they are off (tests). */
export function _resetUntestedWarnings(): void {
  for (const key of [...state.said]) if (key.startsWith("adapter-off:")) state.said.delete(key);
}
