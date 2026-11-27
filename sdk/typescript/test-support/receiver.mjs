// A real nomi receiver for tests: started from this checkout's build, written to a
// private temporary folder, stopped by the test. Nothing here talks to anything but
// 127.0.0.1.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SDK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CHECKOUT = resolve(SDK_ROOT, "../..");
export const TOKEN = "x".repeat(32);

// Ports other things on this machine use; never chosen for a test.
const AVOID = [[4330, 4365], [4400, 4499], [8750, 8799], [8851, 8873]];

/** A port nothing is listening on (bound to 0, read, released). */
export async function freePort() {
  for (;;) {
    const port = await new Promise((done, fail) => {
      const server = createServer();
      server.once("error", fail);
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address();
        server.close(() => done(port));
      });
    });
    if (!AVOID.some(([low, high]) => port >= low && port <= high)) return port;
  }
}

/** A fresh private folder for one test; `cleanup()` removes it. */
export function temporaryFolder(label = "nomi-ts-") {
  const folder = mkdtempSync(join(tmpdir(), label));
  return { folder, cleanup: () => rmSync(folder, { recursive: true, force: true }) };
}

function built(name, env) {
  if (process.env[env]) return existsSync(process.env[env]) ? process.env[env] : null;
  const target = join(CHECKOUT, "bin", name);
  if (existsSync(join(CHECKOUT, "cmd", name)) && spawnSync("go", ["version"]).status === 0) {
    const build = spawnSync("go", ["build", "-o", target, "./cmd/" + name], { cwd: CHECKOUT, stdio: "inherit" });
    return build.status === 0 ? target : null;
  }
  const found = spawnSync("which", [name], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : null;
}

const programs = {};
/**
 * The `nomi-receiver` program: NOMI_RECEIVER if set, else built from this checkout
 * with Go, else `nomi-receiver` on PATH; null when there is none (tests then skip).
 * `npm test` builds it once and sets NOMI_RECEIVER for every test file.
 */
export function receiverProgram() {
  return (programs.receiver ??= built("nomi-receiver", "NOMI_RECEIVER"));
}

/** The `nomi` program (CLI, viewer and API), found the same way through NOMI_BIN. */
export function nomiProgram() {
  return (programs.nomi ??= built("nomi", "NOMI_BIN"));
}

function firstLine(child, what) {
  return new Promise((done, fail) => {
    let out = "";
    let err = "";
    const timer = setTimeout(() => fail(new Error(`${what}: not ready after 15 s\n${err}`)), 15000);
    child.stderr.on("data", (chunk) => (err += chunk));
    child.stdout.on("data", (chunk) => {
      out += chunk;
      const at = out.indexOf("\n");
      if (at >= 0) {
        clearTimeout(timer);
        done(out.slice(0, at).trim());
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      fail(new Error(`${what}: exited ${code} before it was ready\n${err}`));
    });
  });
}

function stopped(child, signal) {
  return new Promise((done) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return done();
    child.once("exit", () => done());
    child.kill(signal);
  });
}

/**
 * The receiver alone, writing its receipt journal under `folder`:
 *
 *   const receiver = await Receiver.start(folder);
 *   ... run an agent against receiver.endpoint with receiver.tokenFile ...
 *   const view = await receiver.inspect();   // stops it, then reads the journal
 *
 * `inspect()` returns what the receiver stored: `receipts` (every accepted request,
 * byte for byte) and `operations` (one per span ID, with its state).
 */
export class Receiver {
  static async start(folder, options = {}) {
    const receiver = new Receiver(folder, options);
    await receiver.start();
    return receiver;
  }

  constructor(folder, options = {}) {
    this.program = receiverProgram();
    if (!this.program) throw new Error("no nomi-receiver program: set NOMI_RECEIVER");
    this.directory = join(folder, "receipts");
    this.tokenFile = join(folder, "token");
    this.token = options.token ?? TOKEN;
    this.content = options.content ?? null;
    // `address` fixes the listen address (default 127.0.0.1:0); `args` are extra
    // receiver flags, such as -accept-host.
    this.address = options.address;
    this.args = options.args ?? [];
    writeFileSync(this.tokenFile, this.token, { mode: 0o600 });
    this.process = null;
  }

  async start() {
    const args = ["-output", this.directory, "-token-file", this.tokenFile, "-listen", this.address ?? "127.0.0.1:0", ...this.args];
    if (this.content) args.push("-content", this.content);
    this.process = spawn(this.program, args, { stdio: ["ignore", "pipe", "pipe"] });
    this.address = await firstLine(this.process, "nomi-receiver");
    this.endpoint = "http://" + this.address;
    this.port = Number(this.address.split(":")[1]);
  }

  async stop(options = {}) {
    await stopped(this.process, options.kill ? "SIGKILL" : "SIGTERM");
  }

  async inspect() {
    await this.stop();
    const result = spawnSync(this.program, ["-output", this.directory, "-inspect"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
    if (result.status !== 0) throw new Error("nomi-receiver -inspect failed: " + result.stderr);
    return JSON.parse(result.stdout);
  }
}

/**
 * A whole nomi home (receiver, importer, database, API), for reading runs back the
 * way the viewer, CLI and MCP tools read them:
 *
 *   const home = await Home.start(folder);
 *   ... run an agent against home.endpoint with home.tokenFile ...
 *   const runs = await home.runs();            // waits until the runs are readable
 *   const steps = await home.activity(trace);  // the run's operations, in tree order
 *   await home.stop();
 */
export class Home {
  static async start(folder, options = {}) {
    const home = new Home(folder, options);
    await home.start();
    return home;
  }

  constructor(folder, options = {}) {
    this.program = nomiProgram();
    if (!this.program || !receiverProgram()) throw new Error("no nomi program: set NOMI_BIN and NOMI_RECEIVER");
    this.home = join(folder, "home");
    this.source = options.source ?? "test-source";
    this.content = options.content ?? null;
    // Fixed ports instead of free ones, and extra configure flags (such as
    // -receiver-accept-host), for tests that need them.
    this.viewerPort = options.viewerPort;
    this.port = options.port;
    this.configureArgs = options.configureArgs ?? [];
    this.process = null;
    this.log = "";
  }

  cli(...args) {
    const [command, ...rest] = args;
    const result = spawnSync(this.program, [command, "-home", this.home, ...rest], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, PATH: dirname(receiverProgram()) + ":" + process.env.PATH },
    });
    if (result.status !== 0) throw new Error(`nomi ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
    return result.stdout;
  }

  async start() {
    if (!existsSync(join(this.home, "config.json"))) {
      mkdirSync(dirname(this.home), { recursive: true });
      this.viewerPort ??= await freePort();
      this.port ??= await freePort();
      this.cli("init", "-listen", `127.0.0.1:${this.viewerPort}`);
      const configure = ["configure", "-mode", "sdk", "-source", this.source, "-receiver-listen", `127.0.0.1:${this.port}`, ...this.configureArgs];
      if (this.content) configure.push("-content", this.content);
      this.cli(...configure);
    }
    this.endpoint = `http://127.0.0.1:${this.port}`;
    this.tokenFile = join(this.home, "write-token");
    this.process = spawn(this.program, ["start", "-home", this.home], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PATH: dirname(receiverProgram()) + ":" + process.env.PATH },
    });
    this.process.stdout.on("data", (chunk) => (this.log += chunk));
    this.process.stderr.on("data", (chunk) => (this.log += chunk));
    const deadline = Date.now() + 20000;
    for (;;) {
      if (this.process.exitCode !== null) throw new Error("nomi start exited:\n" + this.log);
      try {
        const reply = await fetch(this.endpoint + "/inspector/v1/status", { headers: { Authorization: "Bearer " + this.writeToken() } });
        if (reply.status === 200) break;
      } catch {
        // not listening yet
      }
      if (Date.now() > deadline) throw new Error("nomi start: receiver not ready after 20 s:\n" + this.log);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /**
   * A read command (`explain`, `step`, `failures`, `producers`, ...), parsed. The
   * home answers HTTP 409 for a run whose summary it is rebuilding (more of the run
   * has just been imported); that is retried for up to 20 s.
   */
  async read(...args) {
    const deadline = Date.now() + 20000;
    for (;;) {
      try {
        return JSON.parse(this.cli(...args));
      } catch (error) {
        if (!/HTTP 409/.test(String(error.message)) || Date.now() > deadline) throw error;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  /** The home's write token, for requests a test makes itself. Never print it. */
  writeToken() {
    return readFileSync(this.tokenFile, "utf8").trim();
  }

  /** One API resource, as `nomi inspect -resource` returns it. */
  resource(path) {
    return JSON.parse(this.cli("inspect", "-resource", path));
  }

  /**
   * Every run, once the home has imported everything its receiver accepted, at least
   * `atLeast` runs are readable and none is still being built. Call it after the
   * producer has closed (its events are then all in the receiver's journal).
   */
  async runs(atLeast = 1, timeout = 20000) {
    const deadline = Date.now() + timeout;
    for (;;) {
      let items = [];
      let settled = false;
      try {
        // What the receiver has accepted, against what the importer has read. The
        // receiver answers once a request is written and publishes committed.json after
        // its background sync, so everything accepted is committed only once the
        // journal file has no tail beyond it.
        const accepted = Number(JSON.parse(readFileSync(join(this.home, "receipts/committed.json"), "utf8")).size);
        const written = statSync(join(this.home, "receipts/receipts.airj")).size;
        const status = this.resource("/api/v1/status").status ?? {};
        const imported = Math.min(...(status.receipt_inputs ?? []).map((input) => Number(input.receipt_offset)));
        items = this.resource("/api/v2/sdk/runs?order=asc&limit=100").items ?? [];
        const after = this.resource("/api/v1/status").status ?? {};
        settled =
          written === accepted &&
          imported >= accepted &&
          Number(status.sdk_pending_projections ?? 1) === 0 &&
          Number(after.sdk_pending_projections ?? 1) === 0 &&
          after.sdk_current_projections === status.sdk_current_projections &&
          items.every((run) => run.freshness?.state === "current");
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      if (settled && items.length >= atLeast) return items;
      if (Date.now() > deadline) throw new Error(`only ${items.length} of ${atLeast} runs readable and settled after ${timeout} ms`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  run(trace) {
    return this.resource(`/api/v2/sdk/run?source=${this.source}&trace=${trace}`);
  }

  /** The run's operations in tree order. */
  activity(trace) {
    const items = [];
    let cursor = "";
    do {
      const page = this.resource(`/api/v2/sdk/activity?source=${this.source}&trace=${trace}&limit=100${cursor ? "&cursor=" + encodeURIComponent(cursor) : ""}`);
      items.push(...(page.items ?? []));
      cursor = page.next_cursor ?? "";
    } while (cursor);
    return items;
  }

  operation(trace, id) {
    return this.resource(`/api/v2/sdk/operation?source=${this.source}&trace=${trace}&id=${encodeURIComponent(id)}`);
  }

  async stop() {
    await stopped(this.process, "SIGTERM");
  }
}
