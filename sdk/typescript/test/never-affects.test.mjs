// nomi never affects the agent, in any state nomi can be in (the TypeScript
// counterpart of the Python suite's test_never_affects_agent.py).
//
// Each case runs a small agent as its own process, once without nomi and once with
// nomi in one state. The two runs must match: the same answer and exit code, the
// same requests to the model provider (header for header), and nothing on stderr
// the app did not print apart from at most one `nomi:` line (two when the token is
// refused: the line saying so, and the line counting what was lost).
//
// Added time is checked apart, only with NOMI_TIMING=1 (`npm run test:timing`), and
// run alone: other load on the machine moves single runs by more than the limits.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { addedTime, differences, nomiIn, nomiLines, runAgent, STATES, noNomiLineWithNomiUp } from "../test-support/never-affects.mjs";
import { receiverProgram, SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";
import { certificates, receiver as tlsReceiver } from "../test-support/tls.mjs";

// One agent file per route; an adapter's test adds its own file to its own list.
const ROUTES = { manual: join(SDK_ROOT, "test/agents/manual.mjs") };
const skip = receiverProgram() ? false : "needs the nomi-receiver program: set NOMI_RECEIVER to its path";

for (const [route, agent] of Object.entries(ROUTES)) {
  describe(`never affects the agent: ${route}`, { skip }, () => {
    const tmp = temporaryFolder();
    let baseline;
    before(async () => {
      baseline = await runAgent(agent, join(tmp.folder, "off"));
    });
    after(() => tmp.cleanup());

    test("the baseline answers", () => {
      assert.equal(baseline.exit, 0, baseline.stderr.join("\n"));
      assert.deepEqual(baseline.stdout, ["A-1 was delivered."]);
      assert.equal(baseline.requests.length, 2);
      assert.deepEqual(nomiLines(baseline), []);
    });

    for (const state of STATES) {
      test(`nomi ${state}`, async () => {
        const nomi = await nomiIn(state, join(tmp.folder, state));
        let on;
        try {
          on = await runAgent(agent, join(tmp.folder, state), { nomi });
        } finally {
          await nomi.stop();
        }
        // A refused token is said in a line of its own, once, besides the closing
        // line that counts what was lost, exactly as the Python SDK does: two lines.
        assert.deepEqual(differences(baseline, on, { nomiLineLimit: state === "401" ? 2 : 1 }), []);
        const lines = nomiLines(on);
        if (state === "up") {
          // The condition this assumes (the receiver answers within close's 0.25 s wait: no
          // other process syncing to disk heavily) is stated in noNomiLineWithNomiUp; a
          // failure says the load and the receiver's answer time.
          assert.deepEqual(await noNomiLineWithNomiUp(lines), []);
          // And it was recorded: the turn, two model calls and the tool call.
          const view = await nomi.receiver.inspect();
          assert.equal(view.operations.length, 4);
          assert.ok(view.operations.every((o) => o.starts.length === 1 && o.terminals.length === 1));
        }
        // The loss is said, as for any undelivered event; a refused token says so.
        if (state === "enqueue") assert.match(lines[0], /^nomi: \d+ events from this process were not delivered \(last failure: nomi_internal_error\)/);
        if (state === "401") {
          assert.match(lines[0], /^nomi: the receiver rejected the write token \(HTTP 401\); nothing from this process is being recorded\. Check the token file belongs to this nomi home\.$/);
          assert.match(lines[1], /^nomi: \d+ events from this process were not delivered \(last failure: http_rejection, HTTP 401\); they are not in nomi\.$/);
          assert.equal(lines.length, 2);
        }
        if (state === "down") assert.match(lines[0], /were not delivered \(last failure: connection_refused\); they are not in nomi\.$/);
        if (state === "500") assert.match(lines[0], /were not delivered \(last failure: http_rejection, HTTP 500\)/);
        if (state === "hang") assert.match(lines[0], /were not delivered \(last failure: (no answer within close's wait|timeout)\)/);
      });
    }
  });
}

// Durable delivery ({prefix}_SPOOL_DIR and {prefix}_SOURCE): the same comparison in
// every state nomi can be in, plus a reset connection, a black hole, a spool whose disk
// is full and a spool folder the agent cannot write. Each state's one line says what
// happened to the events: kept on disk for the next process, refused, or not kept.
const DURABLE_STATES = ["up", "down", "hang", "500", "401", "reset", "blackhole", "diskfull", "unwritable"];
for (const [route, agent] of Object.entries(ROUTES)) {
  describe(`never affects the agent, durable delivery: ${route}`, { skip }, () => {
    const tmp = temporaryFolder();
    let baseline;
    before(async () => {
      baseline = await runAgent(agent, join(tmp.folder, "off"));
    });
    after(() => tmp.cleanup());

    for (const state of DURABLE_STATES) {
      test(`nomi ${state}`, async () => {
        const folder = join(tmp.folder, state);
        const nomi = await nomiIn(state, folder);
        let on;
        try {
          on = await runAgent(agent, folder, { nomi, durable: state === "unwritable" ? "unwritable" : true });
        } finally {
          await nomi.stop();
        }
        // A refused token and a full disk are each said at once, besides the closing line.
        assert.deepEqual(differences(baseline, on, { nomiLineLimit: state === "401" || state === "diskfull" ? 2 : 1 }), []);
        const lines = nomiLines(on);
        const kept = /^nomi: \d+ events from this process are kept in the durable spool \((last failure: [^)]+|not sent before close)\); they are sent when a process next starts with this spool\.$/;
        if (state === "up") {
          const pending = readdirSync(join(folder, "spool")).filter((n) => n.endsWith(".pending"));
          const view = await nomi.receiver.inspect();
          if (lines.length === 1 && /kept in the durable spool \(last failure: no answer within close's wait\)/.test(lines[0]) && pending.length) {
            // Every durable request is synced by the receiver before it answers; on a
            // loaded machine that answer can come after close's 0.25 s wait. Nothing is
            // lost: the events nomi had not confirmed are in the spool for the next
            // process, and the line says so (docs: "Durable delivery" in the README).
            assert.ok(view.operations.length >= 1);
          } else {
            assert.deepEqual(await noNomiLineWithNomiUp(lines), []);
            assert.equal(view.operations.length, 4);
            assert.ok(view.operations.every((o) => o.starts.length === 1 && o.terminals.length === 1));
            assert.deepEqual(pending, []);
          }
        }
        if (["down", "hang", "reset", "blackhole"].includes(state)) {
          assert.equal(lines.length, 1);
          assert.match(lines[0], kept);
          // Nothing lost: every event is on disk for the next process.
          assert.ok(readdirSync(join(folder, "spool")).filter((n) => n.endsWith(".pending")).length >= 8);
        }
        if (state === "500" || state === "401") {
          assert.match(lines.at(-1), /^nomi: \d+ events from this process were refused by nomi \(last failure: http_rejection, HTTP (500|401)\); they are kept in the spool for review and are not in nomi\.$/);
        }
        if (state === "401") assert.match(lines[0], /^nomi: the receiver rejected the write token \(HTTP 401\)/);
        if (state === "diskfull") {
          // Durable delivery is off for the process, said at once. With nomi up the
          // events are delivered from memory; any nomi did not take within close's
          // wait (a loaded machine) are said as lost in the closing line.
          assert.equal(lines[0], "nomi: the durable spool could not be written (ENOSPC); from now on events from this process are held in memory only, and those nomi has not taken by exit are lost (said then).");
          const view = await nomi.receiver.inspect();
          if (lines.length === 1) assert.equal(view.operations.length, 4);
          else assert.match(lines[1], /^nomi: \d+ events from this process were not kept \(the spool could not be written \(ENOSPC\)\); they are not in nomi\.$/);
        }
        if (state === "unwritable") {
          assert.deepEqual(lines, ["nomi: not recording (setup failed: durable spool: spool_directory must be owned by this user with mode 0700)"]);
        }
      });
    }
  });
}

// nomi over https on this machine: a fake receiver with a CA made in the test's
// folder (no Docker, no network), up with its CA given through NODE_EXTRA_CA_CERTS,
// and with the CA not given, so every handshake is refused.
describe("never affects the agent over https: manual", () => {
  const agent = ROUTES.manual;
  const tmp = temporaryFolder();
  let baseline;
  before(async () => {
    certificates(tmp.folder);
    baseline = await runAgent(agent, join(tmp.folder, "off"));
  });
  after(() => tmp.cleanup());

  for (const [trusted, durable] of [[true, false], [false, false], [true, true], [false, true]]) {
    test(`${trusted ? "https, CA given" : "https, certificate refused"}${durable ? ", durable delivery" : ""}`, async () => {
      assert.equal(process.env.NODE_EXTRA_CA_CERTS, undefined, "run without NODE_EXTRA_CA_CERTS of its own");
      const server = await tlsReceiver(tmp.folder, "ip");
      let on;
      try {
        on = await runAgent(agent, join(tmp.folder, (trusted ? "https-up" : "https-refused") + (durable ? "-durable" : "")), {
          nomi: { endpoint: `https://127.0.0.1:${server.port}` },
          env: trusted ? { NODE_EXTRA_CA_CERTS: join(tmp.folder, "ca.pem") } : {},
          durable,
        });
      } finally {
        await server.stop();
      }
      assert.deepEqual(differences(baseline, on, { nomiLineLimit: 1 }), []);
      const lines = nomiLines(on);
      if (trusted) {
        assert.ok(server.requests.length >= 1);
        assert.deepEqual(lines, []);
      } else {
        assert.equal(server.requests.length, 0);
        if (durable) assert.match(lines[0], /^nomi: \d+ events from this process are kept in the durable spool \(last failure: tls_error\); they are sent when a process next starts with this spool\.$/);
        else assert.match(lines[0], /^nomi: \d+ events from this process were not delivered \(last failure: tls_error\); they are not in nomi\.$/);
      }
    });
  }
});

// Added time: the median, over ROUNDS rounds, of each state's run minus the same
// round's baseline, in total (`elapsed`) and after the app's last output
// (`exitTime`, the agent's exit). test-support/timing-limits.mjs has the limits, the
// measurements they were set from and their spread.
describe("added time", { skip: skip || (process.env.NOMI_TIMING === "1" ? false : "timing check: run `npm run test:timing` alone, on an otherwise idle machine") }, () => {
  // Each route once as it is, once with durable delivery (its own spool in each run's
  // folder; a reset connection and a black hole timed besides).
  const cases = Object.entries(ROUTES).flatMap(([route, agent]) => [
    [route, agent, {}],
    [`${route}-durable`, agent, { runOptions: { durable: true }, also: ["down", "reset", "blackhole"] }],
  ]);
  for (const [route, agent, options] of cases) {
    test(route, { timeout: 900000 }, async () => {
      const { LIMITS, ROUNDS, LINGER } = await import("../test-support/timing-limits.mjs");
      const tmp = temporaryFolder();
      try {
        const added = await addedTime(agent, tmp.folder, { rounds: ROUNDS, linger: LINGER, ...options });
        const over = [];
        for (const [state, metrics] of Object.entries(added)) {
          for (const [metric, { median, runs }] of Object.entries(metrics)) {
            const limit = LIMITS[route][state][metric];
            const line = `${state} ${metric}: median ${median >= 0 ? "+" : ""}${median.toFixed(3)} s, limit ${limit} s (runs ${runs.map((v) => (v >= 0 ? "+" : "") + v.toFixed(2)).join(", ")})`;
            console.log(line);
            if (median >= limit) over.push(line);
          }
        }
        assert.deepEqual(over, []);
      } finally {
        tmp.cleanup();
      }
    });
  }
});
