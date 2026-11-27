/**
 * The durable spool on disk: the port of the Python SDK's `journal.py`, with the
 * differences Node forces (see "Durable delivery" in the README).
 *
 * One private directory (mode 0700, owned by this user) holds `binding.json` (which
 * nomi, source, producer and token the spool belongs to, and that the TypeScript SDK
 * wrote it), `owner.lock` (the owning process), and one file per event,
 * `<32 hex>.<state>`: `pending` until nomi's answer says the event is synced to disk,
 * then removed; `rejected` (nomi refused it) and `uncertain` (nomi refused part of it)
 * are kept for review; `partial` is a record a crash cut short. Each record is the same
 * frame as Python's: `AICJ0001`, a 4-byte big-endian length, the SHA-256 of the body,
 * and the body `{"version":1,"signal":...,"payload":<base64>}`.
 *
 * Node differences, each forced by Node or chosen so the agent is never affected:
 * - Writes are asynchronous (the libuv thread pool, one operation at a time), so the
 *   event loop never waits on the disk. An event is accepted at once and on disk a
 *   moment later; at process exit the ones not yet written are written synchronously.
 * - Node's fsync is F_FULLFSYNC on macOS (about 20 ms here, against 0.3 ms for
 *   Python's fsync). Files are written with O_DSYNC (the data reaches the device as
 *   with Python's fsync), and one directory fsync covers each batch of files.
 * - Node has no flock: `owner.lock` is created exclusively and names the owning
 *   process (pid and host); a lock whose process is gone is taken over.
 * - A `.tmp` record is one this client had already accepted, so it is recovered
 *   without `recoverTail` (a whole one becomes `pending`, a cut one `partial`).
 */
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const MAGIC = Buffer.from("AICJ0001", "ascii");
export const HEADER = 44;
// A record holds at most one request's worth of payload (a framework's span can be
// larger than nomi's own events; see MAX_REQUEST_BYTES in client.ts).
export const MAX_RECORD_PAYLOAD = 1_000_000;
const RECORD = /^[0-9a-f]{32}\.(pending|tmp|acked|rejected|partial|uncertain)$/;
const OWNER_TEMP = /^owner\.[0-9a-f]{32}\.(tmp|stale)$/;
const C = fs.constants;
const WRITE_BATCH = 64;
const PYTHON_SPOOL =
  "this spool was written by the nomi Python SDK; a TypeScript process cannot use it: give this process its own spool directory";

/** A spool this process cannot use; the message names no path or content. */
export class SpoolRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpoolRefused";
  }
}

export interface Binding {
  endpoint: string;
  source: string;
  producer: string;
  credential_sha256: string;
}

export interface JournalOptions {
  maxBytes?: number;
  maxRecords?: number;
  rotateToken?: boolean;
}

export type Signal = "traces" | "lifecycle";
export type Outcome = "accepted" | "rejected" | "partial";

/** One event held by the spool until nomi's answer says it is synced. */
export interface Entry {
  readonly id: string;
  readonly kind: Signal;
  readonly payload: Buffer;
  readonly size: number;
  /** "memory": not written yet; "writing": its write is under way; "disk": on disk; "memory_only": the spool failed, never written. */
  state: "memory" | "writing" | "disk" | "memory_only";
  inFlight: boolean;
  done: boolean;
  /** The record to write, until it is written. */
  frame: Buffer | null;
  /** nomi's answer, once there is one. */
  outcome?: Outcome;
}

function frame(kind: Signal, payload: Buffer): Buffer {
  const body = Buffer.from(JSON.stringify({ version: 1, signal: kind, payload: payload.toString("base64") }), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([MAGIC, length, createHash("sha256").update(body).digest(), body]);
}

/** A record's signal and payload; throws SpoolRefused on any corruption. `null`: a write cut short. */
export function decode(raw: Buffer, allowPartial = false): [Signal, Buffer] | null {
  if (raw.length < HEADER) {
    if (allowPartial && MAGIC.subarray(0, raw.length).equals(raw.subarray(0, 8))) return null;
    throw new SpoolRefused("invalid journal frame header");
  }
  const length = raw.readUInt32BE(8);
  if (!raw.subarray(0, 8).equals(MAGIC) || length > MAX_RECORD_PAYLOAD * 2 + 980) {
    throw new SpoolRefused("invalid journal frame length/version");
  }
  if (raw.length < HEADER + length && allowPartial) return null;
  const body = raw.subarray(HEADER);
  if (body.length !== length || !createHash("sha256").update(body).digest().equals(raw.subarray(12, HEADER))) {
    throw new SpoolRefused("journal checksum/length corruption; continuity unavailable");
  }
  let data: { version?: unknown; signal?: unknown; payload?: unknown };
  try {
    data = JSON.parse(body.toString("utf8"));
  } catch {
    throw new SpoolRefused("unsupported journal record");
  }
  if (data.version !== 1 || (data.signal !== "traces" && data.signal !== "lifecycle") || typeof data.payload !== "string") {
    throw new SpoolRefused("unsupported journal record");
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data.payload) || data.payload.length % 4) throw new SpoolRefused("unsupported journal record");
  const payload = Buffer.from(data.payload, "base64");
  if (payload.length > MAX_RECORD_PAYLOAD) throw new SpoolRefused("journal payload exceeds bound");
  return [data.signal, payload];
}

export interface FolderFacts {
  state: "exists" | "creatable" | "not_usable";
  owner: "this_user" | "another_user" | null;
  mode: string | null;
  writable: boolean | null;
  reason: string | null;
}

/**
 * Whether a spool folder could be used, by the rules a Journal applies when it opens
 * one, read without creating, locking or writing anything (the connection check).
 * Absolute; not a symbolic link; made (mode 0700) only when its parent exists and is
 * writable; a folder owned by this user, mode 0700, readable and writable; not a spool
 * the Python SDK wrote; not held by a running process.
 */
export function spoolFolderFacts(directory: string): FolderFacts {
  const facts: FolderFacts = { state: "not_usable", owner: null, mode: null, writable: null, reason: null };
  if (typeof directory !== "string" || !path.isAbsolute(directory)) {
    facts.reason = "not an absolute path";
    return facts;
  }
  let info: fs.Stats | null = null;
  try {
    info = fs.lstatSync(directory);
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "ENOENT") {
      facts.reason = "cannot be read: " + String(code ?? "error");
      return facts;
    }
  }
  const can = (file: string, flags: number) => {
    try {
      fs.accessSync(file, flags);
      return true;
    } catch {
      return false;
    }
  };
  if (info === null) {
    const parent = path.dirname(directory);
    let parentInfo: fs.Stats;
    try {
      parentInfo = fs.statSync(parent);
    } catch {
      facts.reason = "does not exist, and neither does its parent folder";
      return facts;
    }
    facts.writable = parentInfo.isDirectory() && can(parent, C.W_OK | C.X_OK);
    if (facts.writable) {
      facts.state = "creatable";
      facts.reason = "does not exist; durable delivery creates it with mode 0700";
    } else {
      facts.reason = "does not exist, and its parent folder is not writable by this user";
    }
    return facts;
  }
  if (info.isSymbolicLink()) {
    facts.reason = "a symbolic link";
    return facts;
  }
  if (!info.isDirectory()) {
    facts.reason = "not a folder";
    return facts;
  }
  const own = typeof process.getuid === "function" && info.uid === process.getuid();
  facts.owner = own ? "this_user" : "another_user";
  facts.mode = (info.mode & 0o7777).toString(8).padStart(4, "0");
  facts.writable = can(directory, C.W_OK | C.R_OK | C.X_OK);
  const problems: string[] = [];
  if (!own) problems.push("owned by another user");
  if ((info.mode & 0o777) !== 0o700) problems.push("mode is not 0700");
  if (!facts.writable) problems.push("not writable by this user");
  if (!problems.length) {
    // Read only: the binding says which SDK wrote it, the lock who holds it.
    let sdk: unknown;
    try {
      const fd = fs.openSync(path.join(directory, "binding.json"), C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
      try {
        const data = JSON.parse(fs.readFileSync(fd, "utf8").slice(0, 4096));
        sdk = data && typeof data === "object" ? (data.sdk ?? "python") : undefined;
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      sdk = undefined;
    }
    let lock: { pid?: unknown; host?: unknown } | null = null;
    try {
      const raw = fs.readFileSync(path.join(directory, "owner.lock"), "utf8");
      lock = raw ? JSON.parse(raw.slice(0, 1024)) : {};
    } catch {
      lock = null;
    }
    if (sdk !== undefined && sdk !== "typescript") problems.push(sdk === "python" ? PYTHON_SPOOL : "this spool was written by another nomi SDK");
    else if (lock && Object.keys(lock).length === 0 && sdk === undefined) problems.push(PYTHON_SPOOL);
    else if (lock && typeof lock.pid === "number" && (lock.host !== os.hostname() || alive(lock.pid))) problems.push("spool already owned by a running process");
  }
  if (problems.length) facts.reason = problems.join("; ");
  else facts.state = "exists";
  return facts;
}

// Every live journal, written out synchronously if the process exits first.
const live = new Set<Journal>();
let exitHooked = false;
function hookExit(journal: Journal): void {
  live.add(journal);
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", () => {
    for (const each of [...live]) {
      try {
        each.writeAtExit();
        each.release(true);
      } catch {
        // Never affects the agent's exit.
      }
    }
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: unknown }).code === "EPERM";
  }
}

export class Journal {
  readonly dir: string;
  readonly maxBytes: number;
  readonly maxRecords: number;
  readonly pid = process.pid;
  /** Every event not yet finished, in the order it was taken. */
  readonly entries: Entry[] = [];
  #sizes = new Map<string, number>();
  rejected = 0;
  partial = 0;
  uncertain = 0;
  acknowledged = 0;
  recoveredPending = 0;
  /** Set when the disk failed: what is not on disk is held in memory only from then on. */
  poisoned = false;
  /** The error code that poisoned the spool (never a path). */
  poisonCode: string | null = null;
  /** Events written to the spool synchronously at exit, and ones exit could not write. */
  writtenAtExit = 0;
  unwrittenAtExit = 0;
  closed = false;
  #lockFd: number;
  #lockId: string;
  #dirFd: number;
  #toWrite: Entry[] = [];
  #toFinish: Array<[Entry[], Outcome]> = [];
  #io: Promise<void> | null = null;
  #ioSince = 0;
  #onPoison: ((code: string) => void) | null = null;
  #releaseWhenIdle = false;
  // Files whose data is made lasting on the I/O chain (the binding), and whether the
  // chain is in a sync now (close does not wait for those).
  #syncFiles: string[] = [];
  #syncing = false;
  #closeDirAfterSync: (() => void) | null = null;

  constructor(directory: string, binding: Binding, options: JournalOptions = {}) {
    if (process.platform === "win32" || typeof process.getuid !== "function") {
      throw new SpoolRefused("durable delivery requires POSIX file ownership and modes");
    }
    const maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    const maxRecords = options.maxRecords ?? 1024;
    if (!(Number.isInteger(maxBytes) && maxBytes >= 65536 && maxBytes <= 256 * 1024 * 1024 && Number.isInteger(maxRecords) && maxRecords >= 1 && maxRecords <= 4096)) {
      throw new RangeError("invalid journal bounds");
    }
    this.maxBytes = maxBytes;
    this.maxRecords = maxRecords;
    if (typeof directory !== "string" || !path.isAbsolute(directory)) {
      throw new SpoolRefused("spool_directory must be an absolute private directory");
    }
    this.dir = directory;
    let link: fs.Stats | null = null;
    try {
      link = fs.lstatSync(directory);
    } catch {
      link = null;
    }
    if (link?.isSymbolicLink()) throw new SpoolRefused("spool_directory must be an absolute private directory");
    if (!link) {
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code !== "EEXIST") throw new SpoolRefused(`spool_directory could not be created (${String(code ?? "error")})`);
      }
    }
    const info = fs.lstatSync(directory);
    if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o777) !== 0o700) {
      throw new SpoolRefused("spool_directory must be owned by this user with mode 0700");
    }
    try {
      fs.accessSync(directory, C.W_OK | C.R_OK | C.X_OK);
    } catch {
      throw new SpoolRefused("spool_directory is not writable by this process");
    }
    // A spool Python wrote is refused before its lock file is touched.
    const names = this.#scan();
    let old: Record<string, unknown> | null = null;
    if (names.includes("binding.json")) old = this.#readBinding();
    [this.#lockFd, this.#lockId] = this.#lock();
    try {
      this.#dirFd = fs.openSync(directory, C.O_RDONLY | (C.O_DIRECTORY ?? 0));
    } catch (error) {
      this.#unlockSync();
      throw new SpoolRefused(`spool_directory could not be opened (${String((error as { code?: unknown }).code ?? "error")})`);
    }
    try {
      this.#initialize(binding, old, options.rotateToken === true);
      this.recoveredPending = this.entries.length;
    } catch (error) {
      this.release(true);
      throw error;
    }
    hookExit(this);
  }

  #scan(): string[] {
    const names: string[] = [];
    const dir = fs.opendirSync(this.dir);
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        names.push(entry.name);
        if (names.length > this.maxRecords + 8) throw new SpoolRefused("journal inventory exceeds configured count");
      }
    } finally {
      dir.closeSync();
    }
    return names;
  }

  /** Opens a spool file without following links; it must be private, regular, one link. */
  #open(name: string, flags: number): number {
    const fd = fs.openSync(path.join(this.dir, name), flags | C.O_NOFOLLOW | C.O_NONBLOCK, 0o600);
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid!() || (info.mode & 0o777) !== 0o600 || info.nlink !== 1) {
      fs.closeSync(fd);
      throw new SpoolRefused("journal files must be private regular files, without hardlinks");
    }
    return fd;
  }

  #read(name: string, limit: number): Buffer {
    const fd = this.#open(name, C.O_RDONLY);
    try {
      const size = fs.fstatSync(fd).size;
      if (size > limit) throw new SpoolRefused("journal record exceeds configured bound");
      const buffer = Buffer.alloc(size);
      let at = 0;
      while (at < size) {
        const n = fs.readSync(fd, buffer, at, size - at, at);
        if (n === 0) break;
        at += n;
      }
      return buffer.subarray(0, at);
    } finally {
      fs.closeSync(fd);
    }
  }

  #readBinding(): Record<string, unknown> {
    let old: unknown;
    try {
      old = JSON.parse(this.#read("binding.json", 4096).toString("utf8"));
    } catch (error) {
      if (error instanceof SpoolRefused) throw error;
      throw new SpoolRefused("unreadable spool binding; preserve and inspect directory");
    }
    if (old === null || typeof old !== "object" || Array.isArray(old)) throw new SpoolRefused("unreadable spool binding; preserve and inspect directory");
    const sdk = (old as Record<string, unknown>).sdk;
    if (sdk !== "typescript") {
      // The two SDKs lock a spool differently (flock against an owner file), so neither
      // could see the other holding it: each refuses the other's spool.
      throw new SpoolRefused(
        sdk === undefined || sdk === "python"
          ? PYTHON_SPOOL
          : "this spool was written by another nomi SDK; give this process its own spool directory",
      );
    }
    return old as Record<string, unknown>;
  }

  /** Takes `owner.lock`: created exclusively; a lock whose process is gone is taken over. */
  #lock(): [number, string] {
    const id = randomBytes(16).toString("hex");
    const lockPath = path.join(this.dir, "owner.lock");
    const temp = path.join(this.dir, `owner.${id}.tmp`);
    const host = os.hostname();
    const content = JSON.stringify({ sdk: "typescript", pid: process.pid, host, id });
    const fd = fs.openSync(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW, 0o600);
    try {
      fs.writeSync(fd, content);
    } finally {
      fs.closeSync(fd);
    }
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          // link() fails if owner.lock exists, atomically: one process wins.
          fs.linkSync(temp, lockPath);
          fs.unlinkSync(temp);
          return [this.#open("owner.lock", C.O_RDONLY), id];
        } catch (error) {
          if ((error as { code?: unknown }).code !== "EEXIST") throw error;
        }
        const holder = this.#holder(lockPath);
        if (holder === "python") throw new SpoolRefused(PYTHON_SPOOL);
        if (holder === "live") throw new SpoolRefused("spool already owned; stop its client before recovery/status");
        // The owner is gone: move its lock aside (only one process can), check that
        // what was moved is that same dead lock, and try again.
        const stale = path.join(this.dir, `owner.${id}.stale`);
        try {
          fs.renameSync(lockPath, stale);
        } catch (error) {
          if ((error as { code?: unknown }).code === "ENOENT") continue;
          throw error;
        }
        if (this.#holder(stale) !== "dead") {
          // Another process took it over in between: put its lock back.
          try {
            fs.linkSync(stale, lockPath);
          } catch {
            // It took a new lock already.
          }
          fs.unlinkSync(stale);
          throw new SpoolRefused("spool already owned; stop its client before recovery/status");
        }
        fs.unlinkSync(stale);
      }
      throw new SpoolRefused("spool already owned; stop its client before recovery/status");
    } catch (error) {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Linked and removed already.
      }
      if (error instanceof SpoolRefused) throw error;
      throw new SpoolRefused(`spool lock could not be taken (${String((error as { code?: unknown }).code ?? "error")})`);
    }
  }

  /** Whether a lock file names a live owner. Unknown hosts count as live (their processes cannot be checked). */
  #holder(file: string): "live" | "dead" | "python" {
    let data: { pid?: unknown; host?: unknown };
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.uid !== process.getuid!()) return "live";
      // Python's lock file is empty (it holds a flock on it); a TypeScript one is
      // written before it is linked into place, so it never is.
      if (info.size === 0) return "python";
      data = JSON.parse(fs.readFileSync(file, "utf8").slice(0, 1024));
    } catch {
      return "dead";
    }
    if (typeof data.pid !== "number" || data.host !== os.hostname()) return "live";
    return alive(data.pid) ? "live" : "dead";
  }

  #unlockSync(): void {
    try {
      // Only our own lock: a lock that is not ours any more is left alone.
      const held = fs.fstatSync(this.#lockFd);
      const now = fs.lstatSync(path.join(this.dir, "owner.lock"));
      if (held.ino === now.ino && held.dev === now.dev) fs.unlinkSync(path.join(this.dir, "owner.lock"));
    } catch {
      // Gone already.
    }
    try {
      fs.closeSync(this.#lockFd);
    } catch {
      // Closed already.
    }
  }

  /** Whether this process still holds `owner.lock` (it is the same file it created). */
  owns(): boolean {
    try {
      const held = fs.fstatSync(this.#lockFd);
      const now = fs.lstatSync(path.join(this.dir, "owner.lock"));
      return held.ino === now.ino && held.dev === now.dev;
    } catch {
      return false;
    }
  }

  #syncDir(): void {
    fs.fsyncSync(this.#dirFd);
  }

  #initialize(binding: Binding, old: Record<string, unknown> | null, rotateToken: boolean): void {
    const names = this.#scan().filter((name) => name !== "owner.lock");
    // Leftovers of a lock taken over by a process that then crashed.
    for (const name of names.filter((n) => OWNER_TEMP.test(n))) {
      try {
        fs.unlinkSync(path.join(this.dir, name));
      } catch {
        // Removed by its owner.
      }
    }
    const rest = names.filter((n) => !OWNER_TEMP.test(n));
    const manifest: Record<string, unknown> = { version: 1, sdk: "typescript", ...binding };
    let syncNeeded = false;
    if (old) {
      const compare = { ...old };
      if (rotateToken) compare.credential_sha256 = manifest.credential_sha256;
      if (!sameRecord(compare, manifest)) {
        throw new SpoolRefused("spool source/destination/producer/credential mismatch; use original binding or a new spool");
      }
      if (!sameRecord(old, manifest)) {
        if (rest.includes("binding.tmp")) throw new SpoolRefused("uncertain credential rotation; inspect binding.tmp before retry");
        this.#writeSync("binding.tmp", Buffer.from(JSON.stringify(manifest)), 0);
        fs.renameSync(path.join(this.dir, "binding.tmp"), path.join(this.dir, "binding.json"));
        this.#syncFiles.push("binding.json");
        syncNeeded = true;
      }
    } else {
      if (rest.length) throw new SpoolRefused("incomplete spool initialization; preserve and inspect directory");
      this.#writeSync("binding.tmp", Buffer.from(JSON.stringify(manifest)), 0);
      fs.renameSync(path.join(this.dir, "binding.tmp"), path.join(this.dir, "binding.json"));
      this.#syncFiles.push("binding.json");
      syncNeeded = true;
    }
    const reclaim: string[] = [];
    for (const name of rest.sort()) {
      if (name === "binding.json") continue;
      if (!RECORD.test(name)) throw new SpoolRefused("unrecognized journal entry; operator review required");
      const raw = this.#read(name, MAX_RECORD_PAYLOAD * 2 + 1024);
      const id = name.slice(0, 32);
      let suffix = name.slice(33);
      this.#sizes.set(id, raw.length);
      if (suffix === "partial") {
        this.partial += 1;
        continue;
      }
      let decoded = decode(raw, suffix === "tmp");
      if (suffix === "tmp") {
        // Accepted by its client before its write finished: whole, it is published;
        // cut short, it is kept as partial (counted and said).
        suffix = decoded ? "pending" : "partial";
        fs.renameSync(path.join(this.dir, name), path.join(this.dir, `${id}.${suffix}`));
        syncNeeded = true;
        if (suffix === "partial") {
          this.partial += 1;
          continue;
        }
      }
      if (suffix === "pending") {
        decoded = decoded ?? decode(raw);
        const [kind, payload] = decoded!;
        this.entries.push({ id, kind, payload, size: raw.length, state: "disk", inFlight: false, done: false, frame: null });
      } else if (suffix === "rejected") {
        this.rejected += 1;
      } else if (suffix === "uncertain") {
        this.uncertain += 1;
      } else if (suffix === "acked") {
        reclaim.push(name);
      }
    }
    for (const name of reclaim) {
      fs.unlinkSync(path.join(this.dir, name));
      this.#sizes.delete(name.slice(0, 32));
      syncNeeded = true;
    }
    if (this.#sizes.size > this.maxRecords || this.bytesUsed > this.maxBytes) {
      throw new SpoolRefused("retained journal exceeds configured limits; increase within hard bounds");
    }
    if (syncNeeded) {
      // The directory entries reach the disk on the I/O chain, off the event loop.
      this.#needDirSync = true;
      this.#needParentSync = !old;
      this.#schedule();
    }
  }

  #needDirSync = false;
  #needParentSync = false;

  #writeSync(name: string, data: Buffer, sync: number = C.O_DSYNC): void {
    const fd = this.#open(name, C.O_CREAT | C.O_EXCL | C.O_WRONLY | sync);
    try {
      let at = 0;
      while (at < data.length) at += fs.writeSync(fd, data, at, data.length - at);
    } finally {
      fs.closeSync(fd);
    }
  }

  get bytesUsed(): number {
    let total = 8192;
    for (const size of this.#sizes.values()) total += size;
    return total;
  }

  /** Events not finished: on disk, being written, or held in memory. */
  get unfinished(): number {
    return this.entries.length;
  }

  /** Unfinished events that are on disk (or will be, once their write completes). */
  get kept(): number {
    return this.entries.filter((e) => e.state !== "memory_only").length;
  }

  /** Notified once when a disk failure poisons the spool. */
  onPoison(callback: (code: string) => void): void {
    this.#onPoison = callback;
  }

  /**
   * Take one event. Its write starts on the I/O chain; until then it is in memory
   * (written synchronously if the process exits first). Null when the spool is
   * closed or full; after a disk failure the event is held in memory only.
   */
  append(kind: Signal, payload: Buffer): Entry | null {
    if (this.closed || payload.length > MAX_RECORD_PAYLOAD) return null;
    const record = this.poisoned ? null : frame(kind, payload);
    const size = record ? record.length : payload.length + HEADER;
    if (this.#sizes.size >= this.maxRecords || this.bytesUsed + size > this.maxBytes) return null;
    const id = randomBytes(16).toString("hex");
    // Space is reserved before any I/O, including a write cut short.
    this.#sizes.set(id, size);
    const entry: Entry = { id, kind, payload, size, state: this.poisoned ? "memory_only" : "memory", inFlight: false, done: false, frame: record };
    this.entries.push(entry);
    if (!this.poisoned) {
      this.#toWrite.push(entry);
      this.#schedule();
    }
    return entry;
  }

  /** Up to `limit` events to send now, oldest first. */
  unsent(limit: number): Entry[] {
    const out: Entry[] = [];
    for (const entry of this.entries) {
      if (out.length >= limit) break;
      if (!entry.inFlight && !entry.done) out.push(entry);
    }
    return out;
  }

  /** nomi answered these events: accepted ones are removed, refused ones kept for review. */
  finish(done: Entry[], outcome: Outcome): void {
    if (!done.length) return;
    for (const entry of done) {
      entry.done = true;
      entry.outcome = outcome;
      const at = this.entries.indexOf(entry);
      if (at >= 0) this.entries.splice(at, 1);
    }
    if (outcome === "accepted") this.acknowledged += done.length;
    else if (outcome === "partial") this.uncertain += done.length;
    else this.rejected += done.length;
    const held: Entry[] = [];
    for (const entry of done) {
      if (entry.state === "memory_only") this.#sizes.delete(entry.id);
      else held.push(entry);
    }
    // On the I/O chain, after any write of these events: the chain is serial.
    if (held.length) {
      this.#toFinish.push([held, outcome]);
      this.#schedule();
    }
  }

  #schedule(): void {
    if (this.#io || this.closed) return;
    this.#ioSince = Date.now();
    this.#io = this.#ioLoop()
      .catch(() => undefined)
      .finally(() => {
        this.#io = null;
        this.#syncing = false;
        if (this.closed) this.#closeDirAfterSync?.();
        else if (!this.poisoned && this.#work()) this.#schedule();
        else if (this.#releaseWhenIdle && (!this.unwritten || this.poisoned)) void this.release();
      });
  }

  #work(): boolean {
    return this.#toWrite.length > 0 || this.#toFinish.length > 0 || this.#needDirSync || this.#syncFiles.length > 0;
  }

  /**
   * The I/O chain: one thread-pool operation at a time, never on the event loop (a
   * file operation on the event loop can wait tens of ms behind a drive-cache flush).
   * Writes first, then what nomi answered, then the syncs that make both lasting.
   */
  async #ioLoop(): Promise<void> {
    const fsp = fs.promises;
    while (!this.closed && !this.poisoned) {
      this.#ioSince = Date.now();
      try {
        if (this.#toWrite.length) {
          // An event nomi accepted before its write needs none; a refused one is kept.
          const batch = this.#toWrite.splice(0, WRITE_BATCH).filter((e) => e.outcome !== "accepted" && e.state === "memory");
          for (const entry of batch) entry.state = "writing";
          for (const entry of batch) {
            if (entry.outcome === "accepted") {
              // Answered while waiting for its write: nothing to write.
              entry.state = "memory";
              continue;
            }
            const temp = path.join(this.dir, entry.id + ".tmp");
            // O_DSYNC: the data reaches the device with the write, as Python's fsync.
            const handle = await fsp.open(temp, C.O_CREAT | C.O_EXCL | C.O_WRONLY | C.O_NOFOLLOW | C.O_DSYNC, 0o600);
            try {
              await handle.writeFile(entry.frame!);
            } finally {
              await handle.close();
            }
            await fsp.rename(temp, path.join(this.dir, entry.id + ".pending"));
            entry.state = "disk";
            entry.frame = null;
          }
          if (batch.length) this.#needDirSync = true;
        } else if (this.#toFinish.length) {
          const [batch, outcome] = this.#toFinish.shift()!;
          for (const entry of batch) {
            if (entry.state !== "disk") {
              // Never written (answered first, or the disk failed): nothing to remove.
              this.#sizes.delete(entry.id);
              continue;
            }
            if (outcome === "accepted") {
              // nomi has it on its disk: the copy goes. Should a crash undo the
              // removal, the copy is sent again and nomi gives it the same receipt.
              await fsp.unlink(path.join(this.dir, entry.id + ".pending"));
              this.#sizes.delete(entry.id);
              entry.state = "memory";
            } else {
              const suffix = outcome === "partial" ? "uncertain" : "rejected";
              await fsp.rename(path.join(this.dir, entry.id + ".pending"), path.join(this.dir, `${entry.id}.${suffix}`));
              this.#needDirSync = true;
            }
          }
        } else if (this.#syncFiles.length) {
          const name = this.#syncFiles.shift()!;
          this.#syncing = true;
          const handle = await fsp.open(path.join(this.dir, name), C.O_RDONLY | C.O_NOFOLLOW);
          try {
            await handle.sync();
          } finally {
            await handle.close();
          }
        } else if (this.#needDirSync) {
          this.#needDirSync = false;
          this.#syncing = true;
          await this.#fsyncDir();
          if (this.#needParentSync) {
            this.#needParentSync = false;
            const parent = await fsp.open(path.dirname(this.dir), C.O_RDONLY);
            try {
              await parent.sync();
            } finally {
              await parent.close();
            }
          }
        } else {
          return;
        }
        this.#syncing = false;
      } catch (error) {
        this.#poison(error);
        return;
      }
    }
  }

  #fsyncDir(): Promise<void> {
    return new Promise<void>((resolve, reject) => fs.fsync(this.#dirFd, (error) => (error ? reject(error) : resolve())));
  }

  #poison(error: unknown): void {
    if (this.poisoned) return;
    this.poisoned = true;
    const code = (error as { code?: unknown } | null)?.code;
    this.poisonCode = typeof code === "string" ? code : "error";
    // What is not on disk now never will be: held in memory, sent while nomi takes it.
    for (const entry of this.entries) {
      if (entry.state === "memory" || entry.state === "writing") {
        entry.state = "memory_only";
        entry.frame = null;
      }
    }
    this.#toWrite = [];
    this.#toFinish = [];
    try {
      this.#onPoison?.(this.poisonCode);
    } catch {
      // A notice that fails never affects the agent.
    }
  }

  /**
   * Resolves when the I/O chain has written and removed what it has to (it may still
   * be making that lasting: close does not wait for the syncs), or after `seconds`.
   * Whether it got there.
   */
  async drained(seconds: number): Promise<boolean> {
    const deadline = Date.now() + Math.max(0, seconds) * 1000;
    const busy = () => this.#io !== null && (this.#toWrite.length > 0 || this.#toFinish.length > 0 || this.unwritten > 0 || !this.#syncing);
    while (busy()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, Math.min(remaining, 2)));
    }
    return true;
  }

  /**
   * At process exit: write the events not yet on disk, synchronously. Skipped when
   * the disk has not answered the I/O chain for 2 s (a hung disk would hold the exit);
   * those are counted as not written.
   */
  writeAtExit(): void {
    if (this.closed) return;
    const waiting = this.entries.filter((e) => !e.done && (e.state === "memory" || e.state === "writing"));
    if (!waiting.length) return;
    if (this.#io && Date.now() - this.#ioSince > 2000) {
      this.unwrittenAtExit += waiting.length;
      return;
    }
    let wrote = 0;
    try {
      for (const entry of waiting) {
        if (entry.state === "writing" && fs.existsSync(path.join(this.dir, entry.id + ".pending"))) {
          entry.state = "disk";
          continue;
        }
        // A write under way on the thread pool may or may not finish before the
        // process ends: this copy goes under a new name (nomi gives the same bytes
        // the same receipt, so a second copy adds nothing).
        const id = entry.state === "writing" ? randomBytes(16).toString("hex") : entry.id;
        this.#writeSync(id + ".tmp", entry.frame ?? frame(entry.kind, entry.payload));
        fs.renameSync(path.join(this.dir, id + ".tmp"), path.join(this.dir, id + ".pending"));
        entry.state = "disk";
        wrote += 1;
      }
      if (wrote) this.#syncDir();
    } catch {
      this.unwrittenAtExit += waiting.filter((e) => e.state !== "disk").length;
    }
    this.writtenAtExit += wrote;
  }

  /** Whether events are still waiting to be written (they are written at exit). */
  get unwritten(): number {
    return this.entries.filter((e) => e.state === "memory" || e.state === "writing").length;
  }

  status(): Record<string, unknown> {
    return {
      pending: this.entries.length,
      rejected: this.rejected,
      uncertain: this.uncertain,
      recovered_pending_initial: this.recoveredPending,
      partial: this.partial,
      journal_bytes: this.bytesUsed,
      journal_records: this.#sizes.size,
      poisoned: this.poisoned,
      memory_only: this.entries.filter((e) => e.state === "memory_only").length,
      acknowledged: this.acknowledged,
      owner_pid: this.pid,
      ownership: this.closed ? "released" : "exclusive",
    };
  }

  /**
   * Release the spool: the lock and the directory. Events not finished stay on disk.
   * With events still waiting for their write (the disk is slow), the spool stays
   * held and they are written at exit instead.
   */
  async close(): Promise<boolean> {
    if (this.closed) return true;
    if (this.unwritten && !this.poisoned) {
      // Released once the writes still under way are done (or at exit).
      this.#releaseWhenIdle = true;
      return false;
    }
    await this.release();
    return true;
  }

  /**
   * Release the lock and the directory now, whatever is still waiting. Off the event
   * loop (`atExit`: synchronously, the process is ending); a sync under way finishes
   * before the directory is closed.
   */
  release(atExit = false): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    live.delete(this);
    const lockFd = this.#lockFd;
    const dirFd = this.#dirFd;
    const lockPath = path.join(this.dir, "owner.lock");
    if (atExit) {
      this.#unlockSync();
      try {
        fs.closeSync(dirFd);
      } catch {
        // Closed already.
      }
      return Promise.resolve();
    }
    const closeDir = () => fs.close(dirFd, () => undefined);
    if (this.#io) this.#closeDirAfterSync = closeDir;
    else closeDir();
    // Only our own lock: one that is not ours any more is left alone.
    return new Promise<void>((resolve) => {
      fs.fstat(lockFd, (e1, held) => {
        fs.lstat(lockPath, (e2, now) => {
          const ours = !e1 && !e2 && held.ino === now.ino && held.dev === now.dev;
          const done = () => fs.close(lockFd, () => resolve());
          if (ours) fs.unlink(lockPath, done);
          else done();
        });
      });
    });
  }
}

function sameRecord(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const key of keys) if (a[key] !== b[key]) return false;
  return true;
}
