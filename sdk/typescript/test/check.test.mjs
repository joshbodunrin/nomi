// The connection check, `npx nomi-check` (dist/cjs/check.js), against real receivers
// and nomi-testnet's proxies on 127.0.0.1 (ports 5560-5599; no real network, no
// installed certificate: the test CA lives in the test's temporary folder and is
// trusted only through NODE_EXTRA_CA_CERTS for that one process). The Python SDK's
// tests/test_check.py runs the same cases; "the two checks line up" below runs both on
// the same receivers and compares their keys and JSON shape.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { after, describe, test } from "node:test";

import { CHECKOUT, Receiver, SDK_ROOT, receiverProgram, temporaryFolder } from "../test-support/receiver.mjs";
import { pythonEnv, pythonProgram } from "../test-support/python.mjs";

const CHECK = join(SDK_ROOT, "dist/cjs/check.js");
const { KEYS } = await import(CHECK);
const TESTNET = join(CHECKOUT, "tools/testnet");
const haveGo = spawnSync("go", ["version"]).status === 0;
const skip = !receiverProgram() ? "needs the nomi-receiver program" : false;
const skipNet = skip || (!existsSync(TESTNET) || !haveGo ? "needs Go and this checkout's tools/testnet" : false);

const taken = new Set();
/** A free port in this file's range, 5560-5599, not handed out before. */
async function port() {
  for (let p = 5560; p < 5600; p++) {
    if (taken.has(p)) continue;
    const free = await new Promise((done) => {
      const server = createServer();
      server.once("error", () => done(false));
      server.listen(p, "127.0.0.1", () => server.close(() => done(true)));
    });
    if (free) {
      taken.add(p);
      return p;
    }
  }
  throw new Error("no free port in 5560-5599");
}

const stops = [];
after(async () => {
  for (const stop of stops.reverse()) await stop();
});

async function receiver(folder, { token = "k".repeat(40), acceptHosts = [] } = {}) {
  mkdirSync(folder, { recursive: true });
  const p = await port();
  const r = await Receiver.start(folder, {
    token: token + "\n",
    address: `127.0.0.1:${p}`,
    args: acceptHosts.map((h) => `-accept-host=${h.replace("{port}", String(p))}`),
  });
  stops.push(() => r.stop());
  return r;
}

let tools = null;
async function testnet() {
  if (!tools) {
    const { build, startTool } = await import(join(TESTNET, "testnet.mjs"));
    tools = { binary: build(), startTool };
  }
  return tools;
}
async function tool(args) {
  const { binary, startTool } = await testnet();
  const t = await startTool(binary, args);
  stops.push(() => t.stop());
  return t;
}

/** The environment an agent's process would have: PATH, HOME and the given settings. */
function environment(settings, prefix = "NOMI") {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  for (const [key, value] of Object.entries(settings)) {
    env[key === "NODE_EXTRA_CA_CERTS" || key === "SSL_CERT_FILE" || key.startsWith(prefix) ? key : `${prefix}_${key}`] = value;
  }
  return env;
}

function runOnce(command, args, env) {
  return new Promise((done) => {
    const started = performance.now();
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("exit", (code) => {
      clearTimeout(timer);
      done({ code, out, err, elapsed: (performance.now() - started) / 1000 });
    });
  });
}

/** Both forms of the check; their exit codes agree and the keys are in order. */
async function runCheck(settings, args = [], prefix = "NOMI") {
  const env = environment(settings, prefix);
  const plain = await runOnce(process.execPath, [CHECK, ...args], env);
  const js = await runOnce(process.execPath, [CHECK, "--json", ...args], env);
  const facts = JSON.parse(js.out);
  assert.deepEqual(Object.keys(facts), [...KEYS]);
  assert.equal(plain.code, facts.exit_code);
  assert.equal(js.code, facts.exit_code);
  assert.deepEqual(plain.out.trimEnd().split("\n").map((l) => l.split(":")[0]), [...KEYS]);
  return { facts, out: plain.out, err: plain.err + js.err, elapsed: plain.elapsed };
}

function writeToken(folder, value) {
  const file = join(folder, "token-copy");
  writeFileSync(file, value + "\n", { mode: 0o600 });
  return file;
}

/** Nothing of the token: not the value, no 8-character piece of it, no hash. */
function assertNoToken(token, ...texts) {
  for (const text of texts) {
    assert.ok(!text.includes(token));
    for (let i = 0; i + 8 <= token.length; i++) assert.ok(!text.includes(token.slice(i, i + 8)), "a piece of the token was printed");
    for (const algorithm of ["sha256", "md5"]) assert.ok(!text.includes(createHash(algorithm).update(token).digest("hex").slice(0, 12)));
  }
}

function folder() {
  const t = temporaryFolder("nomi-check-");
  stops.push(async () => t.cleanup());
  return t.folder;
}

describe("nomi-check", { skip }, () => {
  test("is the package's nomi-check command, and runs as one", async () => {
    const pkg = JSON.parse(readFileSync(join(SDK_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.bin["nomi-check"], "./dist/cjs/check.js");
    assert.ok(readFileSync(CHECK, "utf8").startsWith("#!/usr/bin/env node\n"));
    assert.ok(statSync(CHECK).mode & 0o100);
    // An app with the SDK installed as a link: npx finds the command in its .bin.
    const app = join(folder(), "app");
    mkdirSync(join(app, "node_modules/.bin"), { recursive: true });
    symlinkSync(SDK_ROOT, join(app, "node_modules/runnomi-sdk"));
    symlinkSync("../runnomi-sdk/dist/cjs/check.js", join(app, "node_modules/.bin/nomi-check"));
    writeFileSync(join(app, "package.json"), '{"name":"app","private":true}\n');
    const npx = spawnSync("npx", ["--no", "--", "nomi-check", "--json"], { cwd: app, env: environment({}), encoding: "utf8", timeout: 30000 });
    assert.equal(npx.status, 1, npx.stderr);
    assert.equal(JSON.parse(npx.stdout).endpoint.state, "not_set");
    const usage = spawnSync(process.execPath, [CHECK, "--bogus"], { encoding: "utf8" });
    assert.equal(usage.status, 2);
  });

  test("same machine, loopback http: accepted, and nothing is stored", async () => {
    const dir = folder();
    const r = await receiver(dir);
    const { facts, out, err } = await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile });
    assert.equal(facts.exit_code, 0, out);
    assert.equal(facts.reached.state, "yes");
    assert.equal(facts.token.state, "accepted");
    assert.equal(facts.certificate.state, "not_applicable");
    assert.equal(facts.kind.state, "loopback");
    assert.equal(facts.insecure_http.state, "no");
    assert.equal(facts.request_timeout_s.value, 1);
    assert.deepEqual(facts.close_wait_s, { state: "set", value: 0.25, per_mb: 1 });
    assert.deepEqual(facts.connection_reuse, { state: "new_per_request", idle_s: null });
    const rtt = facts.round_trip_ms;
    assert.equal(rtt.state, "measured");
    assert.equal(rtt.answered, 5);
    assert.ok(rtt.min > 0 && rtt.min <= rtt.median && rtt.median <= rtt.max);
    assert.match(out, /^request_timeout_s: set \(1\.0\)$/m);
    assert.equal(err, "");
    const view = await r.inspect();
    assert.deepEqual(view.operations, []);
    assert.deepEqual(view.receipts ?? [], []);
    assertNoToken("k".repeat(40), out, err, JSON.stringify(facts));
  });

  test("never prints the token, nor anything made from it", async () => {
    const outputs = [];
    for (const [name, token] of [["a", "AAAAA" + "b7Q".repeat(11)], ["b", "Zz9".repeat(23) + "x"]]) {
      const dir = join(folder(), name);
      const r = await receiver(dir, { token });
      for (const file of [r.tokenFile, writeToken(dir, [...token].reverse().join(""))]) {
        const { facts, out, err } = await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: file });
        assertNoToken(token, out, err, JSON.stringify(facts));
        assertNoToken([...token].reverse().join(""), out, err, JSON.stringify(facts));
        outputs.push(out.replace(/\d+(\.\d+)?/g, "N").replace(/\/\S+/g, "PATH"));
      }
    }
    assert.equal(outputs[0], outputs[2]);
    assert.equal(outputs[1], outputs[3]);
    assert.match(outputs[0], /^token: accepted/m);
    assert.match(outputs[1], /^token: rejected/m);
  });

  test("a wrong token is rejected with 401, and no more requests are sent", async () => {
    const dir = folder();
    const r = await receiver(dir);
    const { facts } = await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: writeToken(dir, "w".repeat(40)) });
    assert.equal(facts.exit_code, 1);
    assert.equal(facts.reached.state, "yes");
    assert.deepEqual(facts.token, { state: "rejected", http_status: 401, reason: "the receiver did not accept this write token" });
    assert.equal(facts.round_trip_ms.sent, 1);
  });

  test("a Host the receiver does not accept is 403 host_rejected", { skip: skipNet }, async () => {
    const r = await receiver(folder());
    const forward = await tool(["forward", "-listen", `127.0.0.1:${await port()}`, "-target", r.address]);
    const { facts } = await runCheck({ ENDPOINT: "http://" + forward.ready.listen, TOKEN_FILE: r.tokenFile });
    assert.equal(facts.exit_code, 1);
    assert.equal(facts.token.state, "unknown");
    assert.equal(facts.token.http_status, 403);
    assert.match(facts.token.reason, /^host_rejected/);
  });

  test("a missing token file", async () => {
    const dir = folder();
    const r = await receiver(dir);
    const missing = join(dir, "no-such-token");
    const { facts } = await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: missing });
    assert.equal(facts.exit_code, 1);
    assert.equal(facts.token_file.state, "missing");
    assert.equal(facts.token_file.path, missing);
    assert.deepEqual(facts.setup, { state: "failed", reason: "setup failed: Error" });
    assert.equal(facts.reached.state, "unknown");
  });

  test("no endpoint, and a refused endpoint", async () => {
    const token = writeToken(folder(), "k".repeat(40));
    let { facts } = await runCheck({ TOKEN_FILE: token });
    assert.equal(facts.endpoint.state, "not_set");
    assert.equal(facts.setup.reason, "NOMI_ENDPOINT is not set");
    ({ facts } = await runCheck({ ENDPOINT: "http://nomi.example:5400", TOKEN_FILE: token }));
    assert.equal(facts.endpoint.state, "refused");
    assert.equal(facts.kind.state, "unknown");
    assert.equal(facts.exit_code, 1);
  });

  test("nomi down", async () => {
    const r = await receiver(folder());
    await r.stop();
    const { facts, elapsed } = await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile });
    assert.equal(facts.reached.state, "no");
    assert.equal(facts.reached.error, "refused");
    assert.equal(facts.exit_code, 1);
    assert.ok(elapsed < 5, String(elapsed));
  });

  test("nomi hanging: finished within the request timeout", async () => {
    const p = await port();
    const held = [];
    const server = createServer((socket) => held.push(socket));
    await new Promise((done) => server.listen(p, "127.0.0.1", done));
    try {
      const { facts, elapsed } = await runCheck({ ENDPOINT: `http://127.0.0.1:${p}`, TOKEN_FILE: writeToken(folder(), "k".repeat(40)) });
      assert.equal(facts.reached.error, "timeout");
      assert.equal(facts.round_trip_ms.sent, 1);
      assert.ok(elapsed < 4, String(elapsed));
    } finally {
      for (const s of held) s.destroy();
      server.close();
    }
  });

  async function tls({ upstreamDown = false } = {}) {
    const dir = folder();
    const listen = await port();
    const r = await receiver(join(dir, "r"), { acceptHosts: [`localhost:${listen}`] });
    mkdirSync(join(dir, "tls"), { mode: 0o700 });
    const proxy = await tool(["tls", "-listen", `127.0.0.1:${listen}`, "-upstream", r.address, "-dir", join(dir, "tls"), "-preserve-host"]);
    if (upstreamDown) await r.stop();
    return { r, proxy, endpoint: `https://localhost:${listen}` };
  }

  test("https through a TLS proxy with a trusted test CA", { skip: skipNet }, async () => {
    const { r, proxy, endpoint } = await tls();
    const { facts, out, err } = await runCheck({ ENDPOINT: endpoint, TOKEN_FILE: r.tokenFile, NODE_EXTRA_CA_CERTS: proxy.ready.ca });
    assert.equal(facts.exit_code, 0, out);
    assert.deepEqual(facts.certificate, { state: "trusted", error: null, detail: null, note: null });
    assert.deepEqual(facts.ca_variable, { state: "set", name: "NODE_EXTRA_CA_CERTS", value: proxy.ready.ca });
    assert.equal(facts.kind.state, "remote");
    assert.equal(facts.request_timeout_s.value, 2);
    assert.equal(facts.close_wait_s.value, 1);
    assert.deepEqual(facts.connection_reuse, { state: "kept_while_idle", idle_s: 5 });
    assert.equal(facts.round_trip_ms.answered, 5);
    assert.equal(err, "");
    assert.deepEqual((await r.inspect()).operations, []);
  });

  test("https with an untrusted certificate", { skip: skipNet }, async () => {
    const { r, endpoint } = await tls();
    const { facts, out } = await runCheck({ ENDPOINT: endpoint, TOKEN_FILE: r.tokenFile });
    assert.equal(facts.exit_code, 1);
    assert.equal(facts.reached.error, "tls");
    assert.equal(facts.certificate.state, "not_trusted");
    assert.equal(facts.certificate.error, "untrusted_issuer");
    assert.equal(
      facts.certificate.note,
      "the certificate was not trusted; the proxy and its certificate are yours to fix; for a private certificate authority, Node reads NODE_EXTRA_CA_CERTS",
    );
    const text = out.toLowerCase().replace(/insecure_http: (no|unknown)/, "");
    for (const words of ["reject_unauthorized", "rejectunauthorized", "disable", "skip", "insecure", "turn off", "switch off"]) {
      assert.ok(!text.includes(words), words);
    }
  });

  test("https with nomi down behind the proxy is a 502", { skip: skipNet }, async () => {
    const { r, proxy, endpoint } = await tls({ upstreamDown: true });
    const { facts } = await runCheck({ ENDPOINT: endpoint, TOKEN_FILE: r.tokenFile, NODE_EXTRA_CA_CERTS: proxy.ready.ca });
    assert.deepEqual(facts.reached, { state: "no", error: "http_status", http_status: 502, detail: null });
    assert.equal(facts.certificate.state, "trusted");
    assert.equal(facts.exit_code, 1);
  });

  test("an https black hole: finished within the remote timeout", { skip: skipNet }, async () => {
    const { r, proxy } = await tls();
    const hole = await tool(["delay", "-listen", `127.0.0.1:${await port()}`, "-upstream", proxy.ready.listen, "-mode", "raw"]);
    await hole.command("drop blackhole");
    const { facts, elapsed } = await runCheck({
      ENDPOINT: "https://localhost:" + hole.ready.listen.split(":")[1],
      TOKEN_FILE: r.tokenFile,
      NODE_EXTRA_CA_CERTS: proxy.ready.ca,
    });
    assert.equal(facts.reached.error, "timeout");
    assert.equal(facts.certificate.state, "unknown");
    assert.ok(elapsed < 4.5, String(elapsed));
  });

  test("a DNS failure is named", async () => {
    const { facts, elapsed } = await runCheck({ ENDPOINT: "https://nomi-check.invalid:5400", TOKEN_FILE: writeToken(folder(), "k".repeat(40)) });
    assert.equal(facts.reached.error, "dns");
    assert.ok(elapsed < 10);
  });

  test("insecure http is a fact line, and the client says its own line", async () => {
    const r = await receiver(folder(), { acceptHosts: ["localhost:{port}"] });
    const { facts, out, err } = await runCheck({ ENDPOINT: `http://localhost:${r.port}`, ALLOW_INSECURE_HTTP: "1", TOKEN_FILE: r.tokenFile });
    assert.equal(facts.exit_code, 0, out);
    assert.equal(facts.insecure_http.state, "yes");
    assert.equal(facts.kind.state, "remote");
    assert.match(out, /^insecure_http: yes$/m);
    assert.match(err, /the write token is sent unencrypted/);
  });

  for (const remote of [undefined, "1"]) {
    test(`the remote setting ${remote ? "on" : "off"}: reports the timing the agent's own client gets`, async () => {
      const r = await receiver(folder());
      const settings = { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, ...(remote ? { REMOTE: remote } : {}) };
      const { facts } = await runCheck(settings);
      assert.equal(facts.exit_code, 0);
      assert.deepEqual(facts.remote_setting, remote ? { state: "set", value: "1" } : { state: "not_set", value: null });
      // What Observer.fromEnv's client gets in the same environment.
      const probe = spawnSync(
        process.execPath,
        ["-e", `const {Observer}=require(${JSON.stringify(join(SDK_ROOT, "dist/cjs/index.js"))});const o=Observer.fromEnv("timing-probe");console.log(JSON.stringify(o.client._timing()));o.client.close(0);`],
        { env: { ...environment(settings), NOMI_ENABLED: "1" }, encoding: "utf8" },
      );
      const timing = JSON.parse(probe.stdout);
      assert.equal(facts.kind.state, timing.remote ? "remote" : "loopback");
      assert.equal(facts.request_timeout_s.value, timing.request_timeout);
      assert.equal(facts.close_wait_s.value, timing.close_wait);
      assert.equal(facts.connection_reuse.idle_s ?? 0, timing.reuse_idle);
    });
  }

  test("REMOTE=1 on a loopback endpoint: remote kind, 1.0 s close wait, 2.0 s timeout, a kept connection; another value changes nothing", async () => {
    const r = await receiver(folder());
    const on = (await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, REMOTE: "1" })).facts;
    assert.equal(on.exit_code, 0);
    assert.deepEqual(on.remote_setting, { state: "set", value: "1" });
    assert.equal(on.kind.state, "remote");
    assert.equal(on.close_wait_s.value, 1);
    assert.equal(on.request_timeout_s.value, 2);
    assert.deepEqual(on.connection_reuse, { state: "kept_while_idle", idle_s: 5 });
    assert.equal(on.insecure_http.state, "no");
    const other = (await runCheck({ ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, REMOTE: "true" })).facts;
    assert.deepEqual(other.remote_setting, { state: "set", value: "true" });
    assert.equal(other.kind.state, "loopback");
    assert.equal(other.close_wait_s.value, 0.25);
    assert.equal(other.request_timeout_s.value, 1);
    assert.deepEqual(other.connection_reuse, { state: "new_per_request", idle_s: null });
  });

  test("durable delivery on or off, and the folder by the spool's own rules; the check creates, locks and writes nothing there", async () => {
    const dir = folder();
    const r = await receiver(join(dir, "r"));
    const base = { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, SOURCE: "my-agents" };
    const usable = join(dir, "spool");
    mkdirSync(usable, { mode: 0o700 });
    chmodSync(usable, 0o700);
    let { facts, err } = await runCheck({ ...base, SPOOL_DIR: usable });
    assert.equal(facts.exit_code, 0);
    assert.deepEqual(facts.durable, { state: "on", reason: null });
    assert.deepEqual(facts.durable_folder, { state: "exists", path: usable, owner: "this_user", mode: "0700", writable: true, reason: null });
    assert.deepEqual(facts.source, { state: "set", value: "my-agents" });
    assert.deepEqual(readdirSync(usable), []);
    assert.doesNotMatch(err, /durable/);

    // Without a source durable delivery is off (and the agent's setup fails, as fromEnv's does).
    const { SOURCE: _source, ...noSource } = base;
    ({ facts } = await runCheck({ ...noSource, SPOOL_DIR: usable }));
    assert.deepEqual(facts.durable, { state: "off", reason: "NOMI_SPOOL_DIR is set without NOMI_SOURCE" });
    assert.equal(facts.setup.state, "failed");
    assert.deepEqual(readdirSync(usable), []);

    // A spool the Python SDK wrote is refused when a TypeScript agent opens it.
    const python = join(dir, "py-spool");
    mkdirSync(python, { mode: 0o700 });
    chmodSync(python, 0o700);
    writeFileSync(join(python, "binding.json"), JSON.stringify({ version: 1, endpoint: r.endpoint, source: "my-agents", producer: "x", credential_sha256: "0" }), { mode: 0o600 });
    writeFileSync(join(python, "owner.lock"), "", { mode: 0o600 });
    ({ facts } = await runCheck({ ...base, SPOOL_DIR: python }));
    assert.equal(facts.durable_folder.state, "not_usable");
    assert.match(facts.durable_folder.reason, /written by the nomi Python SDK/);
    assert.deepEqual(readdirSync(python).sort(), ["binding.json", "owner.lock"]);

    const creatable = join(dir, "new-spool");
    ({ facts } = await runCheck({ ...base, SPOOL_DIR: creatable }));
    assert.equal(facts.durable_folder.state, "creatable");
    assert.ok(!existsSync(creatable));

    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    try {
      ({ facts } = await runCheck({ ...base, SPOOL_DIR: locked }));
      assert.equal(facts.durable_folder.state, "not_usable");
      assert.equal(facts.durable_folder.writable, false);
      assert.equal(facts.durable_folder.reason, "mode is not 0700; not writable by this user");
      ({ facts } = await runCheck({ ...base, SPOOL_DIR: join(locked, "spool") }));
      assert.equal(facts.durable_folder.state, "not_usable");
      assert.match(facts.durable_folder.reason, /parent folder is not writable/);
    } finally {
      chmodSync(locked, 0o700);
    }

    ({ facts } = await runCheck({ ...base, SPOOL_DIR: "/usr" }));
    assert.equal(facts.durable_folder.owner, "another_user");
    assert.match(facts.durable_folder.reason, /owned by another user/);
  });

  test("--prefix", async () => {
    const r = await receiver(folder());
    let { facts } = await runCheck({ MYAGENT_ENDPOINT: r.endpoint, MYAGENT_TOKEN_FILE: r.tokenFile }, ["--prefix", "MYAGENT"], "MYAGENT");
    assert.equal(facts.exit_code, 0);
    assert.deepEqual(facts.prefix, { state: "MYAGENT" });
    ({ facts } = await runCheck({ MYAGENT_ENDPOINT: r.endpoint, MYAGENT_TOKEN_FILE: r.tokenFile }, [], "MYAGENT"));
    assert.equal(facts.endpoint.state, "not_set");
  });
});

// The JSON shape: every key and field, with the type of its value (null kept apart).
function shape(value) {
  if (value === null) return "null";
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]));
  return typeof value;
}

// Fields whose text is each platform's own (error names, CA variable,
// timings) and are compared by shape only.
const OWN = new Set(["sdk.state", "sdk.version", "reached.detail", "certificate.detail", "certificate.note", "ca_variable.name", "ca_variable.value", "round_trip_ms.min", "round_trip_ms.median", "round_trip_ms.max", "setup.reason"]);

function values(facts) {
  const out = {};
  for (const [key, fact] of Object.entries(facts)) {
    if (typeof fact !== "object") out[key] = fact;
    else for (const [field, value] of Object.entries(fact)) if (!OWN.has(`${key}.${field}`)) out[`${key}.${field}`] = value;
  }
  return out;
}

describe("the two checks line up", { skip: skipNet || (!pythonProgram() && "needs the Python SDK's environment (.venv-sdk): set NOMI_PYTHON") }, () => {
  async function both(settings) {
    const ts = await runCheck(settings);
    const env = pythonEnv(environment(settings));
    const plain = await runOnce(pythonProgram(), ["-m", "nomi.check"], env);
    const js = await runOnce(pythonProgram(), ["-m", "nomi.check", "--json"], env);
    return { ts, py: { facts: JSON.parse(js.out), out: plain.out, code: plain.code } };
  }

  const cases = {
    "same machine": async () => {
      const r = await receiver(folder());
      return { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile };
    },
    "https trusted": async () => {
      const { r, proxy, endpoint } = await tls2();
      return { ENDPOINT: endpoint, TOKEN_FILE: r.tokenFile, NODE_EXTRA_CA_CERTS: proxy.ready.ca, SSL_CERT_FILE: proxy.ready.ca };
    },
    "untrusted certificate": async () => {
      const { r, endpoint } = await tls2();
      return { ENDPOINT: endpoint, TOKEN_FILE: r.tokenFile };
    },
    "wrong token": async () => {
      const dir = folder();
      const r = await receiver(join(dir, "r"));
      return { ENDPOINT: r.endpoint, TOKEN_FILE: writeToken(dir, "w".repeat(40)) };
    },
    "nomi down": async () => {
      const r = await receiver(folder());
      await r.stop();
      return { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile };
    },
    "missing token file": async () => {
      const r = await receiver(folder());
      return { ENDPOINT: r.endpoint, TOKEN_FILE: join(folder(), "none") };
    },
    "the remote setting on a loopback endpoint": async () => {
      const r = await receiver(folder());
      return { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, REMOTE: "1" };
    },
    "the remote setting with a value other than 1": async () => {
      const r = await receiver(folder());
      return { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, REMOTE: "true" };
    },
    "durable folder": async () => {
      const dir = folder();
      const r = await receiver(join(dir, "r"));
      return { ENDPOINT: r.endpoint, TOKEN_FILE: r.tokenFile, SPOOL_DIR: join(dir, "spool"), SOURCE: "s" };
    },
  };

  async function tls2() {
    const dir = folder();
    const listen = await port();
    const r = await receiver(join(dir, "r"), { acceptHosts: [`localhost:${listen}`] });
    mkdirSync(join(dir, "tls"), { mode: 0o700 });
    const proxy = await tool(["tls", "-listen", `127.0.0.1:${listen}`, "-upstream", r.address, "-dir", join(dir, "tls"), "-preserve-host"]);
    return { r, proxy, endpoint: `https://localhost:${listen}` };
  }

  for (const [name, make] of Object.entries(cases)) {
    test(name, async () => {
      const { ts, py } = await both(await make());
      if (name === "durable folder") {
        // Both deliver durably.
        assert.deepEqual(py.facts.durable, { state: "on", reason: null });
        assert.deepEqual(ts.facts.durable, { state: "on", reason: null });
      }
      assert.deepEqual(shape(ts.facts), shape(py.facts), "the same keys, fields and value types");
      const a = values(ts.facts);
      const b = values(py.facts);
      assert.deepEqual(a, b);
      assert.equal(ts.facts.exit_code, py.code);
      const keys = (text) => text.trimEnd().split("\n").map((l) => l.split(":")[0]);
      assert.deepEqual(keys(ts.out), keys(py.out));
    });
  }
});
