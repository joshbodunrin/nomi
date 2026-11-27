// Delivery over https: a fake receiver on 127.0.0.1 with a CA and certificates made
// in the test's temporary folder. Node reads NODE_EXTRA_CA_CERTS only when it starts,
// so each client runs in its own Node process; the CA is trusted only there.
// The Python counterpart is sdk/python/tests/test_endpoint_rule.py.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { SDK_ROOT, temporaryFolder, TOKEN } from "../test-support/receiver.mjs";
import { certificates, receiver } from "../test-support/tls.mjs";

const CHILD = `
const { Client } = require(${JSON.stringify(join(SDK_ROOT, "dist/cjs/index.js"))});
(async () => {
  const client = new Client(process.argv[1], ${JSON.stringify(TOKEN)}, "app", { retries: 0 });
  for (let i = 0; i < 3; i++) client.lifecycle("start", "a".repeat(32), (i + 1).toString(16).padStart(16, "0"));
  // Wait (up to 10 s) for the first attempt's own result, so a slow handshake on a
  // busy machine is not cut short by close's wait and read as something else.
  for (let i = 0; i < 200 && !client.diagnostics().last_delivery_success_at && !client.diagnostics().last_delivery_failure_at; i++) await new Promise((r) => setTimeout(r, 50));
  const complete = await client.close(2);
  console.log(JSON.stringify({ complete, ...client.diagnostics() }));
})();
`;

/** One client process sending three events to `endpoint`; its own account afterwards. */
function deliver(endpoint, env) {
  return new Promise((done, fail) => {
    const environment = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(NOMI_|OTEL_|NODE_EXTRA_CA_CERTS$|HTTPS?_PROXY$)/i.test(k))), ...env };
    const child = spawn(process.execPath, ["-e", CHILD, endpoint], { env: environment });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", fail);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, err);
        done({ ...JSON.parse(out), stderr: err });
      } catch (error) {
        fail(error);
      }
    });
  });
}

describe("delivery over https", () => {
  let folder;
  let cleanup;
  before(() => {
    ({ folder, cleanup } = temporaryFolder("nomi-ts-tls-"));
    certificates(folder);
  });
  after(() => cleanup());

  for (const [leaf, host] of [["ip", "127.0.0.1"], ["localhost", "localhost"]]) {
    test(`delivered to https://${host} with the CA from NODE_EXTRA_CA_CERTS`, async () => {
      const server = await receiver(folder, leaf);
      try {
        const got = await deliver(`https://${host}:${server.port}`, { NODE_EXTRA_CA_CERTS: join(folder, "ca.pem") });
        assert.equal(got.complete, true, JSON.stringify(got));
        assert.equal(got.delivered, 3);
        assert.equal(got.delivery_failed, 0);
        assert.equal(got.last_delivery_failure_category, null);
        assert.equal(got.stderr, "");
        assert.ok(server.requests.length >= 1);
        for (const request of server.requests) {
          // Host is the URL's host:port; the token travels inside TLS.
          assert.equal(request.host, `${host}:${server.port}`);
          assert.equal(request.authorization, "Bearer " + TOKEN);
        }
      } finally {
        await server.stop();
      }
    });
  }

  for (const [name, leaf, env] of [
    ["the CA is not given", "ip", () => ({})],
    ["the name does not match", "other", () => ({ NODE_EXTRA_CA_CERTS: join(folder, "ca.pem") })],
  ]) {
    test(`not delivered, and nothing thrown into the agent, when ${name}`, async () => {
      const server = await receiver(folder, leaf);
      try {
        const got = await deliver(`https://127.0.0.1:${server.port}`, env());
        assert.equal(server.requests.length, 0, "no request gets past the handshake");
        assert.equal(got.complete, false);
        assert.equal(got.delivered, 0);
        assert.equal(got.last_delivery_failure_category, "tls_error");
        // The usual not-delivered accounting: every event counted as lost and said once.
        assert.equal(got.lost_since_boot, 3);
        assert.match(got.stderr, /^nomi: 3 events from this process were not delivered \(last failure: tls_error\); they are not in nomi\.\n$/);
      } finally {
        await server.stop();
      }
    });
  }
});
