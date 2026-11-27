// Adapter matching under the endpoint rule: "this exporter sends to this nomi" is
// decided for a loopback http client as always (any loopback name, same port), and
// for a client sending to another host by its own scheme, host and port. The
// Python counterpart is in sdk/python/tests/test_endpoint_rule.py.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import { Client } from "runnomi-sdk";

import { SDK_ROOT, TOKEN } from "../test-support/receiver.mjs";

const require = createRequire(import.meta.url);
const { sendsTo } = require(join(SDK_ROOT, "dist/cjs/otel-export.js"));
const { exportsTo } = require(join(SDK_ROOT, "dist/cjs/integrations/claude-agent-sdk.js"));

const loopback = new Client("http://127.0.0.1:5150", TOKEN, "app");
const remote = new Client("https://nomi.test:5151", TOKEN, "app");
const remoteDefault = new Client("https://Nomi.Test", TOKEN, "app");
const remoteV6 = new Client("https://[2001:db8::10]:5152", TOKEN, "app");
const insecure = new Client("http://nomi:5150", TOKEN, "app", { allowInsecureHttp: true });

function withEnv(env, fn) {
  const saved = { OTEL_EXPORTER_OTLP_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT };
  delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
  delete process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}

const CASES = [
  // [client, endpoint, expected]
  [loopback, "http://127.0.0.1:5150", true],
  [loopback, "http://localhost:5150", true],
  [loopback, "http://[::1]:5150", true],
  [loopback, "http://127.0.0.1:5151", false],
  [loopback, "https://127.0.0.1:5150", false],
  [remote, "https://nomi.test:5151", true],
  [remote, "https://NOMI.test:5151/", true],
  [remote, "http://nomi.test:5151", false],
  [remote, "https://nomi.test", false],
  [remote, "https://other.test:5151", false],
  [remote, "http://127.0.0.1:5151", false],
  [remoteDefault, "https://nomi.test", true],
  [remoteDefault, "https://nomi.test:443", true],
  [remoteV6, "https://[2001:DB8:0::10]:5152", true],
  [insecure, "http://nomi:5150", true],
  [insecure, "http://127.0.0.1:5150", false],
  [insecure, "https://nomi:5150", false],
];

test("otel-export: an OTLP endpoint in the environment names this nomi", () => {
  for (const [client, endpoint, expected] of CASES) {
    assert.equal(withEnv({ OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }, () => sendsTo(client)), expected, `${client.scheme}://${client.host}:${client.port} ${endpoint}`);
    assert.equal(withEnv({ OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: endpoint + "/v1/traces" }, () => sendsTo(client)), expected, `traces ${endpoint}`);
  }
});

test("Claude Agent SDK: the program's OTLP endpoint is this nomi's, with the signal's path or none", () => {
  for (const [client, endpoint, expected] of CASES) {
    const base = endpoint.replace(/\/$/, "");
    assert.equal(exportsTo(client, { OTEL_EXPORTER_OTLP_ENDPOINT: endpoint }), expected, `${client.host} ${endpoint}`);
    assert.equal(exportsTo(client, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: base + "/v1/traces" }), expected, `traces ${endpoint}`);
    assert.equal(exportsTo(client, { OTEL_EXPORTER_OTLP_ENDPOINT: base + "/somewhere" }), false, `path ${endpoint}`);
  }
});
