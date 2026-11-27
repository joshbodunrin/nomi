// Setting up: Observer.fromEnv and Observer.optional never throw and always return
// a usable observer; Client.fromHome reads a managed home with the Python SDK's file
// checks; the declared_* helpers and Client.operation put declarations on the wire.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import * as nomi from "runnomi-sdk";
import { Client, declaredAction, declaredContext, declaredExternalId, declaredLink, declaredRunLink, declaredSession, declaredTrigger, Observer, setNoticeSink } from "runnomi-sdk";

import { pythonJson, pythonProgram } from "../test-support/python.mjs";
import { temporaryFolder } from "../test-support/receiver.mjs";
import { capture } from "../test-support/wire.mjs";

let said = [];
before(() => setNoticeSink((line) => said.push(line)));
afterEach(() => {
  said = [];
  for (const key of Object.keys(process.env)) if (key.startsWith("T_SETUP") || key === "CREDENTIALS_DIRECTORY") delete process.env[key];
});
after(() => setNoticeSink(null));

describe("Observer.fromEnv", () => {
  const tmp = temporaryFolder("nomi-ts-setup-");
  const token = join(tmp.folder, "token");
  before(() => writeFileSync(token, "x".repeat(32) + "\n"));
  after(() => tmp.cleanup());
  const on = (extra = {}) => Object.assign(process.env, { T_SETUP_ENABLED: "1", T_SETUP_ENDPOINT: "http://127.0.0.1:9", T_SETUP_TOKEN_FILE: token, ...extra });

  test("off unless {prefix}_ENABLED=1: every call is a no-op, nothing is said", async () => {
    const o = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.equal(o.setup, "disabled");
    assert.equal(o.client, null);
    assert.equal(o.observe("x", () => 1), 1);
    assert.deepEqual(said, []);
    assert.equal(await o.close(), true);
  });

  test("the dev profile records content and says so once; metadata records none", async () => {
    on();
    const dev = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.equal(dev.setup, "enabled");
    assert.equal(dev.client.captureContent, true);
    assert.deepEqual([dev.client.maxEventBytes, dev.client.maxQueueBytes, dev.client.retries, dev.client.requestTimeout, dev.client.batchSize], [32768, 16 * 1024 * 1024, 1, 1.0, 256]);
    const again = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.deepEqual(said, ["nomi: content capture on: prompts, replies and error messages are recorded (redacted, bounded); set T_SETUP_PROFILE=metadata to turn it off"]);
    assert.ok(again.notes[0].startsWith("content capture on"));
    on({ T_SETUP_PROFILE: "metadata" });
    const meta = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.equal(meta.client.captureContent, false);
    assert.deepEqual([meta.client.maxEventBytes, meta.client.maxQueueBytes], [8192, 4 * 1024 * 1024]);
    assert.deepEqual(meta.notes, []);
    on({ T_SETUP_PROFILE: "bogus" });
    const unknown = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.equal(unknown.client.captureContent, false);
    assert.deepEqual(unknown.notes, ["unknown profile 'bogus'; used 'metadata'"]);
    for (const each of [dev, again, meta, unknown]) await each.close(0);
  });

  test("explicit options override the profile; the event size is clamped with a note", async () => {
    on({ T_SETUP_PROFILE: "metadata" });
    const o = Observer.fromEnv("app", { prefix: "T_SETUP", maxEventBytes: 999999, retries: 0, requestTimeout: 0.2 });
    assert.equal(o.client.maxEventBytes, 32768);
    assert.equal(o.client.retries, 0);
    assert.equal(o.client.requestTimeout, 0.2);
    assert.deepEqual(o.notes, ["max_event_bytes 999999 clamped to 32768"]);
    await o.close(0);
  });

  test("misconfigured: never throws, records nothing, says why in one line", async () => {
    const check = (env, expected) => {
      for (const key of Object.keys(process.env)) if (key.startsWith("T_SETUP")) delete process.env[key];
      Object.assign(process.env, { T_SETUP_ENABLED: "1", ...env });
      said = [];
      const o = Observer.fromEnv("app", { prefix: "T_SETUP" });
      assert.equal(o.setup, "setup_failed");
      assert.equal(o.client, null);
      assert.equal(o.observe("x", () => 1), 1);
      assert.deepEqual(said, ["nomi: not recording (" + expected + ")"]);
      assert.deepEqual(o.diagnostics().setup_notes, [expected]);
    };
    check({}, "T_SETUP_ENDPOINT is not set");
    check({ T_SETUP_ENDPOINT: "http://127.0.0.1:9" }, "no token: set T_SETUP_TOKEN_FILE or load credential 'nomi-write-token'");
    check({ T_SETUP_ENDPOINT: "http://127.0.0.1:9", T_SETUP_TOKEN_FILE: join(tmp.folder, "missing") }, "setup failed: Error");
    // Plain http off this machine is refused without allowInsecureHttp (https is accepted).
    check({ T_SETUP_ENDPOINT: "http://example.com:5150", T_SETUP_TOKEN_FILE: token }, "setup failed: RangeError");
    writeFileSync(join(tmp.folder, "short"), "short");
    check({ T_SETUP_ENDPOINT: "http://127.0.0.1:9", T_SETUP_TOKEN_FILE: join(tmp.folder, "short") }, "setup failed: RangeError");
    assert.ok(!said.join("").includes("short"));
  });

  test("the token can come from the systemd credentials directory", async () => {
    writeFileSync(join(tmp.folder, "nomi-write-token"), "c".repeat(40));
    Object.assign(process.env, { T_SETUP_ENABLED: "1", T_SETUP_ENDPOINT: "http://127.0.0.1:9", T_SETUP_PROFILE: "metadata", CREDENTIALS_DIRECTORY: tmp.folder });
    const o = Observer.fromEnv("app", { prefix: "T_SETUP" });
    assert.equal(o.setup, "enabled");
    assert.equal(o.client.token, "c".repeat(40));
    await o.close(0);
  });

  test("project and agent: arguments, overridden by the environment; invalid names are unknown", async () => {
    on({ T_SETUP_PROFILE: "metadata" });
    const a = Observer.fromEnv("app", { prefix: "T_SETUP", project: "desk", agent: "triage" });
    assert.deepEqual([a.client.identity.project, a.client.identity.agent, a.client.identity.agent_basis], ["desk", "triage", "declared"]);
    on({ T_SETUP_PROJECT: "from-env", T_SETUP_AGENT: "bad name!" });
    const b = Observer.fromEnv("app", { prefix: "T_SETUP", project: "desk", agent: "triage" });
    assert.deepEqual([b.client.identity.project, b.client.identity.agent, b.client.identity.agent_basis], ["from-env", "app", "producer_name"]);
    assert.deepEqual(b.notes, ["invalid agent name 'bad name!': recorded as unknown"]);
    await a.close(0);
    await b.close(0);
  });

  test("a spool directory with a source turns durable delivery on (the spool is made private, mode 0700)", async () => {
    const folder = mkdtempSync(join(tmpdir(), "nomi-ts-spool-"));
    try {
      on({ T_SETUP_PROFILE: "metadata", T_SETUP_SPOOL_DIR: join(folder, "spool"), T_SETUP_SOURCE: "s" });
      const o = Observer.fromEnv("app", { prefix: "T_SETUP" });
      assert.equal(o.setup, "enabled");
      assert.equal(o.client.delivery, "durable");
      assert.equal(o.diagnostics().client_durable, true);
      assert.deepEqual(said, []);
      assert.equal(statSync(join(folder, "spool")).mode & 0o777, 0o700);
      await o.close(0);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe("Observer.optional", () => {
  test("a factory that throws gives a disabled observer marked setup_failed", () => {
    const failed = Observer.optional(() => { throw new Error("no config"); });
    assert.equal(failed.setup, "setup_failed");
    assert.equal(failed.observe("x", () => 2), 2);
    assert.equal(Observer.optional(null).setup, "disabled");
    assert.equal(Observer.optional(() => new Client("http://127.0.0.1:9", "x".repeat(32), "app"), { enabled: false }).setup, "disabled");
    const enabled = Observer.optional(() => new Client("http://127.0.0.1:9", "x".repeat(32), "app"));
    assert.equal(enabled.setup, "enabled");
    assert.deepEqual(enabled.diagnostics().capabilities, ["owned-scopes/1", "responses-sync/1", "decisions/1", "groups/1", "expected-exceptions/1"]);
  });
});

describe("Client.fromHome", () => {
  const tmp = temporaryFolder("nomi-ts-home-");
  after(() => tmp.cleanup());
  const home = (name, config = { version: 2, mode: "sdk", sdk: { source: "my-agent", listen: "127.0.0.1:4320" } }) => {
    const dir = join(tmp.folder, name);
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(join(dir, "config.json"), JSON.stringify(config), { mode: 0o600 });
    writeFileSync(join(dir, "write-token"), "w".repeat(43) + "\n", { mode: 0o600 });
    return dir;
  };

  test("reads the receiver address and the write token of the chosen home", async () => {
    const client = Client.fromHome(home("good"), "app");
    assert.deepEqual([client.host, client.port, client.token], ["127.0.0.1", 4320, "w".repeat(43)]);
    await client.close(0);
  });

  test("the same file checks as the Python SDK: private, owned, regular, not a link", () => {
    const readable = home("group-readable");
    chmodSync(join(readable, "write-token"), 0o640);
    assert.throws(() => Client.fromHome(readable, "app"), /private user-owned configuration required/);
    const config = home("config-readable");
    chmodSync(join(config, "config.json"), 0o644);
    assert.throws(() => Client.fromHome(config, "app"), /private user-owned configuration required/);
    const linked = join(tmp.folder, "linked");
    mkdirSync(linked);
    writeFileSync(join(linked, "config.json"), JSON.stringify({ version: 2, mode: "sdk", sdk: { source: "s", listen: "127.0.0.1:4320" } }), { mode: 0o600 });
    symlinkSync(join(tmp.folder, "good/write-token"), join(linked, "write-token"));
    assert.throws(() => Client.fromHome(linked, "app"), /ELOOP|symbolic/i);
    assert.throws(() => Client.fromHome("relative/home", "app"), /absolute managed home required/);
    assert.throws(() => Client.fromHome(home("codex-only", { version: 2, mode: "codex", sdk: { source: "s", listen: "127.0.0.1:4320" } }), "app"), /enabled version-2 SDK configuration required/);
    assert.throws(() => Client.fromHome(home("not-loopback", { version: 2, mode: "sdk", sdk: { source: "s", listen: "0.0.0.0:4320" } }), "app"), /enabled version-2 SDK configuration required/);
    assert.throws(() => Client.fromHome(join(tmp.folder, "absent"), "app"), /ENOENT/);
  });

  // The receiver's opt-in listen settings, as nomi configure writes them.
  const listenCases = {
    "loopback": { listen: "127.0.0.1:5201" },
    "loopback-accept-host": { listen: "127.0.0.1:5201", accept_hosts: ["host.docker.internal:5201"] },
    "wildcard": { listen: "0.0.0.0:5201", listen_beyond_loopback: true },
    "wildcard-without-flag": { listen: "0.0.0.0:5201" },
    "wildcard-flag-not-true": { listen: "0.0.0.0:5201", listen_beyond_loopback: "yes" },
    "specific": { listen: "192.0.2.10:5201", listen_beyond_loopback: true },
    "specific-without-flag": { listen: "192.0.2.10:5201" },
    "ipv6-wildcard": { listen: "[::]:5201", listen_beyond_loopback: true },
    "name": { listen: "localhost:5201", listen_beyond_loopback: true },
    "port-zero": { listen: "0.0.0.0:0", listen_beyond_loopback: true },
    "not-a-string": { listen: 5201 },
  };
  const listenHomes = {};
  const listenHome = (name) => (listenHomes[name] ??= home("listen-" + name, { version: 2, mode: "sdk", sdk: { source: "s", ...listenCases[name] } }));
  const tsListen = (name) => {
    try {
      const client = Client.fromHome(listenHome(name), "app");
      client.close(0);
      return { endpoint: `http://${client.host}:${client.port}` };
    } catch (e) {
      return { error: e.message };
    }
  };

  test("a wildcard listen is read as 127.0.0.1; a specific address asks for an explicit endpoint", () => {
    assert.deepEqual(tsListen("loopback"), { endpoint: "http://127.0.0.1:5201" });
    assert.deepEqual(tsListen("loopback-accept-host"), { endpoint: "http://127.0.0.1:5201" });
    assert.deepEqual(tsListen("wildcard"), { endpoint: "http://127.0.0.1:5201" });
    assert.match(tsListen("specific").error, /listens on 192\.0\.2\.10:5201, not on 127\.0\.0\.1.*pass the endpoint explicitly/);
    for (const name of ["wildcard-without-flag", "wildcard-flag-not-true", "specific-without-flag", "ipv6-wildcard", "name", "port-zero", "not-a-string"]) {
      assert.deepEqual(tsListen(name), { error: "enabled version-2 SDK configuration required" }, name);
    }
  });

  test("the Python SDK reads the same listen settings the same way", { skip: pythonProgram() ? false : "no Python with the SDK's dependencies" }, () => {
    const names = Object.keys(listenCases);
    const py = pythonJson(
      `import json, sys
from nomi.config import managed_configuration
out = []
for home in json.load(sys.stdin):
    try:
        out.append({"endpoint": managed_configuration(home)["endpoint"]})
    except ValueError as e:
        out.append({"error": str(e)})
print(json.dumps(out))`,
      names.map(listenHome),
    );
    assert.deepEqual(py, names.map(tsListen));
  });
});

describe("the declared_* helpers", () => {
  test("each returns the wire object", () => {
    assert.deepEqual(declaredSession("support-app", "ticket-42", { turnId: "turn-a", turnOrder: 3 }), { namespace: "support-app", session_id: "ticket-42", turn_id: "turn-a", turn_order: 3 });
    assert.deepEqual(declaredSession("n", "s"), { namespace: "n", session_id: "s", turn_id: "", turn_order: null });
    assert.deepEqual(declaredTrigger("webhook", "ticket.created", { excerpt: "Synthetic ticket" }), { kind: "webhook", label: "ticket.created", excerpt: "Synthetic ticket" });
    assert.deepEqual(declaredLink("0123456789abcdef", { type: "retry_of", label: "application retry" }), { kind: "application_declared", action_id: "0123456789abcdef", label: "application retry", type: "retry_of" });
    assert.deepEqual(declaredLink("a"), { kind: "application_declared", action_id: "a", label: "" });
    assert.deepEqual(declaredContext({ taskTitle: "Refund", taskSummary: "private", outcome: "done", reason: "why", evidenceRefs: "doc-1" }), { task_title: "Refund", task_summary_state: "omitted", outcome: "done", reason_state: "omitted", evidence_refs_state: "omitted" });
    assert.deepEqual(declaredContext({ taskSummary: "shown", captureSensitive: true }), { task_summary: "shown" });
    const identity = declaredExternalId("my-service", "assignment", "task-42");
    assert.deepEqual(identity, { namespace: "my-service", kind: "assignment", value: "task-42" });
    assert.deepEqual(declaredRunLink("recovery_of", identity, { sourceId: "other" }), { type: "recovery_of", target: { ...identity, source_id: "other" } });
    assert.deepEqual(declaredAction("refund:1", "try-1", "execution", { result: "completed", effect: { state: "committed", authority: "payments", reference: "r1", extra: "dropped" } }), { effect: { state: "committed", authority: "payments", reference: "r1" }, action_id: "refund:1", attempt_id: "try-1", role: "execution", result: "completed" });
    assert.deepEqual(declaredAction("refund:1", "try-2", "request", { result: "reused", reuseOf: identity }), { reuse_of: identity, action_id: "refund:1", attempt_id: "try-2", role: "request", result: "reused" });
    assert.equal(declaredSession("n", "s", { turnOrder: 18446744073709551615n }).turn_order, 18446744073709551615n);
  });

  test("each refuses what the Python helpers refuse", () => {
    for (const bad of [
      () => declaredSession("", "s"),
      () => declaredSession("n".repeat(129), "s"),
      () => declaredSession("n", "é".repeat(100)),
      () => declaredSession("n", "s", { turnOrder: -1 }),
      () => declaredSession("n", "s", { turnOrder: 1.5 }),
      () => declaredTrigger("k".repeat(65), "l"),
      () => declaredLink("a", { type: "caused" }),
      () => declaredContext({ taskTitle: "t".repeat(129) }),
      () => declaredExternalId("n", "k", ""),
      () => declaredRunLink("child_of", { namespace: "n", kind: "k", value: "v" }),
      () => declaredAction("a", "b", "observer"),
      () => declaredAction("a", "b", "execution", { result: "exploded" }),
      () => declaredAction("a", "b", "execution", { result: "reused" }),
      () => declaredAction("a", "b", "request", { result: "reused", reuseOf: { namespace: "n", kind: "k", value: "v" }, effect: { state: "committed", authority: "a", reference: "r" } }),
      () => declaredAction("a", "b", "execution", { effect: { state: "maybe", authority: "a", reference: "r" } }),
    ]) {
      assert.throws(bad, RangeError);
    }
  });
});

describe("Client.operation", () => {
  test("declarations go on the start event and the span; a trigger's excerpt only with content capture", async () => {
    for (const captureContent of [false, true]) {
      const c = capture({ captureContent });
      const value = await c.client.operation(
        "process ticket",
        {
          workflowName: "triage",
          session: declaredSession("support-app", "ticket-42", { turnId: "turn-a", turnOrder: 3 }),
          trigger: declaredTrigger("webhook", "ticket.created", { excerpt: "Synthetic ticket" }),
          runContext: declaredContext({ taskTitle: "Refund order 81", outcome: "refunded" }),
          externalIds: [declaredExternalId("my-service", "assignment", "task-42")],
          runRelationships: [declaredRunLink("retry_of", declaredExternalId("my-service", "assignment", "task-41"))],
          agentName: "triage",
        },
        async (span) => {
          assert.match(span, /^[0-9a-f]{16}$/);
          return c.client.operation("retry lookup", { actionRelationships: [declaredLink(span, { type: "retry_of", label: "application retry" })], logicalAction: declaredAction("lookup:1", "2", "execution", { result: "completed" }) }, () => "ok");
        },
      );
      assert.equal(value, "ok");
      const [outer, inner] = c.events().filter((e) => e.kind === "start");
      assert.equal(inner.parent_span_id, outer.span_id);
      const meta = outer.metadata;
      assert.equal(meta.framework, "manual/1");
      assert.equal(meta.workflow_name, "triage");
      assert.deepEqual(meta.session, { namespace: "support-app", session_id: "ticket-42", turn_id: "turn-a", turn_order: 3 });
      assert.deepEqual(meta.trigger, captureContent ? { kind: "webhook", label: "ticket.created", excerpt: "Synthetic ticket" } : { kind: "webhook", label: "ticket.created" });
      assert.deepEqual(meta.run_context, { task_title: "Refund order 81", outcome: "refunded" });
      assert.deepEqual(meta.external_ids, [{ namespace: "my-service", kind: "assignment", value: "task-42" }]);
      assert.equal(meta.run_relationships[0].type, "retry_of");
      assert.equal(meta.content_policy, captureContent ? "opt_in" : "metadata_only");
      assert.equal(inner.metadata.action_relationships[0].action_id, outer.span_id);
      assert.equal(inner.metadata.logical_action.attempt_id, "2");
      assert.equal(c.spans().length, 2);
      assert.ok(c.spans().every((s) => s.status === 1));
    }
  });

  test("an error and a cancellation pass through and are recorded", async () => {
    const c = capture();
    const error = new Error("failed");
    assert.throws(() => c.client.operation("fails", {}, () => { throw error; }), (e) => e === error);
    const abort = new DOMException("stopped", "AbortError");
    await assert.rejects(c.client.operation("cancelled", {}, async () => { throw abort; }), (e) => e === abort);
    assert.deepEqual(c.spans().map((s) => s.status), [2, 2]);
    assert.deepEqual(c.events().filter((e) => e.kind === "cancelled").map((e) => e.metadata.name), ["cancelled"]);
  });
});

describe("the public surface", () => {
  test("exactly these names", () => {
    assert.deepEqual(Object.keys(nomi).filter((k) => k !== "__esModule" && k !== "default").sort(), [
      "CLOSE_ANSWER_PER_MB", "CLOSE_ANSWER_WAIT", "Client", "DECISION_KINDS", "ModelCall", "Observer", "PROFILES", "RAW_RESPONSE_NOT_OBSERVED",
      "STREAM_NOT_OBSERVED", "ToolCall", "VERSION", "allowlistedMetadata", "declaredAction", "declaredContext", "declaredExternalId", "declaredLink",
      "declaredRunLink", "declaredSession", "declaredTrigger", "deliveryKind", "isCancellation", "setNoticeSink", "wireId",
    ]);
    assert.equal(nomi.VERSION, "1.0.0");
    assert.equal(nomi.wireId("abc", 8), "ba7816bf8f01cfea");
    assert.deepEqual(nomi.allowlistedMetadata({ a: "ok", b: "not ok!", n: 3, t: true, usage: { input_tokens: 4, other: 9, output_tokens_details: { reasoning_tokens: 1 } }, x: 1 }, { keys: ["a", "b", "n", "t", "usage"] }), { a: "ok", n: 3, t: true, usage: { input_tokens: 4, output_tokens_details: { reasoning_tokens: 1 } } });
  });
});
