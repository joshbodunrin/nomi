/**
 * Which code ran: the version (a commit) and where each scope was opened. The port
 * of the Python SDK's `code.py`.
 *
 * Version sources, first match wins:
 *   {prefix}_CODE_VERSION       an explicit commit or version (set by CI or a deploy)
 *   {prefix}_CODE_VERSION_FILE  a release file: JSON with "commit"/"sha"/"revision",
 *                               or plain text whose first line is the version
 *   git                         the repository containing the working directory
 * The repository (which codebase) is its root commit; see `repository`.
 *
 * Locations are recorded relative to the code root (the git root, the release file's
 * folder, or {prefix}_CODE_ROOT); code outside it is named by module, never by path.
 * A location is the position in the source file. When the running file was generated
 * (compiled or bundled TypeScript), it is resolved through the file's source map; a
 * generated file whose map cannot be read or has no entry for the position gets no
 * location, and the scope says why (`code_location_unavailable`). Nothing is guessed.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as nodeModule from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export interface CodeVersion {
  commit: string;
  dirty?: boolean | null;
  source: "environment" | "release_file" | "git";
}
export type Repository =
  | { root_commits: string[]; source: "environment" | "release_file" | "git" }
  | { state: "unknown"; reason: string };
export interface CodeLocation {
  function: string;
  line: number;
  file?: string;
  module?: string;
}

const VERSION = /^[0-9A-Za-z._+-]{1,64}$/;

function valid(value: unknown): string | null {
  const text = String(value ?? "").trim();
  return VERSION.test(text) ? text : null;
}

function exists(target: string): boolean {
  try {
    fs.statSync(target);
    return true;
  } catch {
    return false;
  }
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function resolved(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function gitRoot(start: string): string | null {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, ".git"))) return dir;
    if (path.dirname(dir) === dir) return null;
  }
}

/** The repository's `.git` directory: itself, or where a worktree's `.git` file points. */
function gitDirectory(root: string): string {
  const git = path.join(root, ".git");
  if (isFile(git)) {
    const text = fs.readFileSync(git, "utf8").trim();
    if (text.startsWith("gitdir:")) return resolved(path.resolve(root, text.slice(text.indexOf(":") + 1).trim()));
  }
  return git;
}

function commonDirectory(git: string): string {
  return path.basename(path.dirname(git)) === "worktrees" ? path.dirname(path.dirname(git)) : git;
}

function gitCommit(root: string): string | null {
  const git = gitDirectory(root);
  const head = fs.readFileSync(path.join(git, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref:")) return valid(head);
  const ref = head.slice(head.indexOf(":") + 1).trim();
  for (const base of [git, commonDirectory(git)]) {
    const loose = path.join(base, ref);
    if (isFile(loose)) return valid(fs.readFileSync(loose, "utf8"));
    const packed = path.join(base, "packed-refs");
    if (isFile(packed)) {
      for (const line of fs.readFileSync(packed, "utf8").split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length === 2 && parts[1] === ref) return valid(parts[0]);
      }
    }
  }
  return null;
}

function git(root: string, args: string[]): string | null {
  try {
    const result = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: 2000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    return result.status === 0 && typeof result.stdout === "string" ? result.stdout : null;
  } catch {
    return null;
  }
}

function gitDirty(root: string): boolean | null {
  const out = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  return out === null ? null : Boolean(out.trim());
}

function releaseFile(file: string): string | null {
  const text = fs.readFileSync(file, "utf8").slice(0, 65536);
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return valid(text.trim() ? text.split(/\r?\n/)[0] : "");
  }
  if (data !== null && typeof data === "object" && !Array.isArray(data)) {
    for (const key of ["commit", "sha", "revision", "version"]) {
      const found = valid((data as Record<string, unknown>)[key]);
      if (found) return found;
    }
  }
  return null;
}

/** `[version or null, code root or null]`. Never throws. */
export function detect(prefix: string, cwd?: string): [CodeVersion | null, string | null] {
  try {
    const here = resolved(cwd ?? process.cwd());
    const explicitRoot = process.env[prefix + "_CODE_ROOT"];
    const repo = gitRoot(here);
    const root = explicitRoot ? resolved(explicitRoot) : null;
    const explicit = valid(process.env[prefix + "_CODE_VERSION"]);
    if (explicit) return [{ commit: explicit, source: "environment" }, root ?? repo ?? here];
    const release = process.env[prefix + "_CODE_VERSION_FILE"];
    if (release) {
      const commit = releaseFile(release);
      const folder = path.dirname(resolved(release));
      if (commit) return [{ commit, source: "release_file" }, root ?? folder];
    }
    if (repo) {
      const commit = gitCommit(repo);
      if (commit) return [{ commit, dirty: gitDirty(repo), source: "git" }, root ?? repo];
    }
    return [null, root ?? here];
  } catch {
    return [null, null];
  }
}

const ROOT_COMMIT = /^[0-9a-f]{7,64}$/;

function rootCommits(values: unknown[]): string[] | null {
  const found = new Set<string>();
  for (const value of values) {
    const text = String(value).trim().toLowerCase();
    if (ROOT_COMMIT.test(text)) found.add(text);
  }
  const sorted = [...found].sort().slice(0, 8);
  return sorted.length ? sorted : null;
}

/**
 * Which codebase this is, as the repository's root commit(s): the same in every
 * clone, with or without a remote. Sources, first match wins:
 *   {prefix}_ROOT_COMMIT        explicit (comma-separated for several roots)
 *   {prefix}_CODE_VERSION_FILE  a release file with "root_commit" or "root_commits"
 *   git                         `git rev-list --max-parents=0 HEAD`
 * Otherwise {"state": "unknown", "reason": ...}. A shallow clone's oldest commit is
 * a cut-off, not the root, so it is unknown. Never throws.
 */
export function repository(prefix: string, cwd?: string | null): Repository {
  try {
    const explicit = process.env[prefix + "_ROOT_COMMIT"];
    if (explicit) {
      const roots = rootCommits(explicit.split(","));
      if (roots) return { root_commits: roots, source: "environment" };
      return { state: "unknown", reason: "invalid_root_commit" };
    }
    const release = process.env[prefix + "_CODE_VERSION_FILE"];
    if (release) {
      let data: unknown = null;
      try {
        data = JSON.parse(fs.readFileSync(release, "utf8").slice(0, 65536));
      } catch {
        data = null;
      }
      if (data !== null && typeof data === "object" && !Array.isArray(data)) {
        const record = data as Record<string, unknown>;
        const value = "root_commits" in record ? record.root_commits : record.root_commit;
        const roots = rootCommits(Array.isArray(value) ? value : [value]);
        if (roots) return { root_commits: roots, source: "release_file" };
      }
    }
    const root = gitRoot(resolved(cwd ?? process.cwd()));
    if (root === null) return { state: "unknown", reason: "no_git_repository" };
    const gitDir = gitDirectory(root);
    if (exists(path.join(gitDir, "shallow")) || exists(path.join(commonDirectory(gitDir), "shallow"))) {
      return { state: "unknown", reason: "shallow_clone" };
    }
    const out = git(root, ["rev-list", "--max-parents=0", "HEAD"]);
    const roots = out === null ? null : rootCommits(out.split(/\s+/).filter(Boolean));
    if (roots) return { root_commits: roots, source: "git" };
    return { state: "unknown", reason: "git_unreadable" };
  } catch {
    return { state: "unknown", reason: "git_unreadable" };
  }
}

// --- Code locations -------------------------------------------------------------

/** Why a scope has no code location; recorded as `code_location_unavailable`. */
export const LOCATION_REASONS = {
  noCaller: "no application frame was found on the call stack",
  notAFile: "the calling code is not a file on disk",
  mapUnreadable: "the running file names a source map that could not be read",
  mapTooLarge: "the running file or its source map is larger than nomi reads",
  noEntry: "the running file's source map has no entry for the calling position",
  typescriptWithoutMap: "the running TypeScript was transformed without a source map",
} as const;

export type Located = { location: CodeLocation } | { unavailable: string } | null;

interface CallSite {
  getFileName(): string | null | undefined;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  getFunctionName(): string | null;
  getMethodName(): string | null;
}

interface MapEntry {
  originalSource?: string;
  originalLine?: number;
}
interface LoadedMap {
  findEntry(line: number, column: number): MapEntry;
}
type FileKind =
  | { kind: "source" }
  | { kind: "map"; map: LoadedMap; base: string }
  | { kind: "unavailable"; reason: string };

const MAX_MAP_BYTES = 32 * 1024 * 1024;
const files = new Map<string, FileKind>();
const positions = new Map<string, { file: string; line: number } | { unavailable: string }>();
const MAPPING_URL = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=(\S+)[ \t]*$/gm;

function capture(boundary: Function): CallSite[] {
  const holder: { stack?: unknown } = {};
  const errors = Error as unknown as { prepareStackTrace?: unknown; stackTraceLimit: number };
  const prepare = errors.prepareStackTrace;
  const limit = errors.stackTraceLimit;
  try {
    errors.stackTraceLimit = 6;
    errors.prepareStackTrace = (_error: unknown, sites: CallSite[]) => sites;
    Error.captureStackTrace(holder, boundary);
    const sites = holder.stack;
    return Array.isArray(sites) ? (sites as CallSite[]) : [];
  } finally {
    errors.prepareStackTrace = prepare;
    errors.stackTraceLimit = limit;
  }
}

function sourceMapPayload(file: string): { payload: unknown; base: string } | { reason: string } | null {
  // A running file too large to look in may name a map nomi has not read: unknown.
  if (fs.statSync(file).size > MAX_MAP_BYTES) return { reason: LOCATION_REASONS.mapTooLarge };
  const text = fs.readFileSync(file, "utf8");
  let url: string | null = null;
  for (const match of text.matchAll(MAPPING_URL)) url = match[1]!;
  if (url === null) return null;
  try {
    if (url.startsWith("data:")) {
      const comma = url.indexOf(",");
      const head = url.slice(5, comma);
      const body = url.slice(comma + 1);
      const json = /;base64$/i.test(head) ? Buffer.from(body, "base64").toString("utf8") : decodeURIComponent(body);
      return { payload: JSON.parse(json), base: path.dirname(file) };
    }
    const target = url.startsWith("file:") ? fileURLToPath(url) : path.resolve(path.dirname(file), decodeURIComponent(url));
    if (fs.statSync(target).size > MAX_MAP_BYTES) return { reason: LOCATION_REASONS.mapTooLarge };
    return { payload: JSON.parse(fs.readFileSync(target, "utf8")), base: path.dirname(target) };
  } catch {
    return { reason: LOCATION_REASONS.mapUnreadable };
  }
}

function fileKind(file: string): FileKind {
  const known = files.get(file);
  if (known) return known;
  let kind: FileKind;
  try {
    // A map Node itself holds for the loaded module (source maps switched on: tsx,
    // --enable-source-maps) is the one the code was loaded with.
    const held = (nodeModule as unknown as { findSourceMap?: (p: string) => LoadedMap | undefined }).findSourceMap?.(file);
    if (held && typeof held.findEntry === "function") {
      kind = { kind: "map", map: held, base: path.dirname(file) };
    } else {
      const found = sourceMapPayload(file);
      if (found === null) {
        const features = process.features as unknown as { typescript?: unknown };
        const typescript = /\.[cm]?tsx?$/i.test(file);
        // TypeScript run by Node's own type stripping keeps every position; any
        // other way of running it rewrites the file, and without a map the
        // position in the source is not known.
        kind =
          typescript && features.typescript !== "strip"
            ? { kind: "unavailable", reason: LOCATION_REASONS.typescriptWithoutMap }
            : { kind: "source" };
      } else if ("reason" in found) {
        kind = { kind: "unavailable", reason: found.reason };
      } else {
        const SourceMap = (nodeModule as unknown as { SourceMap: new (payload: unknown) => LoadedMap }).SourceMap;
        kind = { kind: "map", map: new SourceMap(found.payload), base: found.base };
      }
    }
  } catch {
    kind = { kind: "unavailable", reason: LOCATION_REASONS.mapUnreadable };
  }
  if (files.size < 1024) files.set(file, kind);
  return kind;
}

function original(file: string, line: number, column: number): { file: string; line: number } | { unavailable: string } {
  const key = `${file}\n${line}\n${column}`;
  const known = positions.get(key);
  if (known) return known;
  let found: { file: string; line: number } | { unavailable: string };
  const kind = fileKind(file);
  if (kind.kind === "source") {
    found = { file, line };
  } else if (kind.kind === "unavailable") {
    found = { unavailable: kind.reason };
  } else {
    let entry: MapEntry | undefined;
    try {
      entry = kind.map.findEntry(line - 1, Math.max(0, column - 1));
    } catch {
      entry = undefined;
    }
    if (!entry || typeof entry.originalSource !== "string" || typeof entry.originalLine !== "number") {
      found = { unavailable: LOCATION_REASONS.noEntry };
    } else {
      let source = entry.originalSource;
      try {
        if (source.startsWith("file:")) source = fileURLToPath(source);
        else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) source = "";
        else source = path.resolve(kind.base, source);
      } catch {
        source = "";
      }
      found = source ? { file: source, line: entry.originalLine + 1 } : { unavailable: LOCATION_REASONS.noEntry };
    }
  }
  if (positions.size < 4096) positions.set(key, found);
  return found;
}

function moduleName(file: string): string {
  const parts = file.split(path.sep);
  const at = parts.lastIndexOf("node_modules");
  if (at >= 0 && parts[at + 1]) {
    const first = parts[at + 1]!;
    return first.startsWith("@") && parts[at + 2] ? `${first}/${parts[at + 2]}` : first;
  }
  return path.basename(file).replace(/\.[^.]+$/, "");
}

function within(root: string, file: string): string | null {
  const relative = path.relative(root, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative.split(path.sep).join("/");
}

/**
 * Where the application called the SDK: the first frame above `boundary` (the public
 * SDK function the application called). Never throws.
 */
export function location(root: string | null, boundary: Function): Located {
  try {
    const sites = capture(boundary);
    const site = sites.find((s) => {
      const name = s.getFileName();
      return typeof name === "string" && name !== "" && !name.startsWith("node:");
    });
    if (!site) return { unavailable: sites.length ? LOCATION_REASONS.notAFile : LOCATION_REASONS.noCaller };
    let file = site.getFileName() as string;
    if (file.startsWith("file:")) file = fileURLToPath(file);
    const line = site.getLineNumber();
    if (!path.isAbsolute(file) || typeof line !== "number") return { unavailable: LOCATION_REASONS.notAFile };
    const where = original(file, line, site.getColumnNumber() ?? 1);
    if ("unavailable" in where) return { unavailable: where.unavailable };
    const name = site.getFunctionName() || site.getMethodName() || "<anonymous>";
    const found: CodeLocation = { function: name.slice(0, 128), line: where.line };
    const source = resolved(where.file);
    const relative = root === null ? null : within(root, source);
    if (relative !== null) found.file = relative.slice(0, 256);
    else found.module = moduleName(source).slice(0, 128);
    return { location: found };
  } catch {
    return null;
  }
}
