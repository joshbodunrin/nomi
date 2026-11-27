// "nomi never affects the agent": run a small agent as its own process, once without
// nomi and once with nomi in each state it can be in, and compare the two runs.
//
// An agent is one file, run as `node <file>` (see test/agents/manual.mjs):
//   - its model is the fixture endpoint in APP_MODEL_URL (one tool call, then an answer);
//   - nomi is on when APP_NOMI_ENABLED=1, set up with
//     Observer.fromEnv("app", { prefix: "APP_NOMI" });
//   - it calls agentSetup() from agent-common.mjs first (APP_FAULT breaks nomi itself)
//     and `await agentLinger()` after its turn, before it closes nomi;
//   - it closes nomi, prints its answer and ends with exit code 0.
// A route is added by adding such a file and listing it in a test.
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { loadavg } from "node:os";
import { join } from "node:path";

import { FixtureServer } from "./fixture-server.mjs";
import { Receiver, freePort, SDK_ROOT, temporaryFolder } from "./receiver.mjs";
import { Answering, Silent } from "./servers.mjs";

export const STEPS = [{ calls: [["lookup_order", { order_id: "A-1" }]] }, { text: "A-1 was delivered." }];
// Headers a framework adds itself when its own tracing is on: their values carry
// trace IDs, which differ between any two runs.
const TRACE_HEADERS = ["traceparent", "tracestate", "baggage"];
const SCRUBBED = /^(APP_|OTEL_|NOMI_|ANTHROPIC_|OPENAI_)/;

/**
 * Run one agent; its answer, stderr lines, exit code, times and model requests.
 * `nomi` is what nomiIn() gave ({ endpoint, token, fault }) or nothing for the
 * baseline; `linger` keeps the agent working that many seconds before it closes nomi.
 */
export async function runAgent(agentFile, folder, options = {}) {
  // `durable`: the agent delivers through its own spool in `folder` (APP_NOMI_SPOOL_DIR);
  // "unwritable" makes that folder one the agent cannot write (mode 0500).
  const { nomi = null, linger = 0, env: extra = {}, steps = STEPS, args = [], durable = false } = options;
  mkdirSync(folder, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !SCRUBBED.test(k)));
  const server = await FixtureServer.start(steps);
  try {
    Object.assign(env, { APP_MODEL_URL: server.base, APP_LINGER: String(linger), ...extra });
    if (nomi) {
      const tokenFile = join(folder, "agent-token");
      writeFileSync(tokenFile, nomi.token ?? "x".repeat(32), { mode: 0o600 });
      Object.assign(env, {
        APP_NOMI_ENABLED: "1",
        APP_NOMI_ENDPOINT: nomi.endpoint,
        APP_NOMI_TOKEN_FILE: tokenFile,
        APP_NOMI_PROFILE: "metadata",
        APP_FAULT: nomi.fault ?? "",
      });
      if (durable) {
        const spool = join(folder, "spool");
        if (durable === "unwritable") mkdirSync(spool, { mode: 0o500 }), chmodSync(spool, 0o500);
        Object.assign(env, { APP_NOMI_SPOOL_DIR: spool, APP_NOMI_SOURCE: "local-sdk" });
      }
    }
    const started = performance.now();
    let last = started;
    const child = spawn(process.execPath, [agentFile, ...args], { env, cwd: SDK_ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
      last = performance.now();
    });
    child.stderr.on("data", (chunk) => (err += chunk));
    const exit = await new Promise((done, fail) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        fail(new Error(`agent did not end within 120 s\n${err}`));
      }, 120000);
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        done(code ?? signal);
      });
    });
    const ended = performance.now();
    return {
      exit,
      stdout: out.split("\n").filter((line, i, all) => i < all.length - 1 || line !== ""),
      stderr: err.split("\n").filter((line) => line.trim()),
      elapsed: (ended - started) / 1000,
      exitTime: (ended - last) / 1000,
      requests: server.requests.map((r) => r.headers),
    };
  } finally {
    await server.stop();
  }
}

export const STATES = ["up", "down", "hang", "500", "401", "enqueue"];

/**
 * nomi in one state, with whatever serves it running:
 *   up       a real receiver
 *   down     nothing listening
 *   hang     accepts connections and never answers
 *   500      answers every request with HTTP 500
 *   401      a real receiver that refuses the agent's token
 *   enqueue  a real receiver, with the client unable to queue anything (a fault in nomi itself)
 * Returns { endpoint, token, fault, stop() }; pass it to runAgent as `nomi`.
 */
export async function nomiIn(state, folder) {
  mkdirSync(folder, { recursive: true });
  if (state === "up" || state === "enqueue" || state === "401") {
    const receiver = await Receiver.start(folder);
    return {
      endpoint: receiver.endpoint,
      token: state === "401" ? "y".repeat(32) : receiver.token,
      fault: state === "enqueue" ? "enqueue" : "",
      receiver,
      stop: () => receiver.stop(),
    };
  }
  if (state === "down") return { endpoint: `http://127.0.0.1:${await freePort()}`, stop: async () => undefined };
  if (state === "hang") {
    const silent = await Silent.start();
    return { endpoint: silent.endpoint, stop: () => silent.stop() };
  }
  if (state === "reset") {
    // Accepts each connection and resets it at once (ECONNRESET).
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.resetAndDestroy();
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    return { endpoint: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => server.close(done)) };
  }
  if (state === "blackhole") {
    // Accepts connections and never reads from them or answers: what is sent stays
    // in the kernel's buffers, as on a link that drops everything after the handshake.
    const held = new Set();
    const server = createServer((socket) => {
      held.add(socket);
      socket.pause();
      socket.on("error", () => undefined);
      socket.on("close", () => held.delete(socket));
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    return {
      endpoint: `http://127.0.0.1:${server.address().port}`,
      stop: async () => {
        for (const socket of held) socket.destroy();
        await new Promise((done) => server.close(done));
      },
    };
  }
  if (state === "diskfull" || state === "unwritable") {
    // nomi up; the spool's disk is full (a fault injected at the fs layer), or its
    // folder is one the agent cannot write (runAgent's `durable: "unwritable"`).
    const receiver = await Receiver.start(folder);
    return { endpoint: receiver.endpoint, token: receiver.token, fault: state === "diskfull" ? "diskfull" : "", receiver, stop: () => receiver.stop() };
  }
  if (state === "500") {
    const failing = await Answering.start(500);
    return { endpoint: failing.endpoint, stop: () => failing.stop() };
  }
  throw new Error("unknown state " + state);
}

/**
 * The "nomi up" check: with a healthy receiver the agent prints no `nomi:` line.
 *
 * The condition it assumes: the receiver answers each request within close's wait
 * (CLOSE_ANSWER_WAIT, 0.25 s). The receiver's default (batched) answers once a request
 * is written and syncs in the background, so this holds even while other processes
 * sync to disk heavily (0 of 30 give-ups per route under four syncing loops). In
 * sync_each_request mode it syncs before each answer, and under that load close gave
 * up on a healthy receiver in 27 to 30 of 30 runs per route (docs/guarantees.md, "The
 * close that loses its tail"). The check is not loosened for that: it fails, and its
 * message gives the load average and how long a fresh receiver takes to answer
 * now, so a failure under disk contention can be told from a fault.
 */
export async function noNomiLineWithNomiUp(lines) {
  if (!lines.length) return [];
  const [one, five] = loadavg();
  let answers;
  try {
    const ms = await receiverAnswerTimes();
    answers = `a fresh receiver answered 5 requests in ${ms.map((v) => v.toFixed(0)).join(", ")} ms`;
  } catch (error) {
    answers = `the receiver's answer time could not be measured (${error.message})`;
  }
  return [
    `${JSON.stringify(lines)}: this check assumes the receiver answers within close's 0.25 s wait ` +
      `(no other process syncing to disk heavily). Now: load average ${one.toFixed(1)}, ${five.toFixed(1)}; ${answers}.`,
  ];
}

/** How long a new receiver takes to store and answer five small lifecycle batches, in ms. */
async function receiverAnswerTimes() {
  const tmp = temporaryFolder("nomi-answer-time-");
  const receiver = await Receiver.start(tmp.folder);
  try {
    const times = [];
    for (let n = 0; n < 5; n++) {
      const events = [0, 1, 2, 3].map((k) => JSON.stringify({
        version: 1, producer: "probe", boot: "b".repeat(32), event_id: String(n * 4 + k + 1), sequence: String(n * 4 + k + 1),
        kind: "start", trace_id: "a".repeat(32), span_id: (n * 4 + k + 1).toString(16).padStart(16, "0"), parent_span_id: "",
        time: new Date().toISOString(), metadata: {}, sdk_version: "0", agent: "probe", agent_basis: "producer_name",
        repository: { state: "unknown", reason: "not_reported" },
      }));
      const body = Buffer.from(`{"version":1,"events":[${events.join(",")}]}`);
      const started = performance.now();
      await new Promise((done, fail) => {
        const req = request({ host: "127.0.0.1", port: receiver.port, method: "POST", path: "/inspector/v1/lifecycle/batch", agent: false,
          headers: { Authorization: "Bearer " + receiver.token, "Content-Type": "application/json", "Content-Length": body.length, Connection: "close" } });
        req.on("response", (res) => { res.resume(); res.on("end", () => (res.statusCode === 200 ? done() : fail(new Error("HTTP " + res.statusCode)))); });
        req.on("error", fail);
        req.setTimeout(5000, () => req.destroy(new Error("no answer in 5 s")));
        req.end(body);
      });
      times.push(performance.now() - started);
    }
    return times;
  } finally {
    await receiver.stop();
    tmp.cleanup();
  }
}

/** nomi's own stderr lines in a run. */
export function nomiLines(run) {
  return run.stderr.filter((line) => line.startsWith("nomi: "));
}

/**
 * The two runs match: the same answer and exit code, nothing on stderr the app did
 * not print apart from at most `nomiLineLimit` `nomi:` lines, and the same requests
 * to the model provider, header for header. Returns a list of differences (empty
 * when they match), so a test can assert on it and show what differed.
 */
export function differences(off, on, options = {}) {
  const { nomiLineLimit = 1 } = options;
  const found = [];
  if (off.exit !== 0) found.push(`the baseline exited ${off.exit}: ${off.stderr.join(" | ")}`);
  if (on.exit !== off.exit) found.push(`exit code ${on.exit}, not ${off.exit}: ${on.stderr.join(" | ")}`);
  if (JSON.stringify(on.stdout) !== JSON.stringify(off.stdout)) found.push(`stdout ${JSON.stringify(on.stdout)}, not ${JSON.stringify(off.stdout)}`);
  // Nothing on stderr the app did not print, apart from lines from nomi itself.
  const extra = on.stderr.filter((line) => !off.stderr.includes(line));
  const foreign = extra.filter((line) => !line.startsWith("nomi: "));
  if (foreign.length) found.push(`stderr lines not from the app or nomi: ${JSON.stringify(foreign)}`);
  if (nomiLines(on).length > nomiLineLimit) found.push(`${nomiLines(on).length} nomi: lines, more than ${nomiLineLimit}: ${JSON.stringify(nomiLines(on))}`);
  // The same requests to the model provider, header for header.
  if (on.requests.length !== off.requests.length) found.push(`${on.requests.length} model requests, not ${off.requests.length}`);
  off.requests.forEach((a, index) => {
    const b = on.requests[index];
    if (!b) return;
    // host: each run has its own fixture port. Trace headers the framework sends in
    // both runs carry per-run IDs; nomi must add none.
    const framework = new Set([...TRACE_HEADERS.filter((h) => h in a), "host"]);
    const names = (headers) => Object.keys(headers).sort().join(",");
    if (names(a) !== names(b)) found.push(`request ${index}: header names ${names(b)}, not ${names(a)}`);
    for (const name of Object.keys(a)) {
      if (!framework.has(name) && a[name] !== b[name]) found.push(`request ${index}: header ${name} is ${JSON.stringify(b[name])}, not ${JSON.stringify(a[name])}`);
    }
    for (const name of TRACE_HEADERS) if (name in b && !(name in a)) found.push(`request ${index}: nomi added the header ${name}`);
  });
  return found;
}

const median = (values) => {
  const sorted = [...values].sort((x, y) => x - y);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

/**
 * Added time: over `rounds` rounds, each state's run minus the same round's
 * baseline, in total (`elapsed`) and after the app's last output (`exitTime`).
 * States timed: "up", "hang", and "afterTimeout" (the agent works `linger` seconds,
 * past nomi's request timeout, with a receiver that never answers, so the first
 * attempt has timed out before close), and each state named in `also`. Returns
 * { [state]: { elapsed: { median, runs }, exitTime: { median, runs } } } and throws
 * if any run's answer, exit code, stderr or requests differ from its baseline.
 */
export async function addedTime(agentFile, folder, options = {}) {
  // `also`: further states to time as "up" and "hang" are, for a route where one of
  // them has a measured cost (Mastra's exporter with nomi down).
  const { rounds = 5, linger = 1.5, runOptions = {}, also = [] } = options;
  const added = { up: { elapsed: [], exitTime: [] }, hang: { elapsed: [], exitTime: [] }, afterTimeout: { elapsed: [], exitTime: [] } };
  for (const state of also) added[state] = { elapsed: [], exitTime: [] };
  // With nomi up no `nomi:` line is allowed, through noNomiLineWithNomiUp.
  const compare = async (state, off, on, nomiLineLimit = 1) => {
    const found = state === "up"
      ? [...differences(off, on, { nomiLineLimit: Infinity }), ...(await noNomiLineWithNomiUp(nomiLines(on)))]
      : differences(off, on, { nomiLineLimit });
    if (found.length) throw new Error(`${state}: ${found.join("; ")}`);
    added[state].elapsed.push(on.elapsed - off.elapsed);
    added[state].exitTime.push(on.exitTime - off.exitTime);
  };
  for (let n = 0; n < rounds; n++) {
    const off = await runAgent(agentFile, join(folder, `off-${n}`), runOptions);
    for (const state of ["up", "hang", ...also]) {
      const nomi = await nomiIn(state, join(folder, `${state}-${n}`));
      try {
        await compare(state, off, await runAgent(agentFile, join(folder, `${state}-${n}`), { ...runOptions, nomi }), state === "401" ? 2 : 1);
      } finally {
        await nomi.stop();
      }
    }
    const slow = await runAgent(agentFile, join(folder, `linger-off-${n}`), { ...runOptions, linger });
    const nomi = await nomiIn("hang", join(folder, `linger-${n}`));
    try {
      await compare("afterTimeout", slow, await runAgent(agentFile, join(folder, `linger-${n}`), { ...runOptions, nomi, linger }));
    } finally {
      await nomi.stop();
    }
  }
  const result = {};
  for (const [state, metrics] of Object.entries(added)) {
    result[state] = {};
    for (const [metric, runs] of Object.entries(metrics)) result[state][metric] = { median: median(runs), runs };
  }
  return result;
}
