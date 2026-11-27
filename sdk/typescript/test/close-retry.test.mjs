// A batch nomi refuses with 429 during close (its two request slots busy, as when
// several processes close at once) is sent again inside the wait close already had for
// that attempt, never past it: after Retry-After when that fits, else after a short
// backoff, else not at all, and then lost and said as before. The Python SDK's
// tests/test_close_retry.py checks the same. docs/remote-cases.md, "429 at close".
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { SDK_ROOT, TOKEN } from "../test-support/receiver.mjs";

const require = createRequire(import.meta.url);
const sdk = require(join(SDK_ROOT, "dist/cjs/index.js"));
const clientModule = require(join(SDK_ROOT, "dist/cjs/client.js"));
const { Client, setNoticeSink } = sdk;
const { CLOSE_ANSWER_WAIT, REMOTE_CLOSE_ANSWER_WAIT } = clientModule;
// Timers, the event loop and a loaded machine; the bound itself is close's wait.
const SLACK = 0.1;

/** Answers the first `refuse` requests 429 (with `retryAfter`, when given) and the rest
 * like the receiver, each after `delay` ms; records when each arrived (seconds). */
async function busy(refuse, retryAfter = null, delay = 10, tracesOnly = false) {
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      server.arrived.push(performance.now() / 1000);
      const refused = tracesOnly ? request.url === "/v1/traces" : server.arrived.length <= refuse;
      setTimeout(() => {
        const body = refused ? "request rejected\n" : request.url === "/v1/traces" ? "" : '{"version": 1, "receipt_id": "x", "durable": true}';
        const headers = { "content-length": body.length };
        if (refused && retryAfter !== null) headers["retry-after"] = retryAfter;
        response.writeHead(refused ? 429 : 200, headers).end(body);
      }, delay);
    });
  });
  server.arrived = [];
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  server.port = server.address().port;
  return server;
}

function stop(server) {
  server.closeAllConnections();
  server.close();
}

async function closing(server, remote, { events = 5, timeout = 5, ...options } = {}) {
  const c = new Client(`http://127.0.0.1:${server.port}`, TOKEN, "app", { remote, ...options });
  for (let i = 0; i < events; i++) c.lifecycle("start", (i + 1).toString(16).padStart(32, "0"), (i + 1).toString(16).padStart(16, "0"));
  const lines = [];
  setNoticeSink((line) => lines.push(line));
  const started = performance.now();
  try {
    const closed = await c.close(timeout);
    return { c, closed, held: (performance.now() - started) / 1000, lines: lines.filter((l) => l.includes("not delivered")) };
  } finally {
    setNoticeSink(null);
  }
}

for (const remote of [false, true]) {
  const kind = remote ? "remote" : "loopback";

  test(`${kind}: a batch refused at close is sent again and stored`, async () => {
    const server = await busy(2, "1");
    try {
      const { c, closed, held, lines } = await closing(server, remote);
      const d = c.diagnostics();
      assert.equal(closed, true);
      assert.deepEqual([d.lost_since_boot, d.delivered], [0, 5], JSON.stringify(d));
      assert.equal(server.arrived.length, 3);
      assert.ok(c._closeBusy.resent >= 1 && c._closeBusy.given_up === 0, JSON.stringify(c._closeBusy));
      assert.deepEqual(lines, []);
      // Retry-After (1 s) does not fit, so each resend came after the short backoff.
      assert.ok(held < (remote ? REMOTE_CLOSE_ANSWER_WAIT : CLOSE_ANSWER_WAIT) + SLACK, String(held));
    } finally {
      stop(server);
    }
  });

  for (const retryAfter of ["1", "30", null]) {
    test(`${kind}: refused every time (Retry-After ${retryAfter}), close holds no longer than its wait and says the loss`, async () => {
      const server = await busy(1e9, retryAfter);
      try {
        const { c, closed, held, lines } = await closing(server, remote);
        const wait = remote ? REMOTE_CLOSE_ANSWER_WAIT : CLOSE_ANSWER_WAIT;
        assert.ok(held < wait + SLACK, String(held));
        assert.equal(closed, false);
        assert.ok(server.arrived.length >= 2, "sent again inside the wait");
        assert.equal(c.diagnostics().lost_since_boot, 5);
        assert.equal(lines.length, 1);
        assert.ok(lines[0].startsWith("nomi: 5 events from this process were not delivered (last failure: "), lines[0]);
        assert.ok(lines[0].includes("HTTP 429") || lines[0].includes("no answer within close's wait"), lines[0]);
      } finally {
        stop(server);
      }
    });
  }
}

test("a close limit shorter than the wait still bounds the hold", async () => {
  const server = await busy(1e9, "1");
  try {
    const { c, closed, held } = await closing(server, true, { timeout: 0.4 });
    assert.equal(closed, false);
    assert.ok(held < 0.4 + SLACK, String(held));
    assert.equal(c.diagnostics().lost_since_boot, 5);
  } finally {
    stop(server);
  }
});

test("Retry-After that does not fit gives way to the short backoff", async () => {
  const server = await busy(1, "1");
  try {
    const { c, closed } = await closing(server, false);
    assert.equal(closed, true);
    assert.equal(c.diagnostics().lost_since_boot, 0);
    const [first, second] = server.arrived;
    assert.ok(second - first < 0.05 + 0.05 + SLACK, String(second - first));
  } finally {
    stop(server);
  }
});

test("Retry-After is honoured when it fits (Retry-After: 0)", async () => {
  const server = await busy(1, "0");
  try {
    const { c, closed } = await closing(server, false);
    assert.equal(closed, true);
    assert.equal(c.diagnostics().lost_since_boot, 0);
    const [first, second] = server.arrived;
    // No backoff before the resend: the answer's own 10 ms, and the event loop.
    assert.ok(second - first < 0.045, String(second - first));
  } finally {
    stop(server);
  }
});

test("outside close, a 429 is retried as before (after Retry-After)", async () => {
  const server = await busy(1, "1", 0);
  try {
    const c = new Client(`http://127.0.0.1:${server.port}`, TOKEN, "app");
    c.lifecycle("start", "1".repeat(32), "1".repeat(16));
    for (let n = 0; n < 300 && server.arrived.length < 2; n++) await new Promise((r) => setTimeout(r, 10));
    const [first, second] = server.arrived;
    assert.ok(second - first >= 0.99, String(second - first));
    assert.equal(await c.close(2), true);
    assert.deepEqual(c._closeBusy, { refused: 0, resent: 0, given_up: 0 });
  } finally {
    stop(server);
  }
});

for (const remote of [false, true]) {
  test(`${remote ? "remote" : "loopback"}: given up, the rest of the round is not sent`, async () => {
    // Spans refused every time, events accepted: once close gives up on the spans, the
    // round's events are not sent after the deadline.
    const server = await busy(0, "1", 10, true);
    try {
      const c = new Client(`http://127.0.0.1:${server.port}`, TOKEN, "app", { remote });
      await new Promise((r) => setTimeout(r, 100));
      for (let i = 0; i < 3; i++) c.observe(`op-${i}`, null, () => undefined);
      const lines = [];
      setNoticeSink((line) => lines.push(line));
      const started = performance.now();
      const closed = await c.close(5);
      const held = (performance.now() - started) / 1000;
      setNoticeSink(null);
      assert.equal(closed, false);
      assert.ok(held < (remote ? REMOTE_CLOSE_ANSWER_WAIT : CLOSE_ANSWER_WAIT) + SLACK, String(held));
      const said = lines.filter((l) => l.includes("not delivered"));
      assert.equal(said.length, 1);
      assert.ok(!said[0].includes("HTTP 200") && (said[0].includes("HTTP 429") || said[0].includes("no answer")), said[0]);
    } finally {
      setNoticeSink(null);
      stop(server);
    }
  });
}
