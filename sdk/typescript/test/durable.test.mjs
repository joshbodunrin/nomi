// Durable delivery: the spool on disk, kept until nomi's answer says synced; across an
// outage, a dropped connection, process exit and a crash; its bounds, ownership and
// permission checks; loss that is counted and said; and the spool the Python SDK
// writes, which this SDK refuses (and the reverse). The TypeScript counterparts of the
// Python suite's test_durable.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { Client, Observer, setNoticeSink } from "runnomi-sdk";

import { pythonEnv, pythonJson, pythonProgram } from "../test-support/python.mjs";
import { Receiver, receiverProgram, SDK_ROOT, temporaryFolder, TOKEN } from "../test-support/receiver.mjs";
import { closedPort } from "../test-support/servers.mjs";

const needsReceiver = receiverProgram() ? false : "needs the nomi-receiver program: set NOMI_RECEIVER to its path";
const needsPython = pythonProgram() ? false : "needs the Python SDK's environment: set NOMI_PYTHON";
const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
const span = (i) => (i + 1).toString(16).padStart(16, "0");
const sendSome = (client, n = 5, trace = "a") => {
  for (let i = 0; i < n; i++) client.lifecycle("start", trace.repeat(32), span(i));
};
const durable = (spool, extra = {}) => ({ delivery: "durable", spoolDirectory: spool, source: "local-sdk", retries: 0, ...extra });
const records = (spool, suffix = "pending") => fs.readdirSync(spool).filter((n) => n.endsWith("." + suffix));
const until = async (check, seconds = 5) => {
  const end = Date.now() + seconds * 1000;
  while (!check()) {
    if (Date.now() > end) throw new Error("condition not met in time");
    await sleep(0.01);
  }
};

let said = [];
before(() => setNoticeSink((line) => said.push(line)));
afterEach(() => (said = []));
after(() => setNoticeSink(null));

/** A stand-in receiver whose answers the test scripts; `requests` is what it got. */
async function scripted(answer) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      const seen = { path: request.url, headers: request.headers, body: Buffer.concat(chunks) };
      requests.push(seen);
      const [status, headers, body] = answer(seen, requests.length);
      response.writeHead(status, { "content-length": Buffer.byteLength(body), ...headers });
      response.end(body);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { requests, endpoint: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => server.close(done)) };
}
const accept = (seen) => [200, { "nomi-synced-to-disk": "true", "content-type": "application/json" }, seen.path.startsWith("/v1/traces") ? "" : '{"version":1,"durable":true}'];

/** A node process using the built SDK; `script` runs with `Client`, `endpoint`, `spool`, `TOKEN` in scope. */
function child(script, env) {
  const source = `import { Client, Observer } from "runnomi-sdk"; const { endpoint, spool, TOKEN } = process.env; ${script}`;
  return spawn(process.execPath, ["--input-type=module", "-e", source], { cwd: SDK_ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
}
const ended = (process) =>
  new Promise((done) => {
    let out = "";
    let err = "";
    process.stdout.on("data", (c) => (out += c));
    process.stderr.on("data", (c) => (err += c));
    process.once("exit", (code, signal) => done({ code, signal, out, err }));
  });

describe("kept on disk until nomi says synced", { skip: needsReceiver }, () => {
  test("an outage keeps every event; a new process sends them and the spool empties", async () => {
    const { folder, cleanup } = temporaryFolder();
    const receiver = await Receiver.start(folder);
    try {
      const spool = join(folder, "spool");
      let client = new Client(receiver.endpoint, TOKEN, "durable", durable(spool));
      sendSome(client, 3);
      assert.equal(await client.flush(5), true);
      await receiver.stop();
      sendSome(client, 4, "b");
      const started = performance.now();
      assert.equal(await client.close(5), false);
      // Close stops at the first refused attempt: the events are on disk, not lost.
      assert.ok((performance.now() - started) / 1000 < 1, "close waited for an unreachable nomi");
      assert.equal(records(spool).length, 4);
      assert.deepEqual(said, [
        "nomi: 4 events from this process are kept in the durable spool (last failure: connection_refused); they are sent when a process next starts with this spool.",
      ]);
      await receiver.start();
      client = new Client(receiver.endpoint, TOKEN, "durable", durable(spool));
      assert.equal(client.diagnostics().journal.recovered_pending_initial, 4);
      assert.equal(await client.flush(5), true);
      assert.equal(await client.close(5), true);
      assert.deepEqual(records(spool), []);
      const view = await receiver.inspect();
      assert.equal(view.receipts.length, 7);
      const traces = new Set(view.receipts.map((r) => JSON.parse(Buffer.from(r.payload_base64 ?? r.payload, "base64")).trace_id));
      assert.deepEqual([...traces].sort(), ["a".repeat(32), "b".repeat(32)]);
    } finally {
      await receiver.stop();
      cleanup();
    }
  });

  test("spans and lifecycle events reach nomi whole, with client_durable on the wire", async () => {
    const { folder, cleanup } = temporaryFolder();
    const receiver = await Receiver.start(folder);
    try {
      const spool = join(folder, "spool");
      const observer = new Observer(new Client(receiver.endpoint, TOKEN, "durable", durable(spool)));
      await observer.client.operation("one", {}, async () => sleep(0.01));
      observer.observe("manual", { step: 1 }, () => 1);
      // flush waits for every answer (close stops at an answer slower than its wait,
      // which a loaded machine can give: each durable request is synced by the receiver).
      assert.equal(await observer.client.flush(10), true);
      await observer.close(5);
      const view = await receiver.inspect();
      assert.ok(view.operations.length >= 1);
      assert.ok(view.operations.every((op) => op.starts.length === 1 && op.terminals.length === 1), JSON.stringify(view.operations));
      const starts = view.receipts.filter((r) => r.signal === "lifecycle").map((r) => JSON.parse(Buffer.from(r.payload_base64, "base64")));
      assert.ok(starts.some((e) => e.metadata.client_durable === true));
    } finally {
      await receiver.stop();
      cleanup();
    }
  });
});

describe("the answer decides", () => {
  test("every request asks for the sync; an answer not synced to disk keeps the copy and is sent again", async () => {
    const { folder, cleanup } = temporaryFolder();
    const server = await scripted((seen, n) => (n === 1 ? [200, { "nomi-synced-to-disk": "false" }, '{"version":1,"durable":true}'] : accept(seen)));
    try {
      const spool = join(folder, "spool");
      const client = new Client(server.endpoint, TOKEN, "durable", durable(spool, { retries: 2 }));
      sendSome(client, 1);
      assert.equal(await client.flush(5), true);
      assert.equal(server.requests.length, 2);
      assert.ok(server.requests.every((r) => r.headers["nomi-sync"] === "required"));
      assert.equal(server.requests[0].body.toString(), server.requests[1].body.toString());
      await client.close(1);
      assert.deepEqual(records(spool), []);
    } finally {
      await server.stop();
      cleanup();
    }
  });

  test("a 429 at close: resent within close's wait as without a spool, never longer; what is left stays on disk, said", async () => {
    const { folder, cleanup } = temporaryFolder();
    const server = await scripted(() => [429, { "retry-after": "1" }, ""]);
    try {
      const spool = join(folder, "spool");
      const client = new Client(server.endpoint, TOKEN, "durable", durable(spool, { retries: 2 }));
      sendSome(client, 3);
      const started = performance.now();
      assert.equal(await client.close(5), false);
      const held = (performance.now() - started) / 1000;
      // Loopback: close waits 0.25 s for an answer (plus the attempt's own time).
      assert.ok(held < 1.0, `close held ${held.toFixed(2)} s`);
      await until(() => records(spool).length === 3);
      assert.match(said.at(-1), /^nomi: 3 events from this process are kept in the durable spool \(last failure: http_rejection, HTTP 429\); they are sent when a process next starts with this spool\.$/);
    } finally {
      await server.stop();
      cleanup();
    }
  });

  test("a refusal keeps the record for review (rejected), a partial one as uncertain", async () => {
    const { folder, cleanup } = temporaryFolder();
    const server = await scripted((seen) => (seen.path.startsWith("/v1/traces") ? [200, { "nomi-synced-to-disk": "true" }, Buffer.from([0x0a, 0x02, 0x08, 0x01])] : [400, {}, ""]));
    try {
      const spool = join(folder, "spool");
      const client = new Client(server.endpoint, TOKEN, "durable", durable(spool));
      sendSome(client, 2);
      client.completed("a".repeat(32), span(0), "", "2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", { type: "op" });
      assert.equal(await client.flush(5), false);
      await client.close(1);
      await until(() => records(spool, "rejected").length === 2 && records(spool, "uncertain").length === 1);
      assert.equal(client.diagnostics().journal.rejected, 2);
      assert.equal(client.diagnostics().journal.uncertain, 1);
    } finally {
      await server.stop();
      cleanup();
    }
  });
});

describe("with the settings unset nothing changes", () => {
  test("no spool, no sync header, client_durable false: the same requests as before durable delivery existed", async () => {
    const server = await scripted(accept);
    try {
      const client = new Client(server.endpoint, TOKEN, "plain");
      assert.equal(client.delivery, "async");
      assert.equal(client.durable, false);
      sendSome(client, 2);
      client.completed("a".repeat(32), span(0), "", "2026-01-01T00:00:00Z", "2026-01-01T00:00:01Z", client.metadata({ type: "op" }));
      assert.equal(await client.close(2), true);
      assert.equal(client.diagnostics().client_durable, false);
      assert.equal(client.diagnostics().journal, null);
      for (const request of server.requests) {
        assert.deepEqual(Object.keys(request.headers).sort(), ["authorization", "connection", "content-length", "content-type", "host"]);
      }
      const span0 = server.requests.find((r) => r.path === "/v1/traces").body.toString("latin1");
      assert.match(span0, /"client_durable":false/);
    } finally {
      await server.stop();
    }
  });
});

describe("bounds and loss", () => {
  test("a full spool keeps none of the rest: counted, reported to nomi and said at close", async () => {
    const { folder, cleanup } = temporaryFolder();
    let down = true;
    const server = await scripted((seen) => (down ? [503, {}, ""] : accept(seen)));
    try {
      const spool = join(folder, "spool");
      let client = new Client(server.endpoint, TOKEN, "durable", durable(spool, { journalRecords: 2 }));
      sendSome(client, 4);
      assert.equal(client.diagnostics().synchronized, 2);
      assert.equal(client.diagnostics().not_retained, 2);
      await client.close(1);
      assert.match(said.join("\n"), /2 events from this process are kept in the durable spool.*; 2 events from this process were not kept \(the spool was full/);
      // The next client (nomi up) reports what was not retained, as Python does.
      down = false;
      server.requests.length = 0;
      client = new Client(server.endpoint, TOKEN, "durable", durable(spool, { journalRecords: 8 }));
      await client.flush(5);
      sendSome(client, 1, "c"); // spool full again only after delivery frees it
      await client.flush(5);
      client.count("dropped");
      sendSome(client, 1, "d");
      assert.equal(await client.flush(5), false);
      await client.close(1);
      const reports = server.requests
        .filter((r) => r.path.startsWith("/inspector"))
        .flatMap((r) => {
          const body = JSON.parse(r.body);
          return body.events ?? [body];
        })
        .filter((e) => e.metadata.coverage_loss);
      assert.deepEqual(reports.map((e) => [e.metadata.coverage_loss.not_retained, e.metadata.client_durable]), [[1, true]]);
    } finally {
      await server.stop();
      cleanup();
    }
  });

  test("the byte bound and the hard bounds of the options", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      const spool = join(folder, "spool");
      const client = new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool, { journalBytes: 65536, maxEventBytes: 32768 }));
      const big = { blob: "x".repeat(20000) };
      for (let i = 0; i < 4; i++) client.lifecycle("start", "a".repeat(32), span(i), "", big);
      assert.equal(client.diagnostics().not_retained, 2);
      await client.close(0);
      for (const bad of [{ journalBytes: 1024 }, { journalRecords: 0 }, { journalRecords: 5000 }, { recoveryBatch: 0 }]) {
        assert.throws(() => new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(join(folder, "other"), bad)), RangeError);
      }
      assert.throws(() => new Client(`http://127.0.0.1:1`, TOKEN, "p", { delivery: "durable" }), /requires explicit spool_directory/);
      assert.throws(() => new Client(`http://127.0.0.1:1`, TOKEN, "p", { spoolDirectory: spool }), /spool options require durable delivery/);
      assert.throws(() => new Client(`http://127.0.0.1:1`, TOKEN, "p", { delivery: "eventually" }), /delivery must be async\/durable/);
    } finally {
      cleanup();
    }
  });
});

describe("ownership and permissions", () => {
  test("one owner at a time; a dead owner's spool is taken over", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      const spool = join(folder, "spool");
      const first = new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool));
      assert.throws(() => new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool)), /spool already owned/);
      const other = await ended(child(`try { new Client("http://127.0.0.1:1", TOKEN, "durable", { delivery: "durable", spoolDirectory: spool, source: "local-sdk" }); } catch (e) { console.log(e.message); }`, { spool, TOKEN }));
      assert.match(other.out, /spool already owned/);
      await first.close(0);
      // A process killed while it owns the spool leaves its lock; the next one takes it.
      const killed = child(`const c = new Client("http://127.0.0.1:1", TOKEN, "durable", { delivery: "durable", spoolDirectory: spool, source: "local-sdk" }); for (let i = 0; i < 3; i++) c.lifecycle("start", "e".repeat(32), String(i + 1).padStart(16, "0")); setTimeout(() => console.log("ready"), 300); setInterval(() => {}, 1000);`, { spool, TOKEN });
      await new Promise((done) => killed.stdout.once("data", done));
      killed.kill("SIGKILL");
      await ended(killed);
      assert.ok(fs.existsSync(join(spool, "owner.lock")));
      const next = new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool));
      assert.equal(next.diagnostics().journal.recovered_pending_initial, 3);
      await next.close(0);
    } finally {
      cleanup();
    }
  });

  test("private directory and files only; a changed binding is refused; a rotated token is allowed by name", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      const make = (dir, extra = {}, token = TOKEN, producer = "durable") => new Client(`http://127.0.0.1:1`, token, producer, durable(dir, extra));
      assert.throws(() => make("relative/spool"), /absolute private directory/);
      const open = join(folder, "open");
      fs.mkdirSync(open, { mode: 0o755 });
      fs.chmodSync(open, 0o755);
      assert.throws(() => make(open), /mode 0700/);
      const linked = join(folder, "linked");
      fs.symlinkSync(open, linked);
      assert.throws(() => make(linked), /absolute private directory/);
      assert.throws(() => make(join(folder, "missing", "spool")), /could not be created \(ENOENT\)/);
      const spool = join(folder, "spool");
      const client = make(spool);
      sendSome(client, 2);
      await client.close(0);
      await until(() => records(spool).length === 2 && !fs.existsSync(join(spool, "owner.lock")));
      for (const changed of [() => make(spool, { source: "other" }), () => make(spool, {}, TOKEN, "other"), () => make(spool, {}, "y".repeat(32))]) {
        assert.throws(changed, /mismatch/);
      }
      await make(spool, { rotateToken: true }, "y".repeat(32)).close(0);
      const [record] = records(spool);
      fs.chmodSync(join(spool, record), 0o644);
      assert.throws(() => make(spool, {}, "y".repeat(32)), /private regular files/);
      fs.chmodSync(join(spool, record), 0o600);
      fs.writeFileSync(join(spool, "stray.txt"), "x", { mode: 0o600 });
      assert.throws(() => make(spool, {}, "y".repeat(32)), /unrecognized journal entry/);
      fs.unlinkSync(join(spool, "stray.txt"));
      const raw = fs.readFileSync(join(spool, record));
      raw[raw.length - 1] ^= 1;
      fs.writeFileSync(join(spool, record), raw);
      assert.throws(() => make(spool, {}, "y".repeat(32)), /corruption/);
      assert.equal(records(spool).length, 2, "a corrupt record is never skipped or removed");
    } finally {
      cleanup();
    }
  });
});

describe("process exit and crashes", () => {
  test("process.exit() mid-run: events not yet written are written at exit and sent by the next process", { skip: needsReceiver }, async () => {
    const { folder, cleanup } = temporaryFolder();
    const receiver = await Receiver.start(folder);
    try {
      const spool = join(folder, "spool");
      await receiver.stop();
      const run = await ended(
        child(`const c = new Client(endpoint, TOKEN, "durable", { delivery: "durable", spoolDirectory: spool, source: "local-sdk" }); for (let i = 0; i < 20; i++) c.lifecycle("start", "f".repeat(32), String(i + 1).padStart(16, "0")); process.exit(3);`, {
          spool,
          TOKEN,
          endpoint: receiver.endpoint,
        }),
      );
      assert.equal(run.code, 3);
      assert.equal(run.err, "");
      assert.equal(records(spool).length, 20);
      assert.deepEqual(records(spool, "tmp"), []);
      await receiver.start();
      const client = new Client(receiver.endpoint, TOKEN, "durable", durable(spool));
      assert.equal(await client.flush(5), true);
      await client.close(1);
      assert.equal((await receiver.inspect()).receipts.length, 20);
    } finally {
      await receiver.stop();
      cleanup();
    }
  });

  test("a record cut short by a crash is kept as partial and said; a whole unpublished one is sent", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      const spool = join(folder, "spool");
      const client = new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool));
      sendSome(client, 2);
      await client.close(0);
      await until(() => records(spool).length === 2 && !fs.existsSync(join(spool, "owner.lock")));
      const [one, two] = records(spool);
      fs.renameSync(join(spool, one), join(spool, one.replace(".pending", ".tmp")));
      const raw = fs.readFileSync(join(spool, two));
      fs.writeFileSync(join(spool, two.replace(".pending", ".tmp")), raw.subarray(0, 50), { mode: 0o600 });
      fs.unlinkSync(join(spool, two));
      said = [];
      const next = new Client(`http://127.0.0.1:1`, TOKEN, "durable", durable(spool));
      assert.equal(next.diagnostics().journal.recovered_pending_initial, 1);
      assert.equal(next.diagnostics().journal.partial, 1);
      assert.deepEqual(said, ["nomi: 1 events in the durable spool were cut short by a crash and cannot be sent; they are not in nomi."]);
      await next.close(0);
    } finally {
      cleanup();
    }
  });
});

describe("a disk that fails", () => {
  test("a write error turns durable delivery off for the process, said once; nomi still gets the events", async () => {
    const { folder, cleanup } = temporaryFolder();
    const server = await scripted(accept);
    const open = fs.promises.open;
    try {
      const spool = join(folder, "spool");
      const client = new Client(server.endpoint, TOKEN, "durable", durable(spool));
      fs.promises.open = async () => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      };
      sendSome(client, 3);
      await until(() => client.diagnostics().journal.poisoned);
      sendSome(client, 2, "b");
      assert.equal(await client.flush(5), false);
      fs.promises.open = open;
      assert.equal(await client.close(1), false);
      assert.deepEqual(said, [
        "nomi: the durable spool could not be written (ENOSPC); from now on events from this process are held in memory only, and those nomi has not taken by exit are lost (said then).",
      ]);
      const events = server.requests.flatMap((r) => {
        const body = JSON.parse(r.body);
        return body.events ?? [body];
      });
      assert.equal(events.length, 5);
    } finally {
      fs.promises.open = open;
      await server.stop();
      cleanup();
    }
  });

  test("a folder made unwritable mid-run: the same, and what nomi could not take is said as lost", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      const spool = join(folder, "spool");
      const client = new Client(`http://127.0.0.1:${await closedPort()}`, TOKEN, "durable", durable(spool));
      sendSome(client, 1);
      await until(() => records(spool).length === 1);
      fs.chmodSync(spool, 0o500);
      sendSome(client, 3, "b");
      await until(() => client.diagnostics().journal.poisoned);
      await client.close(1);
      assert.match(said.join("\n"), /could not be written \(EACCES\)/);
      assert.match(said.at(-1), /1 events from this process are kept in the durable spool.*; 3 events from this process were not kept \(the spool could not be written \(EACCES\)\); they are not in nomi\./);
    } finally {
      fs.chmodSync(join(folder, "spool"), 0o700);
      cleanup();
    }
  });
});

describe("setup from the environment", () => {
  const env = (extra) => {
    const saved = { ...process.env };
    Object.assign(process.env, extra);
    return () => {
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    };
  };

  test("NOMI_SPOOL_DIR and NOMI_SOURCE turn durable delivery on; either alone or a bad folder: not recording, said", async () => {
    const { folder, cleanup } = temporaryFolder();
    const tokenFile = join(folder, "token");
    fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
    const base = { NOMI_ENABLED: "1", NOMI_ENDPOINT: "http://127.0.0.1:1", NOMI_TOKEN_FILE: tokenFile };
    let restore = env({ ...base, NOMI_SPOOL_DIR: join(folder, "spool"), NOMI_SOURCE: "local-sdk" });
    try {
      const observer = Observer.fromEnv("durable");
      assert.equal(observer.setup, "enabled");
      assert.equal(observer.client.delivery, "durable");
      assert.equal(observer.client.diagnostics().client_durable, true);
      await observer.close(0);
      restore();
      restore = env({ ...base, NOMI_SPOOL_DIR: join(folder, "spool2") });
      assert.equal(Observer.fromEnv("durable").setup, "setup_failed");
      assert.equal(said.at(-1), "nomi: not recording (NOMI_SPOOL_DIR needs NOMI_SOURCE (the receiver's source name))");
      restore();
      fs.mkdirSync(join(folder, "shut"), { mode: 0o500 });
      restore = env({ ...base, NOMI_SPOOL_DIR: join(folder, "shut"), NOMI_SOURCE: "local-sdk" });
      assert.equal(Observer.fromEnv("durable").setup, "setup_failed");
      assert.equal(said.at(-1), "nomi: not recording (setup failed: durable spool: spool_directory must be owned by this user with mode 0700)");
    } finally {
      restore();
      cleanup();
    }
  });
});

describe("the Python SDK's spool, and this SDK's spool in Python", { skip: needsPython }, () => {
  const python = (source, input) => pythonJson(source, input);

  test("each SDK refuses the other's spool with one clear line", async () => {
    const { folder, cleanup } = temporaryFolder();
    try {
      // Python writes a spool (an event kept while nomi is down); TypeScript refuses it.
      const pySpool = join(folder, "py-spool");
      python(
        `import json, sys, hashlib
from nomi.journal import Journal
args = json.load(sys.stdin)
j = Journal(args["spool"], dict(endpoint="http://127.0.0.1:1", source="local-sdk", producer="durable", credential_sha256=hashlib.sha256(args["token"].encode()).hexdigest()))
j.append("lifecycle", b'{"x":1}')
j.close()
print("{}")`,
        { spool: pySpool, token: TOKEN },
      );
      assert.throws(
        () => new Client("http://127.0.0.1:1", TOKEN, "durable", durable(pySpool)),
        /^SpoolRefused: this spool was written by the nomi Python SDK; a TypeScript process cannot use it: give this process its own spool directory$/,
      );
      // Its files are untouched.
      assert.equal(records(pySpool).length, 1);
      const tokenFile = join(folder, "token");
      fs.writeFileSync(tokenFile, TOKEN, { mode: 0o600 });
      const run = await ended(
        child(`Observer.fromEnv("durable");`, { NOMI_ENABLED: "1", NOMI_ENDPOINT: "http://127.0.0.1:1", NOMI_TOKEN_FILE: tokenFile, NOMI_SPOOL_DIR: pySpool, NOMI_SOURCE: "local-sdk" }),
      );
      assert.equal(
        run.err,
        "nomi: not recording (setup failed: durable spool: this spool was written by the nomi Python SDK; a TypeScript process cannot use it: give this process its own spool directory)\n",
      );

      // TypeScript writes a spool; Python refuses it, from its client and from its setup.
      const tsSpool = join(folder, "ts-spool");
      const client = new Client("http://127.0.0.1:1", TOKEN, "durable", durable(tsSpool));
      sendSome(client, 1);
      await client.close(0);
      await until(() => records(tsSpool).length === 1);
      const refused = python(
        `import json, sys
from nomi import Client
args = json.load(sys.stdin)
try:
    Client("http://127.0.0.1:1", args["token"], "durable", delivery="durable", spool_directory=args["spool"], source="local-sdk")
except ValueError as e:
    print(json.dumps({"type": type(e).__name__, "message": str(e)}))`,
        { spool: tsSpool, token: TOKEN },
      );
      assert.deepEqual(refused, {
        type: "SpoolRefused",
        message: "this spool was written by the nomi TypeScript SDK; a Python process cannot use it: give this process its own spool directory",
      });
      const setup = spawnSync(pythonProgram(), ["-c", "from nomi import Observer; Observer.from_env('durable')"], {
        encoding: "utf8",
        env: pythonEnv({ NOMI_ENABLED: "1", NOMI_ENDPOINT: "http://127.0.0.1:1", NOMI_TOKEN_FILE: tokenFile, NOMI_SPOOL_DIR: tsSpool, NOMI_SOURCE: "local-sdk" }),
      });
      assert.equal(setup.status, 0);
      assert.equal(
        setup.stderr,
        "nomi: not recording (setup failed: durable spool: this spool was written by the nomi TypeScript SDK; a Python process cannot use it: give this process its own spool directory)\n",
      );
      assert.equal(records(tsSpool).length, 1);
    } finally {
      cleanup();
    }
  });
});
