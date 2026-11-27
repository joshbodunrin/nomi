// A plain TCP forwarder on another loopback port in front of the receiver, as an
// SSH -L/-R tunnel or a local port forwarder is: the agent sends
// Host: 127.0.0.1:<forwarder port>, which the receiver accepts only when that is
// listed with -accept-host. Everything here binds 127.0.0.1, on ports 5200-5299.
import assert from "node:assert/strict";
import { connect, createServer } from "node:net";
import { describe, test } from "node:test";

import { Client, Observer } from "runnomi-sdk";

import { Home, nomiProgram, Receiver, receiverProgram, temporaryFolder, TOKEN } from "../test-support/receiver.mjs";

const needsReceiver = receiverProgram() ? false : "needs the nomi-receiver program: set NOMI_RECEIVER to its path";
const needsHome = receiverProgram() && nomiProgram() ? false : "needs the nomi and nomi-receiver programs: set NOMI_BIN and NOMI_RECEIVER";

/** `n` ports in 5200-5299 that nothing listens on now. */
async function ports(n) {
  const free = [];
  for (let port = 5200; port < 5300 && free.length < n; port++) {
    const ok = await new Promise((done) => {
      const server = createServer();
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
    });
    if (ok) free.push(port);
  }
  if (free.length < n) throw new Error("not enough free ports in 5200-5299");
  return free;
}

/** Copies bytes both ways between 127.0.0.1:listenPort and 127.0.0.1:targetPort. */
async function forwarder(listenPort, targetPort) {
  const sockets = new Set();
  let connections = 0;
  const server = createServer((inbound) => {
    connections++;
    const outbound = connect(targetPort, "127.0.0.1");
    for (const s of [inbound, outbound]) {
      sockets.add(s);
      s.on("close", () => sockets.delete(s));
      s.on("error", () => {});
    }
    inbound.pipe(outbound);
    outbound.pipe(inbound);
    inbound.on("close", () => outbound.destroy());
    outbound.on("close", () => inbound.destroy());
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(listenPort, "127.0.0.1", done);
  });
  return {
    connections: () => connections,
    close: () =>
      new Promise((done) => {
        for (const s of sockets) s.destroy();
        server.close(() => done());
      }),
  };
}

const sendRun = async (endpoint, token) => {
  const client = new Client(endpoint, token, "forwarded-app");
  const observer = new Observer(client);
  observer.observe("handle_ticket", { workflow: "support", group: "ticket-1", step: "resolve" }, () => "done");
  const closed = await client.close(5);
  return { closed, diagnostics: client.diagnostics() };
};

describe("a forwarder on another port", () => {
  test("is refused without -accept-host and stored with it", { skip: needsReceiver }, async () => {
    const [receiverPort, forwarderPort] = await ports(2);
    for (const accept of [false, true]) {
      const tmp = temporaryFolder();
      const receiver = await Receiver.start(tmp.folder, { address: `127.0.0.1:${receiverPort}`, args: accept ? ["-accept-host", `127.0.0.1:${forwarderPort}`] : [] });
      const forward = await forwarder(forwarderPort, receiverPort);
      try {
        const { diagnostics } = await sendRun(`http://127.0.0.1:${forwarderPort}`, TOKEN);
        assert.ok(forward.connections() > 0, "the SDK went through the forwarder");
        const view = await receiver.inspect();
        if (accept) {
          assert.ok(diagnostics.delivered > 0 && diagnostics.lost_since_boot === 0, JSON.stringify(diagnostics));
          assert.ok(view.receipts.length > 0 && view.operations.length > 0, "stored");
        } else {
          assert.equal(diagnostics.delivered, 0, JSON.stringify(diagnostics));
          assert.equal(view.receipts.length, 0, "Host 127.0.0.1:<forwarder port> refused without -accept-host");
        }
      } finally {
        await forward.close();
        await receiver.stop();
        tmp.cleanup();
      }
    }
  });

  test("a managed home with -receiver-accept-host stores the run", { skip: needsHome }, async () => {
    const [viewerPort, receiverPort, forwarderPort] = await ports(3);
    const tmp = temporaryFolder();
    const home = await Home.start(tmp.folder, { viewerPort, port: receiverPort, configureArgs: ["-receiver-accept-host", `127.0.0.1:${forwarderPort}`] });
    const forward = await forwarder(forwarderPort, receiverPort);
    try {
      const { closed, diagnostics } = await sendRun(`http://127.0.0.1:${forwarderPort}`, home.writeToken());
      assert.equal(closed, true, JSON.stringify(diagnostics));
      assert.ok(forward.connections() > 0, "the SDK went through the forwarder");
      const runs = await home.runs(1);
      assert.equal(runs.length, 1);
      const doctor = JSON.parse(home.cli("doctor"));
      assert.deepEqual(doctor.receiver.network_exposure.accepted_hosts, [`127.0.0.1:${receiverPort}`, `127.0.0.1:${forwarderPort}`]);
    } finally {
      await forward.close();
      await home.stop();
      tmp.cleanup();
    }
  });
});
