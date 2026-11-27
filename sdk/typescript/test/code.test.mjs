// Which code ran: the commit, a dirty tree, the repository's root commits and the
// identity on every event; and where each scope was opened, relative to the code
// root, resolved through source maps when the running code is compiled or bundled
// TypeScript, and reported as unavailable (never guessed) when it cannot be.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, describe, test } from "node:test";

import { pythonJson, pythonProgram } from "../test-support/python.mjs";
import { SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";

const require = createRequire(import.meta.url);
const code = require("../dist/cjs/code.js");
const bin = (name) => join(SDK_ROOT, "node_modules/.bin", name);
const hasGit = spawnSync("git", ["--version"]).status === 0;
const skipGit = hasGit ? false : "git is not installed";

function sh(cwd, command, ...args) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")}: ${result.stderr || result.stdout}`);
  return result.stdout.trim();
}
const git = (cwd, ...args) => sh(cwd, "git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args);

// The application: TypeScript whose lines and columns differ from its compiled
// form (an interface and type annotations are removed, the import is rewritten).
const AGENT_TS = `import { Observer } from "runnomi-sdk";

interface Ticket {
  id: string;
  subject?: string;
}

const observer = Observer.fromEnv("app", { prefix: "APP_NOMI" });

export async function handle(ticket: Ticket): Promise<string> {
  return observer.observe("handle_ticket", { step: "resolve" }, async () => {
    await observer.observe("lookup", async () => undefined);
    await observer.modelCall("m", async (call) => {
      call.finish({ output: "x" });
    });
    observer.tool("issue_refund", { arguments: { order: 1 } }, () => undefined);
    return ticket.id;
  });
}

handle({ id: "T-1" }).then(() => observer.close(2));
`;
const EXPECTED = { handle_ticket: 11, lookup: 12, model_call: 13, issue_refund: 16 };

/** A stand-in receiver that keeps the start events it is sent. */
async function collector() {
  const starts = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (c) => chunks.push(c));
    request.on("end", () => {
      if (request.url.startsWith("/inspector/")) {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        for (const event of body.events ?? [body]) if (event.kind === "start") starts.push(event);
        response.end('{"version":1,"durable":true}');
      } else {
        response.end("");
      }
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { starts, endpoint: `http://127.0.0.1:${server.address().port}`, stop: () => new Promise((done) => { server.closeAllConnections?.(); server.close(done); }) };
}

describe("code locations", { skip: skipGit }, () => {
  const tmp = temporaryFolder("nomi-ts-code-");
  const repo = join(tmp.folder, "app");
  let nomi;
  let head;

  before(async () => {
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "node_modules"), { recursive: true });
    symlinkSync(SDK_ROOT, join(repo, "node_modules/runnomi-sdk"));
    writeFileSync(join(repo, "src/agent.ts"), AGENT_TS);
    writeFileSync(join(repo, "plain.cjs"), AGENT_TS.replace(/^import .*$/m, 'const { Observer } = require("runnomi-sdk");').replace(/interface Ticket \{[^}]*\}/, "//\n//\n//\n//").replace("export async function handle(ticket: Ticket): Promise<string>", "async function handle(ticket)"));
    writeFileSync(join(repo, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "ES2022", module: "CommonJS", moduleResolution: "Node10", strict: true, skipLibCheck: true, rootDir: "src", types: [] }, include: ["src"] }));
    writeFileSync(join(repo, ".gitignore"), "node_modules\nout\n");
    writeFileSync(join(tmp.folder, "token"), "x".repeat(32));
    git(repo, "init", "-q");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    head = git(repo, "rev-parse", "HEAD");
    nomi = await collector();
  });
  after(async () => {
    await nomi?.stop();
    tmp.cleanup();
  });

  /** Run a file of the app with nomi on; the start events it sent, by scope name. */
  async function run(file, { nodeArgs = [], env = {} } = {}) {
    nomi.starts.length = 0;
    const child = spawn(process.execPath, [...nodeArgs, file], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, APP_NOMI_ENABLED: "1", APP_NOMI_ENDPOINT: nomi.endpoint, APP_NOMI_TOKEN_FILE: join(tmp.folder, "token"), APP_NOMI_PROFILE: "metadata", ...env },
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const status = await new Promise((done) => child.on("close", done));
    assert.equal(status, 0, stderr);
    assert.equal(stderr, "");
    return Object.fromEntries(nomi.starts.map((e) => [e.metadata.name, e.metadata]));
  }
  const lines = (found) => Object.fromEntries(Object.entries(found).map(([name, meta]) => [name, meta.code_location?.line]));
  const filesOf = (found) => [...new Set(Object.values(found).map((meta) => meta.code_location?.file))];
  const tsc = (...args) => sh(repo, process.execPath, join(SDK_ROOT, "node_modules/typescript/bin/tsc"), "-p", ".", ...args);
  const esbuild = (...args) => sh(repo, bin("esbuild"), "src/agent.ts", "--bundle", "--platform=node", "--log-level=error", ...args);

  test("hand-written JavaScript: the file, function and line of the call", async () => {
    const found = await run("plain.cjs");
    assert.deepEqual(found.handle_ticket.code_location, { function: "handle", line: 11, file: "plain.cjs" });
    assert.deepEqual(lines(found), EXPECTED);
    // The root scope carries the code version; nested scopes do not repeat it.
    assert.deepEqual(found.handle_ticket.code_version, { commit: head, dirty: false, source: "git" });
    assert.ok(!("code_version" in found.lookup));
    // Helpers point at the application's call, never at the SDK.
    assert.deepEqual(filesOf(found), ["plain.cjs"]);
  });

  test("tsc output with a source map file: the TypeScript source's lines", async () => {
    tsc("--outDir", "out/tsc", "--sourceMap");
    const compiled = readFileSync(join(repo, "out/tsc/agent.js"), "utf8");
    assert.notEqual(compiled.split("\n").findIndex((l) => l.includes('"handle_ticket"')) + 1, 11, "the compiled file's lines differ from the source's");
    const found = await run("out/tsc/agent.js");
    assert.deepEqual(lines(found), EXPECTED);
    assert.deepEqual(filesOf(found), ["src/agent.ts"]);
    assert.equal(found.handle_ticket.code_location.function, "handle");
  });

  test("tsc output with an inline source map, and with --enable-source-maps", async () => {
    tsc("--outDir", "out/inline", "--inlineSourceMap");
    for (const nodeArgs of [[], ["--enable-source-maps"]]) {
      const found = await run("out/inline/agent.js", { nodeArgs });
      assert.deepEqual(lines(found), EXPECTED, nodeArgs.join(" "));
      assert.deepEqual(filesOf(found), ["src/agent.ts"]);
    }
  });

  test("an esbuild bundle with the SDK inside it, minified: still the source's lines", async () => {
    esbuild("--outfile=out/bundle/agent.js", "--sourcemap", "--minify");
    assert.ok(readFileSync(join(repo, "out/bundle/agent.js"), "utf8").split("\n").length < 60, "one minified file");
    const found = await run("out/bundle/agent.js");
    assert.deepEqual(lines(found), EXPECTED);
    assert.deepEqual(filesOf(found), ["src/agent.ts"]);
  });

  test("an esbuild bundle with an inline map and the SDK left outside", async () => {
    esbuild("--outfile=out/external/agent.js", "--sourcemap=inline", "--external:runnomi-sdk");
    const found = await run("out/external/agent.js");
    assert.deepEqual(lines(found), EXPECTED);
    assert.deepEqual(filesOf(found), ["src/agent.ts"]);
  });

  test("tsx running the TypeScript directly", async () => {
    const found = await run("src/agent.ts", { nodeArgs: ["--import", pathToFileURL(require.resolve("tsx")).href] });
    assert.deepEqual(lines(found), EXPECTED);
    assert.deepEqual(filesOf(found), ["src/agent.ts"]);
    assert.equal(found.handle_ticket.code_location.function, "handle");
  });

  test("Node's own type stripping keeps every position", { skip: Number(process.versions.node.split(".")[0]) >= 22 ? false : "needs Node 22.6 or later" }, async () => {
    const stripped = AGENT_TS.replace("export async function", "async function");
    writeFileSync(join(repo, "src/stripped.mts"), stripped);
    try {
      const found = await run("src/stripped.mts", { nodeArgs: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning"] });
      assert.deepEqual(lines(found), EXPECTED);
      assert.deepEqual(filesOf(found), ["src/stripped.mts"]);
    } finally {
      unlinkSync(join(repo, "src/stripped.mts"));
    }
  });

  test("a source map that cannot be read: no location, and the scope says why", async () => {
    esbuild("--outfile=out/lost/agent.js", "--sourcemap");
    unlinkSync(join(repo, "out/lost/agent.js.map"));
    const found = await run("out/lost/agent.js");
    for (const meta of Object.values(found)) {
      assert.ok(!("code_location" in meta));
      assert.equal(meta.code_location_unavailable, "the running file names a source map that could not be read");
    }
    // Everything else about the run is still recorded.
    assert.equal(found.handle_ticket.code_version.commit, head);
  });

  test("a map with no entry for the position: no location", async () => {
    tsc("--outDir", "out/empty", "--sourceMap");
    const mapFile = join(repo, "out/empty/agent.js.map");
    writeFileSync(mapFile, JSON.stringify({ ...JSON.parse(readFileSync(mapFile, "utf8")), mappings: "" }));
    const found = await run("out/empty/agent.js");
    for (const meta of Object.values(found)) {
      assert.ok(!("code_location" in meta));
      assert.equal(meta.code_location_unavailable, "the running file's source map has no entry for the calling position");
    }
  });

  test("generated JavaScript with no source map at all is located where it ran", async () => {
    // Without a map nothing ties the running file to a source: the location is the
    // running file's own, true of what ran and never mapped by guesswork.
    tsc("--outDir", "out/nomap");
    const found = await run("out/nomap/agent.js");
    assert.deepEqual(filesOf(found), ["out/nomap/agent.js"]);
    const compiled = readFileSync(join(repo, "out/nomap/agent.js"), "utf8").split("\n");
    assert.equal(found.handle_ticket.code_location.line, compiled.findIndex((l) => l.includes('"handle_ticket"')) + 1);
  });

  test("code outside the code root is named by module, never by path", async () => {
    mkdirSync(join(repo, "elsewhere"), { recursive: true });
    const found = await run("plain.cjs", { env: { APP_NOMI_CODE_ROOT: join(repo, "elsewhere") } });
    assert.deepEqual(found.handle_ticket.code_location, { function: "handle", line: 11, module: "plain" });
    assert.ok(!JSON.stringify(found).includes(repo));
  });

  test("uncommitted changes are marked dirty", async () => {
    writeFileSync(join(repo, "plain.cjs"), readFileSync(join(repo, "plain.cjs"), "utf8") + "\n// local edit\n");
    try {
      assert.deepEqual((await run("plain.cjs")).handle_ticket.code_version, { commit: head, dirty: true, source: "git" });
    } finally {
      git(repo, "checkout", "-q", "plain.cjs");
    }
  });

  test("identity on every event: project, agent and the repository's root commit", async () => {
    nomi.starts.length = 0;
    const found = await run("plain.cjs", { env: { APP_NOMI_PROJECT: "support-desk", APP_NOMI_AGENT: "triage" } });
    assert.ok(found.handle_ticket);
    for (const event of nomi.starts) {
      assert.equal(event.project, "support-desk");
      assert.equal(event.agent, "triage");
      assert.equal(event.agent_basis, "declared");
      assert.deepEqual(event.repository, { root_commits: [head], source: "git" });
      assert.equal(event.sdk_version, "1.0.1");
    }
    await run("plain.cjs", { env: { APP_NOMI_PROJECT: "unknown" } });
    assert.ok(nomi.starts.every((e) => !("project" in e) && e.agent === "app" && e.agent_basis === "producer_name"));
  });
});

describe("the code version", { skip: skipGit }, () => {
  const tmp = temporaryFolder("nomi-ts-version-");
  const repo = join(tmp.folder, "repo");
  const cases = {};
  const saved = { ...process.env };
  before(() => {
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "first");
    writeFileSync(join(repo, "a.txt"), "two\n");
    git(repo, "commit", "-qam", "second");
    mkdirSync(join(repo, "deep/er"), { recursive: true });
    cases.clean = repo;
    cases.subfolder = join(repo, "deep/er");
    // A second root commit, merged in: two roots.
    const other = join(tmp.folder, "two-roots");
    sh(tmp.folder, "git", "clone", "-q", repo, other);
    git(other, "checkout", "-q", "--orphan", "side");
    git(other, "commit", "-qm", "another root", "--allow-empty");
    git(other, "checkout", "-q", "main");
    git(other, "merge", "-q", "--allow-unrelated-histories", "-m", "merge", "side");
    cases.twoRoots = other;
    // A worktree (its .git is a file), a detached HEAD, packed refs, a dirty tree.
    git(repo, "worktree", "add", "-q", join(tmp.folder, "worktree"), "-b", "feature");
    cases.worktree = join(tmp.folder, "worktree");
    const detached = join(tmp.folder, "detached");
    sh(tmp.folder, "git", "clone", "-q", repo, detached);
    git(detached, "checkout", "-q", "--detach", "HEAD~1");
    cases.detached = detached;
    const packed = join(tmp.folder, "packed");
    sh(tmp.folder, "git", "clone", "-q", repo, packed);
    git(packed, "pack-refs", "--all");
    cases.packed = packed;
    const dirty = join(tmp.folder, "dirty");
    sh(tmp.folder, "git", "clone", "-q", repo, dirty);
    writeFileSync(join(dirty, "a.txt"), "edited\n");
    writeFileSync(join(dirty, "untracked.txt"), "new\n");
    cases.dirty = dirty;
    const untracked = join(tmp.folder, "untracked-only");
    sh(tmp.folder, "git", "clone", "-q", repo, untracked);
    writeFileSync(join(untracked, "untracked.txt"), "new\n");
    cases.untrackedOnly = untracked;
    const shallow = join(tmp.folder, "shallow");
    sh(tmp.folder, "git", "clone", "-q", "--depth", "1", "file://" + repo, shallow);
    cases.shallow = shallow;
    mkdirSync(join(tmp.folder, "no-git/inner"), { recursive: true });
    cases.noGit = join(tmp.folder, "no-git/inner");
    const release = join(tmp.folder, "release");
    mkdirSync(release, { recursive: true });
    writeFileSync(join(release, "RELEASE.json"), JSON.stringify({ commit: "ff7f2136d4f0", built: 1, root_commit: "ABCDEF1234567" }));
    writeFileSync(join(release, "VERSION"), "v1.4.2\nsecond line\n");
    cases.release = release;
  });
  after(() => {
    for (const key of Object.keys(process.env)) if (key.startsWith("T_CODE")) delete process.env[key];
    Object.assign(process.env, saved);
    tmp.cleanup();
  });

  test("git: the commit, whether the tree is dirty, the root commits", () => {
    const first = git(repo, "rev-list", "--max-parents=0", "HEAD");
    const head = git(repo, "rev-parse", "HEAD");
    assert.deepEqual(code.detect("T_CODE", cases.clean), [{ commit: head, dirty: false, source: "git" }, sh(repo, "pwd", "-P")]);
    assert.deepEqual(code.detect("T_CODE", cases.subfolder)[0], { commit: head, dirty: false, source: "git" });
    assert.deepEqual(code.repository("T_CODE", cases.clean), { root_commits: [first], source: "git" });
    assert.equal(code.detect("T_CODE", cases.worktree)[0].commit, head);
    assert.deepEqual(code.repository("T_CODE", cases.worktree), { root_commits: [first], source: "git" });
    assert.equal(code.detect("T_CODE", cases.detached)[0].commit, git(repo, "rev-parse", "HEAD~1"));
    assert.equal(code.detect("T_CODE", cases.packed)[0].commit, head);
    assert.equal(code.detect("T_CODE", cases.dirty)[0].dirty, true);
    assert.equal(code.detect("T_CODE", cases.untrackedOnly)[0].dirty, false);
    assert.equal(code.repository("T_CODE", cases.twoRoots).root_commits.length, 2);
    assert.deepEqual(code.repository("T_CODE", cases.shallow), { state: "unknown", reason: "shallow_clone" });
    assert.deepEqual(code.detect("T_CODE", cases.noGit)[0], null);
    assert.deepEqual(code.repository("T_CODE", cases.noGit), { state: "unknown", reason: "no_git_repository" });
  });

  const ENVIRONMENTS = () => [
    {},
    { T_CODE_CODE_VERSION: "v1.4.2" },
    { T_CODE_CODE_VERSION: "not a version!" },
    { T_CODE_CODE_VERSION_FILE: join(cases.release, "RELEASE.json") },
    { T_CODE_CODE_VERSION_FILE: join(cases.release, "VERSION") },
    { T_CODE_CODE_VERSION_FILE: join(cases.release, "missing") },
    { T_CODE_ROOT_COMMIT: "abcdef1, 1234567ABC ,nope" },
    { T_CODE_ROOT_COMMIT: "nope" },
    { T_CODE_CODE_ROOT: cases.release, T_CODE_CODE_VERSION: "abc" },
  ];

  test("explicit versions and a release file come before git", () => {
    const withEnv = (env, work) => {
      for (const key of Object.keys(process.env)) if (key.startsWith("T_CODE")) delete process.env[key];
      Object.assign(process.env, env);
      return work();
    };
    const env = ENVIRONMENTS();
    assert.deepEqual(withEnv(env[1], () => code.detect("T_CODE", cases.clean)[0]), { commit: "v1.4.2", source: "environment" });
    assert.equal(withEnv(env[2], () => code.detect("T_CODE", cases.clean)[0]).source, "git");
    assert.deepEqual(withEnv(env[3], () => code.detect("T_CODE", cases.noGit)), [{ commit: "ff7f2136d4f0", source: "release_file" }, sh(cases.release, "pwd", "-P")]);
    assert.deepEqual(withEnv(env[3], () => code.repository("T_CODE", cases.noGit)), { root_commits: ["abcdef1234567"], source: "release_file" });
    assert.deepEqual(withEnv(env[4], () => code.detect("T_CODE", cases.noGit)[0]), { commit: "v1.4.2", source: "release_file" });
    assert.deepEqual(withEnv(env[6], () => code.repository("T_CODE", cases.clean)), { root_commits: ["1234567abc", "abcdef1"], source: "environment" });
    assert.deepEqual(withEnv(env[7], () => code.repository("T_CODE", cases.clean)), { state: "unknown", reason: "invalid_root_commit" });
    withEnv({}, () => undefined);
  });

  test("the same answers as the Python SDK, for every repository shape and setting", { skip: pythonProgram() ? false : "needs the Python SDK's environment: set NOMI_PYTHON" }, () => {
    const inputs = [];
    for (const [name, cwd] of Object.entries(cases)) for (const env of ENVIRONMENTS()) inputs.push({ name, cwd, env });
    const python = pythonJson(
      `
import json, os, sys
from nomi import code
out = []
for case in json.load(sys.stdin):
    for key in [k for k in os.environ if k.startswith("T_CODE")]:
        del os.environ[key]
    os.environ.update(case["env"])
    version, root = code.detect("T_CODE", case["cwd"])
    out.append({"version": version, "root": None if root is None else str(root), "repository": code.repository("T_CODE", case["cwd"])})
json.dump(out, sys.stdout)
`,
      inputs,
    );
    inputs.forEach((input, index) => {
      for (const key of Object.keys(process.env)) if (key.startsWith("T_CODE")) delete process.env[key];
      Object.assign(process.env, input.env);
      const [version, root] = code.detect("T_CODE", input.cwd);
      const mine = { version, root, repository: code.repository("T_CODE", input.cwd) };
      assert.deepEqual(mine, python[index], `${input.name} with ${JSON.stringify(input.env)}`);
    });
    for (const key of Object.keys(process.env)) if (key.startsWith("T_CODE")) delete process.env[key];
    assert.equal(inputs.length, Object.keys(cases).length * 9);
  });
});
