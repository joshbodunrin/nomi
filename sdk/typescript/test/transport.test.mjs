// Delivery: batching, retries, the queue's bounds, loss that is counted and said in
// one line, and a close that is bounded by progress, not only by its timeout. The
// TypeScript counterparts of the Python suite's test_close_outage, test_loss_reporting,
// test_batching, test_outage and test_delivery_notices.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { Client, CLOSE_ANSWER_PER_MB, CLOSE_ANSWER_WAIT, Observer, setNoticeSink } from "runnomi-sdk";

import { Receiver, receiverProgram, SDK_ROOT, temporaryFolder, TOKEN } from "../test-support/receiver.mjs";
import { Answering, closedPort, Silent } from "../test-support/servers.mjs";

const sleep = (seconds) => new Promise((done) => setTimeout(done, seconds * 1000));
const needsReceiver = receiverProgram() ? false : "needs the nomi-receiver program: set NOMI_RECEIVER to its path";
const sendSome = (client, n = 5, base = 0) => {
  for (let i = 0; i < n; i++) client.lifecycle("start", "a".repeat(32), (base + i + 1).toString(16).padStart(16, "0"));
};
const timed = async (work) => {
  const started = performance.now();
  const value = await work();
  return [value, (performance.now() - started) / 1000];
};

let said = [];
before(() => setNoticeSink((line) => said.push(line)));
afterEach(() => (said = []));
after(() => setNoticeSink(null));

/** A stand-in receiver whose answers the test scripts. */
async function scripted(answer) {
  const requests = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      const seen = { path: request.url, headers: request.headers, body: Buffer.concat(chunks) };
      requests.push(seen);
      // `never`: hold the request and never answer it.
      const { status = 200, headers = {}, body = '{"version":1,"durable":true}', never = false } = answer(seen, requests.length - 1) ?? {};
      if (never) return;
      response.writeHead(status, { "content-length": Buffer.byteLength(body), ...headers });
      response.end(body);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { requests, endpoint: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
}

describe("close is bounded by progress", () => {
  test("it does not wait out its timeout when nomi is down", async () => {
    const client = new Client(`http://127.0.0.1:${await closedPort()}`, TOKEN, "app");
    sendSome(client);
    await sleep(0.6); // delivery is now backing off between attempts
    const [closed, took] = await timed(() => client.close(5));
    assert.equal(closed, false);
    assert.ok(took < 1.5, `close took ${took} s`);
    assert.ok(client.diagnostics().lost_since_boot >= 5);
    assert.match(said.join("\n"), /^nomi: 5 events from this process were not delivered \(last failure: connection_refused\); they are not in nomi\.$/);
  });

  test("it does not wait out its timeout when nomi hangs", async () => {
    const silent = await Silent.start();
    try {
      const client = new Client(silent.endpoint, TOKEN, "app", { requestTimeout: 1.0, retries: 1 });
      sendSome(client);
      const [closed, took] = await timed(() => client.close(5));
      assert.equal(closed, false);
      assert.ok(took < 3.5, `close took ${took} s`);
    } finally {
      await silent.stop();
    }
  });

  test("after an attempt that already timed out it does not wait again", async () => {
    // The run already found nomi accepting and never answering: close adds no
    // request timeout of its own.
    const silent = await Silent.start();
    try {
      const client = new Client(silent.endpoint, TOKEN, "app", { requestTimeout: 0.5, retries: 0 });
      sendSome(client);
      await sleep(0.8); // one attempt has timed out
      sendSome(client, 5, 5);
      const [closed, took] = await timed(() => client.close(5));
      assert.equal(closed, false);
      assert.ok(took < 0.2, `close took ${took} s`);
      assert.equal(said.length, 1);
      assert.match(said[0], /were not delivered \(last failure: timeout\)/);
    } finally {
      await silent.stop();
    }
  });

  test("it waits a bounded time for an attempt nomi never answers", async () => {
    // The first attempt is still in flight at close: close waits about
    // CLOSE_ANSWER_WAIT for it, not its 1 s request timeout.
    const silent = await Silent.start();
    try {
      const client = new Client(silent.endpoint, TOKEN, "app", { requestTimeout: 1.0, retries: 0 });
      sendSome(client);
      await sleep(0.05); // a short run: the attempt has just been sent
      const [closed, took] = await timed(() => client.close(5));
      assert.equal(closed, false);
      assert.ok(took < 0.45, `close took ${took} s`);
      // A second close (the exit hook after the app's own) waits no more.
      const [again, tookAgain] = await timed(() => client.close(5));
      assert.equal(again, false);
      assert.ok(tookAgain < 0.05, `the second close took ${tookAgain} s`);
      assert.equal(said.length, 1);
    } finally {
      await silent.stop();
    }
  });

  test("the wait counts from close, not from an old attempt", async () => {
    const client = new Client("http://127.0.0.1:9", TOKEN, "app", { requestTimeout: 1.0, retries: 0 });
    const wait = CLOSE_ANSWER_WAIT + CLOSE_ANSWER_PER_MB * 0.2;
    const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
    near(client._answerBy([10.0, 200_000], 10.3), 10.3 + wait); // old attempt: from close
    near(client._answerBy([10.0, 200_000], 10.9), 11.0); // its request timeout
    near(client._answerBy([10.0, 200_000], 9.0), 10.0 + wait); // sent after close began
    near(client._answerBy([10.0, 2_000_000], 10.0), 11.0); // at most the timeout
    await client.close(0.1);
  });

  test("an answer that arrived while the process was not running is read before close gives up", async () => {
    // nomi (its own process, which never says it is reading) answers after 0.1 s; this
    // process is busy for 0.4 s from close, past CLOSE_ANSWER_WAIT. The answer is
    // waiting on the socket when the process runs again, and close reads it instead
    // of counting the events as lost.
    const child = spawn(process.execPath, ["-e", `
      const http = require("node:http");
      const answer = (q, r) => { q.resume(); q.on("end", () => setTimeout(() => r.end('{"version":1,"durable":true}'), 100)); };
      const server = http.createServer(answer);
      server.on("checkContinue", answer); // no "100 Continue"
      server.listen(0, "127.0.0.1", () => console.log(server.address().port));`], { stdio: ["ignore", "pipe", "inherit"] });
    try {
      const port = await new Promise((done) => child.stdout.once("data", (chunk) => done(Number(String(chunk).trim()))));
      const client = new Client(`http://127.0.0.1:${port}`, TOKEN, "app", { requestTimeout: 1.0, retries: 0 });
      sendSome(client);
      await sleep(0.03); // the attempt is in flight; nomi has answered nothing yet
      const closing = client.close(5);
      // The agent's own work, holding the event loop; when it ends, close's timer is
      // due and nomi's answer is waiting, and Node runs timers before it reads sockets.
      await new Promise((done) => setImmediate(() => {
        const busy = performance.now() + 400;
        while (performance.now() < busy);
        done();
      }));
      assert.equal(await closing, true);
      assert.equal(client.diagnostics().delivered, 5);
      assert.deepEqual(said, []);
    } finally {
      child.kill();
    }
  });

  test("the line about an attempt nomi never answered gives no HTTP status", async () => {
    // nomi answers the first attempt (HTTP 200) and never the next: that 200 is not
    // the status of what was lost.
    const stops = await scripted((_, index) => (index === 0 ? {} : { never: true }));
    try {
      const client = new Client(stops.endpoint, TOKEN, "app", { requestTimeout: 1.0, retries: 0 });
      sendSome(client);
      await sleep(0.1); // the first five were answered
      sendSome(client, 3, 5);
      const [closed, took] = await timed(() => client.close(5));
      assert.equal(closed, false);
      assert.ok(took < 0.45, `close took ${took} s`);
      assert.equal(client.diagnostics().lost_since_boot, 3);
      assert.deepEqual(said, [
        "nomi: 3 events from this process were not delivered (last failure: no answer within close's wait); they were sent and nomi may or may not have stored them.",
      ]);
    } finally {
      await stops.stop();
    }
  });

  test("what close abandons is counted once and said", async () => {
    // nomi never answers the attempt in flight: its events may or may not be stored,
    // the ones never sent are not; all count as lost, once, even after the attempt ends.
    const silent = await Silent.start();
    try {
      const client = new Client(silent.endpoint, TOKEN, "app", { requestTimeout: 0.5, retries: 0 });
      sendSome(client);
      await sleep(0.05); // the first five are in flight
      sendSome(client, 3, 5);
      await client.close(5);
      assert.equal(client.diagnostics().lost_since_boot, 8);
      await sleep(0.6); // the abandoned attempt would have timed out by now
      const d = client.diagnostics();
      assert.equal(d.lost_since_boot, 8);
      assert.equal(d.delivery_failed, 8);
      assert.equal(d.delivered, 0);
      assert.equal(d.worker_alive, false);
      assert.equal(said.length, 1);
      assert.equal(
        said[0],
        "nomi: 8 events from this process were not delivered (last failure: no answer within close's wait); " +
          "the 5 in the attempt nomi did not answer may or may not be stored there, the other 3 are not in nomi.",
      );
    } finally {
      await silent.stop();
    }
  });

  test("events that could not be queued are reported as lost", async () => {
    // A fault inside nomi itself loses events like an outage does, and says so the same way.
    const client = new Client(`http://127.0.0.1:${await closedPort()}`, TOKEN, "app");
    client._enqueue = () => {
      throw new Error("nomi bug");
    };
    sendSome(client, 3);
    await client.close(0.2);
    assert.ok(client.diagnostics().lost_since_boot >= 3);
    assert.equal(said.length, 1);
    assert.match(said[0], /^nomi: 3 events from this process were not delivered \(last failure: nomi_internal_error\); they are not in nomi\.$/);
  });

  test("it still delivers when nomi is up", { skip: needsReceiver }, async () => {
    const tmp = temporaryFolder();
    const receiver = await Receiver.start(tmp.folder);
    try {
      const client = new Client(receiver.endpoint, TOKEN, "app");
      sendSome(client, 20);
      assert.equal(await client.close(5), true);
      assert.equal(client.diagnostics().delivered, 20);
      assert.deepEqual(said, []);
    } finally {
      await receiver.stop();
      tmp.cleanup();
    }
  });

  test("it still delivers full batches to a healthy nomi", { skip: needsReceiver }, async () => {
    // Queued just before close, at the largest batch: everything is delivered.
    const tmp = temporaryFolder();
    const receiver = await Receiver.start(tmp.folder);
    try {
      const client = new Client(receiver.endpoint, TOKEN, "app", { requestTimeout: 1.0, batchSize: 1024 });
      for (let i = 0; i < 3000; i++) client.lifecycle("start", (i + 1).toString(16).padStart(32, "0"), (i + 1).toString(16).padStart(16, "0"));
      assert.equal(await client.close(30), true);
      const d = client.diagnostics();
      assert.equal(d.delivered, 3000);
      assert.equal(d.lost_since_boot, 0);
      const view = await receiver.inspect();
      assert.equal(view.operations.length, 3000);
      // 3000 events in batches of at most 1024: a handful of requests, not 3000.
      assert.ok(view.receipts.length === 3000, "each event keeps its own receipt");
    } finally {
      await receiver.stop();
      tmp.cleanup();
    }
  });
});

describe("batching", () => {
  test("lifecycle events go through the batch endpoint, spans in one OTLP request", async () => {
    const nomi = await scripted((seen) => (seen.path === "/v1/traces" ? { body: "" } : undefined));
    try {
      const client = new Client(nomi.endpoint, TOKEN, "app");
      for (let i = 0; i < 10; i++) client.observe("step", null, () => undefined);
      assert.equal(await client.close(5), true);
      const paths = nomi.requests.map((r) => r.path);
      assert.deepEqual([...new Set(paths)].sort(), ["/inspector/v1/lifecycle/batch", "/v1/traces"]);
      assert.ok(paths.length <= 4, `10 scopes took ${paths.length} requests`);
      const batch = JSON.parse(nomi.requests.find((r) => r.path.endsWith("/batch")).body);
      assert.equal(batch.version, 1);
      assert.ok(batch.events.length > 1);
      const headers = nomi.requests[0].headers;
      assert.equal(headers.authorization, "Bearer " + TOKEN);
      assert.equal(headers.origin, undefined);
      assert.equal(nomi.requests.find((r) => r.path === "/v1/traces").headers["content-type"], "application/x-protobuf");
      assert.equal(client.diagnostics().delivered, 20);
    } finally {
      await nomi.stop();
    }
  });

  test("a receiver without the batch endpoint (404) gets events one at a time, from then on", async () => {
    const nomi = await scripted((seen) => (seen.path.endsWith("/batch") ? { status: 404, body: "" } : undefined));
    try {
      const client = new Client(nomi.endpoint, TOKEN, "app");
      sendSome(client, 4);
      assert.equal(await client.flush(5), true);
      sendSome(client, 3, 4);
      assert.equal(await client.close(5), true);
      const paths = nomi.requests.map((r) => r.path);
      assert.equal(paths.filter((p) => p.endsWith("/batch")).length, 1);
      assert.equal(paths.filter((p) => p === "/inspector/v1/lifecycle").length, 7);
      assert.equal(client.diagnostics().delivered, 7);
      assert.equal(client.diagnostics().lost_since_boot, 0);
    } finally {
      await nomi.stop();
    }
  });

  test("one request stays under 1 MB and under the batch size", async () => {
    const nomi = await scripted(() => undefined);
    try {
      const client = new Client(nomi.endpoint, TOKEN, "app", { batchSize: 8, maxEventBytes: 32768 });
      const big = { blob: "x".repeat(12000) };
      for (let i = 0; i < 40; i++) client.lifecycle("start", "b".repeat(32), (i + 1).toString(16).padStart(16, "0"), "", big);
      assert.equal(await client.close(10), true);
      for (const request of nomi.requests) {
        assert.ok(request.body.length <= 1_000_000 + 64);
        if (request.path.endsWith("/batch")) assert.ok(JSON.parse(request.body).events.length <= 8);
      }
      assert.equal(client.diagnostics().delivered, 40);
    } finally {
      await nomi.stop();
    }
  });
});

describe("retries", () => {
  test("429, 502, 503 and 504 are retried; 500 and 400 are not", async () => {
    for (const [status, retried] of [[429, true], [502, true], [503, true], [504, true], [500, false], [400, false]]) {
      const nomi = await scripted((_, index) => (index === 0 ? { status, body: "" } : undefined));
      try {
        const client = new Client(nomi.endpoint, TOKEN, "app", { retries: 2 });
        sendSome(client, 1);
        const flushed = await client.flush(5);
        const d = client.diagnostics();
        assert.equal(flushed, true);
        assert.equal(nomi.requests.length, retried ? 2 : 1, `HTTP ${status}`);
        assert.equal(d.delivered, retried ? 1 : 0, `HTTP ${status}`);
        assert.equal(d.lost_since_boot, retried ? 0 : 1, `HTTP ${status}`);
        assert.equal(d.retries, retried ? 1 : 0, `HTTP ${status}`);
        await client.close(1);
      } finally {
        await nomi.stop();
      }
    }
  });

  test("Retry-After is honoured up to five seconds", async () => {
    const nomi = await scripted((_, index) => (index === 0 ? { status: 429, headers: { "retry-after": "1" }, body: "" } : undefined));
    try {
      const client = new Client(nomi.endpoint, TOKEN, "app");
      sendSome(client, 1);
      const [flushed, took] = await timed(() => client.flush(5));
      assert.equal(flushed, true);
      assert.ok(took >= 0.95 && took < 2.5, `waited ${took} s`);
      await client.close(1);
    } finally {
      await nomi.stop();
    }
  });

  test("a network error is retried, and the batch is held while nomi is unreachable", async () => {
    const port = await closedPort();
    const client = new Client(`http://127.0.0.1:${port}`, TOKEN, "app", { retries: 1 });
    sendSome(client, 2);
    await sleep(0.3);
    let d = client.diagnostics();
    assert.equal(d.last_delivery_failure_category, "connection_refused");
    assert.ok(d.retries >= 1);
    assert.equal(d.lost_since_boot, 0); // held, not lost, while the process runs
    assert.equal(d.queued_bytes > 0, true);
    // nomi comes up on that port: the held batch is delivered.
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => response.end('{"version":1,"durable":true}'));
    });
    await new Promise((done) => server.listen(port, "127.0.0.1", done));
    try {
      assert.equal(await client.flush(5), true);
      d = client.diagnostics();
      assert.equal(d.delivered, 2);
      assert.equal(d.lost_since_boot, 0);
      assert.equal(await client.close(2), true);
    } finally {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done));
    }
  });
});

describe("loss is counted and reported", () => {
  test("losses are reported to nomi as a running total with the next delivered event", async () => {
    const sent = [];
    const up = { ok: false };
    const client = new Client("http://127.0.0.1:1", TOKEN, "fixture", { retries: 0, batchSize: 1 });
    client._send = async (kind, payload) => {
      if (up.ok) sent.push([kind, payload]);
      return up.ok;
    };
    client.observe("while_down", null, () => undefined);
    await client.flush(2);
    const lost = client.diagnostics().lost_since_boot;
    assert.ok(lost >= 2); // the start event and the span were undelivered
    up.ok = true;
    client.observe("after_recovery", null, () => undefined);
    await client.flush(2);
    const reports = () => sent.filter(([k]) => k === "lifecycle").map(([, p]) => JSON.parse(p)).filter((e) => e.kind === "producer");
    assert.equal(reports().length, 1);
    const loss = reports()[0].metadata.coverage_loss;
    assert.deepEqual(loss, { lost_since_boot: lost, scope: "producer_boot", accounting: "best_effort", basis: "async_dropped_or_undelivered" });
    assert.equal(reports()[0].metadata.client_durable, false);
    // Nothing new was lost, so no further report.
    client.observe("steady", null, () => undefined);
    await client.flush(2);
    assert.equal(reports().length, 1);
    await client.close(1);
  });

  test("an event over the event or queue byte limit is dropped and counted", async () => {
    const client = new Client("http://127.0.0.1:1", TOKEN, "fixture", { retries: 0, maxEventBytes: 1024, maxQueueBytes: 1024 });
    assert.equal(client._enqueue("lifecycle", Buffer.alloc(2000, "x")), false);
    assert.equal(client.diagnostics().lost_since_boot, 1);
    await client.close(0.1);
  });

  test("the queue's byte limit includes the batch in flight", async () => {
    const client = new Client("http://127.0.0.1:1", TOKEN, "fixture", { queueSize: 100, maxEventBytes: 1024, maxQueueBytes: 2048, batchSize: 1 });
    let release;
    client._send = () => new Promise((done) => (release = () => done(false)));
    const accepted = [];
    for (let i = 0; i < 5; i++) accepted.push(client._enqueue("lifecycle", Buffer.alloc(1000, "x")));
    await sleep(0.05); // the first is now in flight; it still counts
    accepted.push(client._enqueue("lifecycle", Buffer.alloc(1000, "x")));
    assert.deepEqual(accepted, [true, true, false, false, false, false]);
    const d = client.diagnostics();
    assert.equal(d.queued_bytes, 2000);
    assert.equal(d.dropped, 4);
    assert.equal(d.max_queue_bytes, 2048);
    release();
    await client.close(0.1);
  });

  test("the queue's count limit drops and counts", async () => {
    const client = new Client("http://127.0.0.1:1", TOKEN, "fixture", { queueSize: 3 });
    sendSome(client, 5);
    const d = client.diagnostics();
    assert.equal(d.enqueued, 3);
    assert.equal(d.dropped, 2);
    assert.equal(d.lost_since_boot, 2);
    await client.close(0);
  });

  test("a refused token is said once, and never the token itself", { skip: needsReceiver }, async () => {
    const tmp = temporaryFolder();
    const receiver = await Receiver.start(tmp.folder);
    try {
      const client = new Client(receiver.endpoint, "y".repeat(32), "app");
      for (let i = 0; i < 3; i++) {
        sendSome(client, 2, i * 2);
        await sleep(0.2);
      }
      await client.close(2);
      const rejected = said.filter((line) => line.includes("rejected the write token"));
      assert.deepEqual(rejected, [
        "nomi: the receiver rejected the write token (HTTP 401); nothing from this process is being recorded. Check the token file belongs to this nomi home.",
      ]);
      assert.ok(said.every((line) => !line.includes("y".repeat(32))));
      assert.equal(said.filter((line) => line.includes("were not delivered")).length, 1);
    } finally {
      await receiver.stop();
      tmp.cleanup();
    }
  });

  test("a 500 answer is a loss with its status", async () => {
    const failing = await Answering.start(500);
    try {
      const client = new Client(failing.endpoint, TOKEN, "app");
      sendSome(client, 4);
      // As in the Python client, close() says whether the queue was emptied; an
      // event nomi refused is no longer queued. The loss is in the count and the line.
      assert.equal(await client.close(5), true);
      assert.equal(client.diagnostics().lost_since_boot, 4);
      assert.deepEqual(said, ["nomi: 4 events from this process were not delivered (last failure: http_rejection, HTTP 500); they are not in nomi."]);
    } finally {
      await failing.stop();
    }
  });
});

describe("the client's arguments", () => {
  test("only an https or numeric loopback http endpoint, a plausible token and a plain producer name", () => {
    const ok = () => new Client("http://127.0.0.1:4320", TOKEN, "app");
    assert.doesNotThrow(ok);
    assert.doesNotThrow(() => new Client("http://[::1]:4320/", TOKEN, "app"));
    assert.doesNotThrow(() => new Client("https://127.0.0.1:4320", TOKEN, "app"));
    // The full accept/refuse matrix, compared with Python's, is in parity.test.mjs.
    for (const endpoint of ["http://localhost:4320", "http://10.0.0.1:4320", "http://127.0.0.1", "http://127.0.0.1:4320/x", "http://127.0.0.1:4320/?a=1", "http://u@127.0.0.1:4320", "http://127.0.0.1:0", "http://127.0.0.999:1"]) {
      assert.throws(() => new Client(endpoint, TOKEN, "app"), /must be https:\/\/HOST\[:PORT\].*allowInsecureHttp: true/, endpoint);
    }
    assert.throws(() => new Client("http://127.0.0.1:4320", "short", "app"), /write token/);
    assert.throws(() => new Client("http://127.0.0.1:4320", "x".repeat(31) + " ", "app"), /write token/);
    assert.throws(() => new Client("http://127.0.0.1:4320", TOKEN, "bad name"), /producer/);
    assert.throws(() => new Client("http://127.0.0.1:4320", TOKEN, "app", { retries: 9 }), /delivery bounds/);
    assert.throws(() => new Client("http://127.0.0.1:4320", TOKEN, "app", { maxEventBytes: 2048, maxQueueBytes: 1024 }), /queue byte bound/);
    assert.throws(() => new Client("http://127.0.0.1:4320", TOKEN, "app", { delivery: "durable", spoolDirectory: "/x" }), /durable delivery requires explicit spool_directory and receiver source/);
  });

  test("the token is not shown by inspection or JSON", () => {
    const client = new Client("http://127.0.0.1:4320", "s".repeat(40), "app");
    const shown = JSON.stringify(client) + String(client) + JSON.stringify(client.diagnostics());
    assert.ok(!shown.includes("s".repeat(40)));
    assert.equal(client.token, "s".repeat(40));
  });
});

describe("the process is never kept alive", () => {
  const script = (body) => `
    const { Client, Observer } = require("runnomi-sdk");
    const started = Date.now();
    process.on("exit", () => console.log("exit after ms", Date.now() - started));
    ${body}`;
  const run = (source, env = {}) =>
    new Promise((done) => {
      const started = performance.now();
      const child = spawn(process.execPath, ["-e", source], { cwd: SDK_ROOT, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (c) => (out += c));
      child.stderr.on("data", (c) => (err += c));
      child.on("close", (code) => done({ code, out, err, took: (performance.now() - started) / 1000 }));
    });

  test("a client that is never closed does not hold the process, whatever nomi does", async () => {
    const silent = await Silent.start();
    try {
      for (const endpoint of [silent.endpoint, `http://127.0.0.1:${await closedPort()}`]) {
        const result = await run(script(`
          const client = new Client(${JSON.stringify(endpoint)}, "x".repeat(32), "app", { requestTimeout: 2, retries: 5 });
          for (let i = 0; i < 5; i++) client.lifecycle("start", "a".repeat(32), "000000000000000" + (i + 1));
          setTimeout(() => console.log("work done"), 100);`));
        assert.equal(result.code, 0, result.err);
        assert.match(result.out, /work done/);
        // The agent's own 100 ms of work, and nothing more: no 2 s request timeout,
        // no retry backoff.
        assert.ok(result.took < 1.5, `the process took ${result.took} s with nomi at ${endpoint}`);
      }
    } finally {
      await silent.stop();
    }
  });

  test("fromEnv delivers what is queued when the event loop empties, within its bound", { skip: needsReceiver }, async () => {
    const tmp = temporaryFolder();
    const receiver = await Receiver.start(tmp.folder);
    try {
      const result = await run(
        script(`
          const observer = Observer.fromEnv("app", { prefix: "T_NOMI" });
          observer.observe("turn", () => observer.observe("step", () => 1));
          console.log("setup", observer.setup);`),
        { T_NOMI_ENABLED: "1", T_NOMI_ENDPOINT: receiver.endpoint, T_NOMI_TOKEN_FILE: receiver.tokenFile, T_NOMI_PROFILE: "metadata" },
      );
      assert.equal(result.code, 0, result.err);
      assert.match(result.out, /setup enabled/);
      assert.equal(result.err, "");
      const view = await receiver.inspect();
      assert.equal(view.operations.length, 2);
      assert.ok(view.operations.every((o) => o.starts.length === 1 && o.terminals.length === 1));
    } finally {
      await receiver.stop();
      tmp.cleanup();
    }
  });

  test("with nomi hanging, the exit hook costs at most its bound", async () => {
    const silent = await Silent.start();
    const tmp = temporaryFolder();
    try {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(join(tmp.folder, "token"), "x".repeat(32));
      const result = await run(
        script(`
          const observer = Observer.fromEnv("app", { prefix: "T_NOMI" });
          observer.observe("turn", () => 1);`),
        { T_NOMI_ENABLED: "1", T_NOMI_ENDPOINT: silent.endpoint, T_NOMI_TOKEN_FILE: join(tmp.folder, "token"), T_NOMI_PROFILE: "metadata" },
      );
      assert.equal(result.code, 0, result.err);
      const ms = Number(/exit after ms (\d+)/.exec(result.out)[1]);
      // About CLOSE_ANSWER_WAIT for the attempt in flight; never the 1 s close timeout
      // plus a request timeout.
      assert.ok(ms < 900, `exit took ${ms} ms`);
      assert.match(result.err, /^nomi: 2 events from this process were not delivered \(last failure: no answer within close's wait\); they were sent and nomi may or may not have stored them\.\n$/);
    } finally {
      await silent.stop();
      tmp.cleanup();
    }
  });
});
