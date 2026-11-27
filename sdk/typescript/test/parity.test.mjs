// Wire parity: equivalent scripts through the Python SDK and the TypeScript SDK,
// each against a real nomi home built from this checkout, and a comparison of what
// the home stored for each: every accepted request decoded (lifecycle events and
// spans), the receiver's own reading of each operation, and each run as the CLI
// reads it back (run summaries, `nomi explain`, `nomi producers`).
//
// The scripts are test/parity/scenario.py and scenario.mjs: nested scopes, model
// and tool calls, errors, decisions and issues, effects with attempts, expected
// exceptions, cancellation, idle, declarations, masking, truncation, a framework
// model call whose input list is over a bound, the commit and a dirty tree,
// identity; under both profiles.
//
// Only what must differ is normalised (NORMALISED below, each with its reason), and
// every remaining difference must be one this file lists (DIFFERENCES below, each
// with its reason): a new difference, or a listed one that no longer occurs, fails.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { FixtureServer } from "../test-support/fixture-server.mjs";
import { pythonEnv, pythonProgram } from "../test-support/python.mjs";
import { Home, nomiProgram, receiverProgram, SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";
import { storedByReceiver } from "../test-support/wire.mjs";
import { STEPS } from "./parity/steps.mjs";

const skip = !(nomiProgram() && receiverProgram())
  ? "needs the nomi and nomi-receiver programs: set NOMI_BIN and NOMI_RECEIVER"
  : !pythonProgram()
    ? "needs the Python SDK's environment (.venv-sdk): set NOMI_PYTHON to its python"
    : spawnSync("git", ["--version"]).status !== 0
      ? "git is not installed"
      : false;

// What is normalised before comparing, and why. Nothing else is touched.
export const NORMALISED = [
  ["IDs", "trace, span, parent, boot, explanation, operation, observation and receipt IDs are random or derived from random IDs; each is replaced by a placeholder numbered by first appearance, so equal structure (which scope is whose parent, which event belongs to which run) is still compared"],
  ["times", "event times, span start and end times, receipt times and every duration are clock readings"],
  ["SDK version", "sdk_version, inspector.sdk_version and the OTLP scope version are each SDK's own: 1.0.1 (Python) and 1.0.1 (TypeScript)"],
  ["code location file extension, line and function", "the two scripts are different files (scenario.py, scenario.mjs) with their calls on different lines; the function is the enclosing Python function, and in JavaScript the callback the call was made from"],
  ["provider_endpoint port", "each run has its own fixture model server on its own port"],
  ["where long text is cut", "a captured text's budget is what the event has left after its other metadata, whose size differs by a few bytes between the two (file name, function name, the digits of a duration), so retained_characters, start_characters, end_characters and the text at the cut can differ by a few characters; the first and last 300 characters and every other field are compared, the counts are checked to be within 16 of each other, and the cutting rule itself is compared exactly in content.test.mjs"],
  ["freshness and inventory revisions", "the home's own bookkeeping of when it built each run's summary"],
  ["home", "each read names the home it read, and each language has its own home"],
  ["float formatting inside captured JSON text", "none occurs in the scenario; integers and strings are written identically"],
];

// Every difference that remains after normalising, and why. Each entry is a pattern
// over the path of the differing value.
export const DIFFERENCES = [
  [/(^|\.)error\.type$/, "error class names are each language's own: Python names the class with its module (anthropic.InternalServerError, asyncio.exceptions.CancelledError), JavaScript has only the class name (InternalServerError) or a DOMException's name (AbortError)"],
  [/(^|\.)error\.status_code$/, "TypeScript records the HTTP status an error carries (error.status) on the manual route; the Python manual route records only the type"],
  [/provider_attempts(_basis|_unavailable|_unknown)?$|explain\.unknowns\[\d+\]$/, "the Python client keeps its last request on an API error, so a failed call's attempts are read from its x-stainless-retry-count header; the JavaScript clients keep no request, so the attempts are recorded as not reported"],
  [/(^|\.)error\.message(\.text)?$/, "the provider clients word their own error messages differently (Python: \"Error code: 500 - {...}\", JavaScript: \"500 {...}\")"],
  [/outcome_excerpt\.text$/, "the run's outcome excerpt is put together by the home from the failing step's error type, status and message, which differ as listed above"],
  [/reply_not_observed$|^spans\.model_call#7\.status$|^states\.model_call#7\.state$|^runs\.models\.(explain\.steps|steps)\.model_call#4\.(full\.)?observed\.status$/, "a streamed Anthropic call: Python's helper ends the step as succeeded with no reply facts; TypeScript says the reply was not observed (reply_not_observed) and gives the step no status, as both SDKs do for a streamed Chat Completions call"],
];

function sh(cwd, command, ...args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}

/** The application both scripts live in: one git repository, one commit. */
function application(folder) {
  const repo = join(folder, "app");
  mkdirSync(join(repo, "node_modules/@anthropic-ai"), { recursive: true });
  copyFileSync(join(SDK_ROOT, "test/parity/scenario.py"), join(repo, "scenario.py"));
  copyFileSync(join(SDK_ROOT, "test/parity/scenario.mjs"), join(repo, "scenario.mjs"));
  writeFileSync(join(repo, "notes.txt"), "a tracked file\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  symlinkSync(SDK_ROOT, join(repo, "node_modules/runnomi-sdk"));
  symlinkSync(join(SDK_ROOT, "node_modules/@anthropic-ai/sdk"), join(repo, "node_modules/@anthropic-ai/sdk"));
  symlinkSync(join(SDK_ROOT, "node_modules/openai"), join(repo, "node_modules/openai"));
  const git = (...args) => sh(repo, "git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "the application");
  return { repo, commit: git("rev-parse", "HEAD"), root: git("rev-list", "--max-parents=0", "HEAD") };
}

/** Run one language's scenario against a fresh home; everything the home stored. */
async function record(language, profile, app, folder) {
  const home = await Home.start(join(folder, `${language}-${profile}`));
  const server = await FixtureServer.start(STEPS);
  try {
    const env = { APP_MODEL_URL: server.base, APP_NOMI_ENABLED: "1", APP_NOMI_ENDPOINT: home.endpoint, APP_NOMI_TOKEN_FILE: home.tokenFile, APP_NOMI_PROFILE: profile };
    const child =
      language === "python"
        ? spawn(pythonProgram(), ["scenario.py"], { env: pythonEnv(env), cwd: app.repo, stdio: ["ignore", "pipe", "pipe"] })
        : spawn(process.execPath, ["scenario.mjs"], { env: { ...process.env, ...env }, cwd: app.repo, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (err += c));
    const code = await new Promise((done) => child.on("close", done));
    assert.equal(code, 0, `${language}: ${err}`);
    const process_ = JSON.parse(out.trim().split("\n").pop());
    const summaries = await home.runs(11);
    const explained = {};
    for (const run of summaries) explained[run.freshness.trace_id] = await home.read("explain", "-trace", run.freshness.trace_id);
    // Each step in full (prompt, reply, error), as `nomi step` reads it.
    const steps = {};
    for (const [trace, explain] of Object.entries(explained)) {
      for (const step of explain.steps) steps[step.span_id] = await home.read("step", "-trace", trace, "-step", step.id);
    }
    const producers = await home.read("producers");
    await home.stop();
    const inspect = spawnSync(receiverProgram(), ["-output", join(home.home, "receipts"), "-inspect"], { encoding: "utf8", maxBuffer: 1 << 28 });
    assert.equal(inspect.status, 0, inspect.stderr);
    const raw = storedByReceiver(JSON.parse(inspect.stdout));
    // Runs in the order their root scopes started; steps keyed by scope name.
    const rootOrder = (trace) => Math.min(...raw.events.filter((e) => e.trace_id === trace && e.kind === "start").map((e) => Number(e.sequence)));
    const runs = summaries
      .map((run) => ({ trace: run.freshness.trace_id, summary: run.summary, estimated_cost: run.estimated_cost, explain: explained[run.freshness.trace_id] }))
      .sort((a, b) => rootOrder(a.trace) - rootOrder(b.trace));
    for (const run of runs) {
      run.explain.steps.sort((a, b) => raw.startOrder.get(a.span_id) - raw.startOrder.get(b.span_id));
      run.steps = run.explain.steps.map((step) => ({ name: step.name, full: steps[step.span_id] }));
    }
    return { process: process_, stderr: err.split("\n").filter(Boolean), requests: server.requests.map((r) => [r.path, Boolean(r.body.stream)]), events: raw.events, spans: raw.spans.map(({ start, end, ...span }) => span), states: raw.states, runs, producers };
  } finally {
    await home.stop();
    await server.stop();
  }
}

const HEX = /^(?:[0-9a-f]{16}|[0-9a-f]{32}|[0-9a-f]{64})$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const VOLATILE_KEYS = new Set(["freshness", "inventory_revision", "home"]);

/** Apply NORMALISED to one side. */
function normalise(original) {
  const stored = structuredClone(original);
  const ids = new Map();
  const id = (value) => {
    if (!ids.has(value)) ids.set(value, `<id-${ids.size + 1}>`);
    return ids.get(value);
  };
  const text = (value, key) => {
    if (key === "sdk_version" || key === "inspector.sdk_version") return "<sdk-version>";
    if (HEX.test(value) && key !== "commit" && key !== "action_id") return id(value);
    if (TIME.test(value) && key !== "until" && key !== "value") return "<time>";
    if (/^\d{16,19}$/.test(value)) return "<time>";
    if (key === "provider_endpoint" || key === "endpoint") return value.replace(/:\d+$/, ":<port>");
    if (value.includes(" characters not captured ...]")) return { start: value.slice(0, 300), end: value.slice(-300) };
    // IDs and endpoints inside larger strings (the identity key, attribute JSON).
    return value.replace(/\b[0-9a-f]{64}\b|\b[0-9a-f]{32}\b/g, (found) => id(found));
  };
  const walk = (value, key, path) => {
    if (typeof value === "string") return text(value, key);
    if (typeof value === "number") return /duration|_ms$|elapsed/.test(key ?? "") ? "<duration>" : value;
    if (Array.isArray(value)) return value.map((item, index) => walk(item, key, `${path}[${index}]`));
    if (value !== null && typeof value === "object") {
      const out = {};
      for (const name of Object.keys(value).sort()) {
        if (VOLATILE_KEYS.has(name)) continue;
        let item = value[name];
        if (name === "inspector.source_json" || name === "inspector.repository_json") item = JSON.parse(item);
        if (name === "code_location" && item && typeof item === "object") {
          item = { ...item, ...("file" in item ? { file: String(item.file).replace(/\.(py|mjs)$/, "") } : {}), ...("line" in item ? { line: "<line>" } : {}), ...("function" in item ? { function: "<function>" } : {}) };
        }
        if (value.state === "truncated" && ["retained_characters", "start_characters", "end_characters"].includes(name)) item = "<cut>";
        if (name === "scope" && item && typeof item === "object" && "version" in item && "name" in item) item = { ...item, version: "<sdk-version>" };
        out[name] = walk(item, name, `${path}.${name}`);
      }
      return out;
    }
    return value;
  };
  // Name the array elements, so a difference says which scope it is in.
  const named = (list, nameOf) => {
    const seen = {};
    return Object.fromEntries(
      list.map((item) => {
        const base = nameOf(item);
        seen[base] = (seen[base] ?? 0) + 1;
        return [seen[base] > 1 ? `${base}#${seen[base]}` : base, item];
      }),
    );
  };
  const shaped = {
    process: stored.process,
    stderr: stored.stderr,
    requests: stored.requests,
    events: named(stored.events, (e) => `${e.kind}:${e.metadata?.name ?? e.metadata?.category ?? Object.keys(e.metadata ?? {}).sort()[0]}`),
    spans: named(stored.spans, (s) => s.meta.name),
    states: named(stored.states, (s) => String(s.name)),
    runs: named(stored.runs, (r) => r.explain.steps[0].name),
    producers: stored.producers,
  };
  for (const span of Object.values(shaped.spans)) delete span.meta; // the same JSON as attributes["inspector.source_json"]
  for (const run of Object.values(shaped.runs)) {
    run.explain = { ...run.explain, steps: named(run.explain.steps, (s) => s.name) };
    run.steps = named(run.steps, (s) => s.name);
  }
  return walk(shaped, null, "");
}

/** Every path at which two normalised sides differ. */
function differences(python, typescript, path = "") {
  if (python === typescript) return [];
  const plain = (v) => v !== null && typeof v === "object";
  if (plain(python) && plain(typescript) && Array.isArray(python) === Array.isArray(typescript)) {
    const keys = [...new Set([...Object.keys(python), ...Object.keys(typescript)])];
    return keys.flatMap((key) => differences(python[key], typescript[key], Array.isArray(python) ? `${path}[${key}]` : path ? `${path}.${key}` : key));
  }
  return [{ path, python, typescript }];
}

describe("wire parity with the Python SDK", { skip }, () => {
  const tmp = temporaryFolder("nomi-ts-parity-");
  const stored = {};
  let app;

  before(async () => {
    app = application(tmp.folder);
    // The dev profile on the clean commit; the metadata profile on a dirty tree.
    stored.dev = { python: await record("python", "dev", app, tmp.folder), typescript: await record("typescript", "dev", app, tmp.folder) };
    appendFileSync(join(app.repo, "notes.txt"), "an uncommitted change\n");
    stored.metadata = { python: await record("python", "metadata", app, tmp.folder), typescript: await record("typescript", "metadata", app, tmp.folder) };
  });
  after(() => tmp.cleanup());

  for (const profile of ["dev", "metadata"]) {
    test(`${profile} profile: both scripts ran whole and delivered everything`, () => {
      for (const language of ["python", "typescript"]) {
        const side = stored[profile][language];
        assert.equal(side.process.flushed, true, language);
        assert.equal(side.process.lost, 0, language);
        assert.equal(side.process.callback_errors, 0, language);
        assert.equal(side.requests.length, STEPS.length, language);
        assert.equal(side.events.length + side.spans.length, side.process.delivered, language);
      }
      assert.deepEqual(stored[profile].typescript.requests, stored[profile].python.requests);
      assert.equal(stored[profile].typescript.process.delivered, stored[profile].python.process.delivered);
    });

    test(`${profile} profile: what the home stored is the same, but for the listed differences`, () => {
      const python = normalise(stored[profile].python);
      const typescript = normalise(stored[profile].typescript);
      const found = differences(python, typescript);
      if (process.env.NOMI_PARITY_DUMP) {
        writeFileSync(join(process.env.NOMI_PARITY_DUMP, `parity-${profile}-python.json`), JSON.stringify(python, null, 1));
        writeFileSync(join(process.env.NOMI_PARITY_DUMP, `parity-${profile}-typescript.json`), JSON.stringify(typescript, null, 1));
      }
      const unexplained = found.filter((d) => !DIFFERENCES.some(([pattern]) => pattern.test(d.path)));
      const show = (d) => `${d.path}\n      python:     ${JSON.stringify(d.python)}\n      typescript: ${JSON.stringify(d.typescript)}`;
      console.log(`${profile} profile: compared ${JSON.stringify(python).length} bytes of normalised stored data; ${found.length} differing values, all listed:`);
      for (const [pattern, reason] of DIFFERENCES) {
        const hits = found.filter((d) => pattern.test(d.path));
        console.log(`  ${hits.length} x ${reason}`);
        for (const hit of hits.slice(0, process.env.NOMI_PARITY_VERBOSE ? 1000 : 3)) console.log("    " + show(hit));
      }
      assert.deepEqual(unexplained.map(show), [], "differences that are not in the DIFFERENCES list");
    });
  }

  test("every listed difference occurs (the list is exact), and the scenario covered what it claims", () => {
    const all = ["dev", "metadata"].flatMap((profile) => differences(normalise(stored[profile].python), normalise(stored[profile].typescript)));
    for (const [pattern, reason] of DIFFERENCES) assert.ok(all.some((d) => pattern.test(d.path)), `no longer differs: ${reason}`);
    for (const language of ["python", "typescript"]) {
      const dev = stored.dev[language];
      const meta = stored.metadata[language];
      const span = (side, name, nth = 0) => side.spans.filter((s) => s.meta.name === name)[nth].meta;
      // The commit and a dirty tree, identity on every event.
      assert.deepEqual(span(dev, "handle_ticket").code_version, { commit: app.commit, dirty: false, source: "git" });
      assert.deepEqual(span(meta, "handle_ticket").code_version, { commit: app.commit, dirty: true, source: "git" });
      for (const event of dev.events) {
        assert.deepEqual([event.project, event.agent, event.agent_basis, event.repository], ["parity", "scenario", "declared", { root_commits: [app.root], source: "git" }]);
      }
      // Nested scopes, decisions and issues, the metadata filter.
      const byName = Object.fromEntries(dev.events.filter((e) => e.kind === "start").map((e) => [e.metadata.name, e]));
      assert.equal(byName.inner.parent_span_id, byName.lookup.span_id);
      assert.equal(byName.lookup.parent_span_id, byName.handle_ticket.span_id);
      assert.deepEqual(span(dev, "handle_ticket").decisions, ["refund_issued", "validator_rejected_draft"]);
      assert.deepEqual(span(dev, "handle_ticket").issues, ["validator_rejected_draft"]);
      assert.deepEqual(span(dev, "handle_ticket").filtered_metadata_keys, ["customer_email"]);
      // Masking and truncation, under dev; no content at all under metadata.
      const long = span(dev, "model_call", 3);
      assert.equal(long.source_data.input.state, "truncated");
      assert.equal(long.source_data.input.retained, "start_and_end");
      assert.match(long.source_data.input.text, /^START \[redacted\] lorem ipsum[\s\S]*\[\.\.\. \d+ characters not captured \.\.\.\][\s\S]*password=\[redacted\] END$/);
      assert.ok(long.source_data.input.redactions >= 2);
      const everything = JSON.stringify([meta.events, meta.spans]);
      for (const secret of ["hunter2", "sk-abcdefghijklmnop1234", "lorem ipsum", "order A-404 not found", "where is A-1", "Synthetic ticket"]) {
        assert.ok(!everything.includes(secret), `the metadata profile stored ${secret}`);
        if (secret === "hunter2" || secret.startsWith("sk-")) assert.ok(!JSON.stringify([dev.events, dev.spans]).includes(secret), `the dev profile stored ${secret} unmasked`);
      }
      // Where the long text is cut: within a few characters of the other SDK's cut.
      const cuts = (side) => side.spans.flatMap((s) => Object.values(s.meta.source_data ?? {}).filter((f) => f?.state === "truncated").map((f) => [f.original_characters, f.retained_characters, f.start_characters, f.end_characters]));
      const mine = cuts(dev);
      const theirs = cuts(stored.dev.python);
      assert.equal(mine.length, 4);
      mine.forEach((cut, i) => cut.forEach((n, j) => assert.ok(n === theirs[i][j] || Math.abs(n - theirs[i][j]) <= (j === 0 ? 0 : 16), `cut ${i}: ${cut} against ${theirs[i]}`)));
      // A framework model call's input list over a bound is kept as its JSON text:
      // over one field's size bound start and end, named truncated; over the
      // structure bound only, whole if its text fits, else cut and named. Nothing of
      // it under metadata.
      const framework = (side) => side.spans.filter((s) => s.meta.framework === "openai-agents/2").map((s) => s.meta);
      const calls = framework(dev);
      assert.equal(calls.length, 3);
      const cut = calls.find((m) => m.source_data.input.text.startsWith('[{"role":"user","content":"question 0 '));
      const whole = calls.find((m) => m.source_data.output[0].content.length === 20);
      const cutWhole = calls.find((m) => m !== cut && m !== whole);
      assert.equal(cut.source_data.input.state, "truncated");
      assert.equal(cut.source_data.input.retained, "start_and_end");
      assert.ok(cut.source_data.input.text.endsWith('{"role":"user","content":"the latest question"}]'));
      assert.deepEqual(cut.field_limits["source_data.input"], { state: "truncated", reason: "field_budget", original_json_bytes: cut.source_data.input.original_characters });
      assert.equal(cut.truncated, true);
      assert.equal(whole.source_data.output[0].content.length, 20);
      assert.equal(whole.source_data.input.state, "captured");
      assert.equal(JSON.parse(whole.source_data.input.text).length, 30);
      assert.equal(whole.field_limits?.["source_data.input"], undefined);
      assert.equal(cutWhole.source_data.input.state, "truncated");
      assert.deepEqual(cutWhole.field_limits["source_data.input"], { state: "truncated", reason: "structure_budget", original_json_bytes: cutWhole.source_data.input.original_characters });
      assert.equal(cutWhole.truncated, true);
      assert.equal(framework(meta).length, 3);
      assert.ok(framework(meta).every((m) => m.source_data === undefined));
      // Effects with attempts, expected exceptions, cancellation, idle.
      assert.deepEqual(dev.spans.filter((s) => s.meta.name === "issue_refund").map((s) => [s.meta.logical_action.attempt_id, s.meta.logical_action.result, s.meta.logical_action.effect?.state ?? null]), [["1", "execution_failed", null], ["2", "effect_unknown", "unknown"], ["3", "completed", "committed"], ["4", "reused", null]]);
      assert.equal(span(dev, "paused").deferred.type, "RateLimitWait");
      assert.deepEqual(dev.events.filter((e) => e.kind === "cancelled").map((e) => e.metadata.name), ["stopped_step", "cancelled_run"]);
      assert.deepEqual(dev.events.filter((e) => e.kind === "producer").map((e) => e.metadata.idle), [{ reason: "rate_limited", until: "2026-12-01T10:00:00+00:00" }, { reason: "no_work" }]);
      assert.deepEqual(dev.states.filter((s) => s.state !== "reported success").map((s) => [s.name, s.state]).slice(0, 3), [["failing_turn", "reported error"], ["lookup_order", "reported error"], ["model_call", "reported error"]]);
    }
  });
});

// --- The endpoint rule --------------------------------------------------------------
//
// Each case in test/parity/endpoints.json goes through both SDKs' Client (and the
// from_env cases through Observer.from_env / fromEnv), each in its own process so
// its real stderr is read: both must accept the same endpoints read the same way,
// refuse the same ones with a message naming their own setting, and write the same
// stderr line (only for plain http off this machine, with the setting on).

const ENDPOINTS = JSON.parse(readFileSync(join(SDK_ROOT, "test/parity/endpoints.json"), "utf8"));
const TS_INDEX = join(SDK_ROOT, "dist/cjs/index.js");
const nodeEnv = (extra = {}) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(APPX_|OTEL_|NOMI_)/.test(k))), ...extra });

const PY_CLIENT = `
import json, sys
from nomi.client import Client
try:
    c = Client(sys.argv[1], "t" * 40, "app", allow_insecure_http=sys.argv[2] == "1")
except ValueError as e:
    print(json.dumps({"accept": None, "error": str(e)}))
else:
    print(json.dumps({"accept": [c.scheme, c.host, c.port]}))
    c.close(0.1)
`;
const TS_CLIENT = `
const { Client } = require(${JSON.stringify(TS_INDEX)});
try {
  const c = new Client(process.argv[1], "t".repeat(40), "app", { allowInsecureHttp: process.argv[2] === "1" });
  console.log(JSON.stringify({ accept: [c.scheme, c.host, c.port] }));
} catch (e) {
  console.log(JSON.stringify({ accept: null, error: e.message }));
}
`;
const PY_FROM_ENV = `
import json, sys
from nomi import Observer
o = Observer.from_env("app", prefix=sys.argv[1])
print(json.dumps({"recording": o.client is not None}))
`;
const TS_FROM_ENV = `
const { Observer } = require(${JSON.stringify(TS_INDEX)});
const o = Observer.fromEnv("app", { prefix: process.argv[1] });
console.log(JSON.stringify({ recording: o.client !== null }));
`;
// The delivery timing each SDK derives from the endpoint kind.
const PY_TIMING = `
import json, sys
from nomi.client import Client
from nomi import Observer
if sys.argv[1] == "env":
    o = Observer.from_env("app", prefix="APPX")
    print(json.dumps({"timing": o.client._timing()}))
    o.client.close(0)
else:
    from nomi.endpoint import delivery_kind
    options = {} if sys.argv[3] == "null" else {"request_timeout": float(sys.argv[3])}
    if sys.argv[4] != "null":
        options["remote"] = sys.argv[4] == "1"
    c = Client(sys.argv[1], "t" * 40, "app", allow_insecure_http=sys.argv[2] == "1", **options)
    kind = delivery_kind(sys.argv[1], remote=options.get("remote", False), allow_insecure_http=sys.argv[2] == "1")
    print(json.dumps({"timing": c._timing(), "kind": kind}))
    c.close(0)
`;
const TS_TIMING = `
const { Client, Observer, deliveryKind } = require(${JSON.stringify(TS_INDEX)});
(async () => {
  let c;
  let kind;
  if (process.argv[1] === "env") {
    c = Observer.fromEnv("app", { prefix: "APPX" }).client;
  } else {
    const options = { allowInsecureHttp: process.argv[2] === "1" };
    if (process.argv[3] !== "null") options.requestTimeout = Number(process.argv[3]);
    if (process.argv[4] !== "null") options.remote = process.argv[4] === "1";
    c = new Client(process.argv[1], "t".repeat(40), "app", options);
    kind = deliveryKind(process.argv[1], options);
  }
  console.log(JSON.stringify({ timing: c._timing(), kind }));
  await c.close(0);
})();
`;

// Close against a nomi that answers 500: five one-event batches, then close(5).
const PY_CLOSE_500 = `
import json, sys, time
from nomi.client import Client
c = Client(sys.argv[1], "t" * 40, "app", allow_insecure_http=sys.argv[2] == "1", batch_size=1, retries=0)
for i in range(5):
    c.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
print(json.dumps({"closed": c.close(5), "lost": c.diagnostics()["lost_since_boot"]}))
`;
const TS_CLOSE_500 = `
const { Client } = require(${JSON.stringify(TS_INDEX)});
(async () => {
  const c = new Client(process.argv[1], "t".repeat(40), "app", { allowInsecureHttp: process.argv[2] === "1", batchSize: 1, retries: 0 });
  for (let i = 0; i < 5; i++) c.lifecycle("start", (i + 1).toString(16).padStart(32, "0"), (i + 1).toString(16).padStart(16, "0"));
  const closed = await c.close(5);
  console.log(JSON.stringify({ closed, lost: c.diagnostics().lost_since_boot }));
})();
`;

// Close against a nomi whose request slots are busy: five events in one batch, then
// close(5). argv: endpoint, remote ("1"/"0").
const PY_CLOSE_429 = `
import json, sys
from nomi.client import Client
c = Client(sys.argv[1], "t" * 40, "app", remote=sys.argv[2] == "1")
for i in range(5):
    c.lifecycle("start", f"{i + 1:032x}", f"{i + 1:016x}")
print(json.dumps({"closed": c.close(5), "lost": c.diagnostics()["lost_since_boot"], "resent": c._close_busy["resent"] > 0}))
`;
const TS_CLOSE_429 = `
const { Client } = require(${JSON.stringify(TS_INDEX)});
(async () => {
  const c = new Client(process.argv[1], "t".repeat(40), "app", { remote: process.argv[2] === "1" });
  for (let i = 0; i < 5; i++) c.lifecycle("start", (i + 1).toString(16).padStart(32, "0"), (i + 1).toString(16).padStart(16, "0"));
  const closed = await c.close(5);
  console.log(JSON.stringify({ closed, lost: c.diagnostics().lost_since_boot, resent: c._closeBusy.resent > 0 }));
})();
`;

/** run(), without blocking this process's event loop (a server here must answer). */
function runAsync(language, source, args) {
  const [program, flag, environment] = language === "python" ? [pythonProgram(), "-c", pythonEnv()] : [process.execPath, "-e", nodeEnv()];
  return new Promise((resolve, reject) => {
    const child = spawn(program, [flag, source, ...args], { env: environment });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (status) => {
      if (status !== 0) reject(new Error(`${language} ${args.join(" ")}: ${stderr}`));
      else resolve({ ...JSON.parse(stdout), stderr });
    });
  });
}

function run(language, source, args, env) {
  const [program, flag, environment] = language === "python" ? [pythonProgram(), "-c", pythonEnv(env)] : [process.execPath, "-e", nodeEnv(env)];
  const result = spawnSync(program, [flag, source, ...args], { encoding: "utf8", env: environment, timeout: 60000 });
  assert.equal(result.status, 0, `${language} ${args.join(" ")}: ${result.stderr}`);
  return { ...JSON.parse(result.stdout), stderr: result.stderr };
}

describe("the endpoint rule, the same in both SDKs", { skip: pythonProgram() ? false : "needs the Python SDK's environment (.venv-sdk): set NOMI_PYTHON to its python" }, () => {
  test("every endpoint case: accepted the same way or refused, with the same stderr", () => {
    const seen = { accepted: 0, refused: 0, lines: 0 };
    for (const c of ENDPOINTS.cases) {
      const label = `${JSON.stringify(c.endpoint)} allow=${c.allow}`;
      const args = [c.endpoint, c.allow ? "1" : "0"];
      const py = run("python", PY_CLIENT, args);
      const ts = run("typescript", TS_CLIENT, args);
      assert.deepEqual(py.accept, c.accept, "Python " + label);
      assert.deepEqual(ts.accept, c.accept, "TypeScript " + label);
      const expected = c.line === null ? "" : c.line + "\n";
      assert.equal(py.stderr, expected, "Python stderr " + label);
      assert.equal(ts.stderr, expected, "TypeScript stderr " + label);
      if (c.accept === null) {
        // The refusal says what is accepted and names the setting, each in its own spelling.
        assert.match(py.error, /must be https:\/\/HOST\[:PORT\], or http:\/\/127\.x\.x\.x:PORT or http:\/\/\[::1\]:PORT.*allow_insecure_http=True.*NOMI_ALLOW_INSECURE_HTTP=1/, "Python " + label);
        assert.match(ts.error, /must be https:\/\/HOST\[:PORT\], or http:\/\/127\.x\.x\.x:PORT or http:\/\/\[::1\]:PORT.*allowInsecureHttp: true.*NOMI_ALLOW_INSECURE_HTTP=1/, "TypeScript " + label);
        assert.equal(py.error.replace("allow_insecure_http=True", "S").replace("Observer.from_env", "F"), ts.error.replace("allowInsecureHttp: true", "S").replace("Observer.fromEnv", "F"), label);
        seen.refused += 1;
      } else {
        seen.accepted += 1;
      }
      if (c.line) seen.lines += 1;
    }
    assert.deepEqual(seen, { accepted: 20, refused: 29, lines: 4 });
  });

  test("the delivery timing per endpoint kind: the same values in both SDKs (loopback: today's; the remote setting)", () => {
    const kinds = new Set();
    const settings = new Set();
    for (const c of ENDPOINTS.timing) {
      const remote = c.remote === undefined ? "null" : c.remote ? "1" : "0";
      const args = [c.endpoint, c.allow ? "1" : "0", String(c.request_timeout), remote];
      const label = JSON.stringify(c);
      const py = run("python", PY_TIMING, args);
      const ts = run("typescript", TS_TIMING, args);
      assert.deepEqual(py.timing, c.expect, "Python " + label);
      assert.deepEqual(ts.timing, c.expect, "TypeScript " + label);
      // The endpoint module's answer (for a connection check) is the client's.
      const kind = c.expect.remote ? "remote" : "loopback";
      assert.equal(py.kind, kind, "Python delivery_kind " + label);
      assert.equal(ts.kind, kind, "TypeScript deliveryKind " + label);
      kinds.add(c.expect.remote);
      settings.add(`${remote} ${c.endpoint.startsWith("https") ? "https" : "http"} ${c.expect.remote}`);
    }
    assert.deepEqual([...kinds].sort(), [false, true]);
    // The setting is covered on loopback (on and off), https and plain http elsewhere.
    for (const seen of ["1 http true", "0 http false", "null http false", "1 https true", "0 https true"]) {
      assert.ok(settings.has(seen), seen);
    }
    const { folder, cleanup } = temporaryFolder("nomi-timing-env-");
    try {
      const tokenFile = join(folder, "token");
      writeFileSync(tokenFile, "t".repeat(40), { mode: 0o600 });
      for (const c of ENDPOINTS.timing_from_env) {
        const env = { APPX_ENABLED: "1", APPX_TOKEN_FILE: tokenFile, APPX_PROFILE: "metadata" };
        for (const [key, value] of Object.entries(c.env)) env["APPX_" + key] = value;
        const label = JSON.stringify(c);
        assert.deepEqual(run("python", PY_TIMING, ["env"], env).timing, c.expect, "Python " + label);
        assert.deepEqual(run("typescript", TS_TIMING, ["env"], env).timing, c.expect, "TypeScript " + label);
      }
    } finally {
      cleanup();
    }
  });

  test("close against a nomi answering 500: remote stops after one answer, loopback sends every batch, in both SDKs", async () => {
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        server.requests += 1;
        setTimeout(() => response.writeHead(500, { "content-length": 0 }).end(), 100);
      });
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const port = server.address().port;
    try {
      const seen = {};
      for (const [kind, endpoint, allow] of [["remote", `http://localhost:${port}`, "1"], ["loopback", `http://127.0.0.1:${port}`, "0"]]) {
        for (const language of ["python", "typescript"]) {
          server.requests = 0;
          const out = await runAsync(language, language === "python" ? PY_CLOSE_500 : TS_CLOSE_500, [endpoint, allow]);
          const lines = out.stderr.split("\n").filter((l) => l.includes("not delivered"));
          seen[`${kind} ${language}`] = { closed: out.closed, lost: out.lost, lines, sent: kind === "remote" ? server.requests <= 2 : server.requests };
        }
      }
      const line = "nomi: 5 events from this process were not delivered (last failure: http_rejection, HTTP 500); they are not in nomi.";
      assert.deepEqual(seen, {
        "remote python": { closed: false, lost: 5, lines: [line], sent: true },
        "remote typescript": { closed: false, lost: 5, lines: [line], sent: true },
        "loopback python": { closed: true, lost: 5, lines: [line], sent: 5 },
        "loopback typescript": { closed: true, lost: 5, lines: [line], sent: 5 },
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("close against a nomi answering 429: the batch is sent again inside close's wait, or lost and said, the same in both SDKs", async () => {
    // refuse: how many requests are answered 429 (Retry-After 1) before the rest are accepted.
    let refuse = 0;
    const server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        server.requests += 1;
        if (server.requests <= refuse) {
          response.writeHead(429, { "retry-after": "1", "content-length": 0 }).end();
        } else {
          const body = '{"version": 1, "receipt_id": "x", "durable": true}';
          response.writeHead(200, { "content-length": body.length }).end(body);
        }
      });
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    const port = server.address().port;
    try {
      const seen = {};
      for (const [label, remote, refused] of [["loopback, refused twice", "0", 2], ["remote, refused twice", "1", 2], ["loopback, always refused", "0", 1e9], ["remote, always refused", "1", 1e9]]) {
        for (const language of ["python", "typescript"]) {
          server.requests = 0;
          refuse = refused;
          const out = await runAsync(language, language === "python" ? PY_CLOSE_429 : TS_CLOSE_429, [`http://127.0.0.1:${port}`, remote]);
          const lines = out.stderr.split("\n").filter((l) => l.includes("not delivered"));
          seen[`${label} ${language}`] = { closed: out.closed, lost: out.lost, resent: out.resent, lines };
        }
      }
      const line = "nomi: 5 events from this process were not delivered (last failure: http_rejection, HTTP 429); they are not in nomi.";
      const stored = { closed: true, lost: 0, resent: true, lines: [] };
      const lost = { closed: false, lost: 5, resent: true, lines: [line] };
      assert.deepEqual(seen, {
        "loopback, refused twice python": stored,
        "loopback, refused twice typescript": stored,
        "remote, refused twice python": stored,
        "remote, refused twice typescript": stored,
        "loopback, always refused python": lost,
        "loopback, always refused typescript": lost,
        "remote, always refused python": lost,
        "remote, always refused typescript": lost,
      });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("from_env and fromEnv read <prefix>_ALLOW_INSECURE_HTTP=1 and <prefix>_REMOTE=1, and only that value", () => {
    const { folder, cleanup } = temporaryFolder("nomi-endpoint-env-");
    try {
      const tokenFile = join(folder, "token");
      writeFileSync(tokenFile, "t".repeat(40), { mode: 0o600 });
      for (const c of ENDPOINTS.from_env) {
        const env = { [c.prefix + "_ENABLED"]: "1", [c.prefix + "_TOKEN_FILE"]: tokenFile, [c.prefix + "_PROFILE"]: "metadata" };
        for (const [key, value] of Object.entries(c.env)) env[c.prefix + "_" + key] = value;
        const label = JSON.stringify(c);
        for (const [language, source] of [["python", PY_FROM_ENV], ["typescript", TS_FROM_ENV]]) {
          const got = run(language, source, [c.prefix], env);
          assert.equal(got.recording, c.recording, `${language} ${label}: ${got.stderr}`);
          const lines = got.stderr.split("\n").filter((l) => l.startsWith("nomi: the write token"));
          assert.deepEqual(lines, c.line === null ? [] : [c.line], `${language} ${label}`);
          if (!c.recording) assert.match(got.stderr, /nomi: not recording/, `${language} ${label}`);
        }
      }
    } finally {
      cleanup();
    }
  });
});
