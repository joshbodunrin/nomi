// Both ways of loading the package give the same code and one scope state per
// process: import and require, the main entry and the subpaths, and even a second
// copy of the package on disk.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

import * as esm from "runnomi-sdk";
import * as esmCompatibility from "runnomi-sdk/compatibility";
import * as esmProviders from "runnomi-sdk/integrations/providers";

import { SDK_ROOT, temporaryFolder } from "../test-support/receiver.mjs";

const require = createRequire(import.meta.url);

test("import and require give the same classes and functions", () => {
  const cjs = require("runnomi-sdk");
  for (const name of Object.keys(cjs)) assert.equal(esm[name], cjs[name], name);
  assert.equal(esmCompatibility.untested, require("runnomi-sdk/compatibility").untested);
  assert.equal(esmProviders.usageCounts, require("runnomi-sdk/integrations/providers").usageCounts);
  assert.equal(typeof require("runnomi-sdk/integrations/responses").responseMetadata, "function");
});

test("a scope opened through one is the current scope through the other", async () => {
  const cjs = require("runnomi-sdk");
  const client = new cjs.Client("http://127.0.0.1:9", "x".repeat(32), "app");
  const starts = [];
  client._enqueue = (kind, payload) => (kind === "lifecycle" && starts.push(JSON.parse(payload)), true);
  const viaRequire = new cjs.Observer(client);
  await viaRequire.observe("outer", async (outer) => {
    await new Promise((r) => setTimeout(r, 1));
    // The same observer object, reached through the ES module's exports.
    assert.ok(viaRequire instanceof esm.Observer);
    assert.equal(esm.Observer.prototype.find.call(viaRequire, "outer"), outer);
    await esm.Observer.prototype.observe.call(viaRequire, "inner", async () => undefined);
  });
  assert.equal(starts[1].parent_span_id, starts[0].span_id);
});

test("the package declares both entry points, types for each, and Node 22", () => {
  const manifest = JSON.parse(readFileSync(join(SDK_ROOT, "package.json"), "utf8"));
  assert.equal(manifest.name, "runnomi-sdk");
  assert.equal(manifest.version, "1.0.0");
  assert.equal(manifest.private, true);
  assert.equal(manifest.license, "Apache-2.0");
  assert.equal(manifest.engines.node, ">=22");
  assert.equal(manifest.dependencies, undefined);
  for (const entry of [".", "./compatibility", "./integrations/*"]) {
    for (const condition of ["import", "require"]) {
      assert.ok(manifest.exports[entry][condition].types, `${entry} ${condition} types`);
      assert.ok(manifest.exports[entry][condition].default, `${entry} ${condition}`);
    }
  }
  assert.equal(readFileSync(join(SDK_ROOT, "LICENSE"), "utf8"), readFileSync(join(SDK_ROOT, "../python/LICENSE"), "utf8"));
});

test("a second copy of the package in the same process shares the scope state", () => {
  // An application and an adapter can end up with a copy each (a duplicate install,
  // or a bundle that inlined one). Scopes opened by one must be visible to the other.
  const tmp = temporaryFolder("nomi-ts-dual-");
  try {
    for (const copy of ["a", "b"]) {
      const target = join(tmp.folder, copy, "node_modules/runnomi-sdk");
      mkdirSync(target, { recursive: true });
      cpSync(join(SDK_ROOT, "dist"), join(target, "dist"), { recursive: true });
      cpSync(join(SDK_ROOT, "package.json"), join(target, "package.json"));
      writeFileSync(join(tmp.folder, copy, "load.cjs"), 'module.exports = { main: require("runnomi-sdk"), state: require("./node_modules/runnomi-sdk/dist/cjs/state.js") };');
    }
    writeFileSync(
      join(tmp.folder, "main.mjs"),
      `import { createRequire } from "node:module";
       const require = createRequire(import.meta.url);
       const a = require("./a/load.cjs");
       const b = require("./b/load.cjs");
       const viaImport = await import("./a/node_modules/runnomi-sdk/dist/esm/index.mjs");
       const client = new a.main.Client("http://127.0.0.1:9", "x".repeat(32), "app");
       client._enqueue = () => true;
       const observer = new a.main.Observer(client);
       const seen = await observer.observe("turn", async () => {
         await new Promise((r) => setTimeout(r, 1));
         return { sameFrame: a.state.currentFrame() === b.state.currentFrame(), span: b.state.currentFrame().span, trace: b.state.currentFrame().trace };
       });
       console.log(JSON.stringify({ differentCopies: a.main.Observer !== b.main.Observer, importIsCopyA: viaImport.Observer === a.main.Observer, sameState: a.state.state === b.state.state, ...seen, after: b.state.currentFrame() === undefined }));`,
    );
    const result = spawnSync(process.execPath, [join(tmp.folder, "main.mjs")], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const seen = JSON.parse(result.stdout);
    assert.deepEqual({ ...seen, span: undefined, trace: undefined }, { differentCopies: true, importIsCopyA: true, sameState: true, sameFrame: true, span: undefined, trace: undefined, after: true });
    assert.match(seen.span, /^[0-9a-f]{16}$/);
  } finally {
    tmp.cleanup();
  }
});

test("installed from a packed copy: only the built package, usable by import and by require", () => {
  // What `npm install <folder or tarball>` gives an application. Nothing is published.
  const tmp = temporaryFolder("nomi-ts-pack-");
  try {
    const sh = (cwd, ...args) => {
      const result = spawnSync("npm", args, { cwd, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    const packed = JSON.parse(sh(SDK_ROOT, "pack", "--json", "--ignore-scripts", "--pack-destination", tmp.folder))[0];
    const files = packed.files.map((f) => f.path);
    assert.ok(files.includes("dist/cjs/index.js") && files.includes("dist/esm/index.mjs") && files.includes("dist/cjs/index.d.ts") && files.includes("dist/esm/index.d.mts"));
    assert.ok(files.includes("LICENSE") && files.includes("NOTICE") && files.includes("README.md"));
    assert.deepEqual(files.filter((f) => !/^(dist\/|LICENSE$|NOTICE$|README\.md$|package\.json$)/.test(f)), []);
    const app = join(tmp.folder, "app");
    mkdirSync(app);
    writeFileSync(join(app, "package.json"), JSON.stringify({ name: "app", private: true }));
    sh(app, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--offline", join(tmp.folder, packed.filename));
    writeFileSync(join(app, "a.mjs"), 'import { Observer, VERSION } from "runnomi-sdk"; import { support } from "runnomi-sdk/compatibility"; import { usageCounts } from "runnomi-sdk/integrations/providers"; console.log(VERSION, new Observer().observe("x", () => typeof support + typeof usageCounts));');
    writeFileSync(join(app, "b.cjs"), 'const { Observer, VERSION } = require("runnomi-sdk"); const { support } = require("runnomi-sdk/compatibility"); console.log(VERSION, new Observer().observe("x", () => typeof support));');
    for (const [file, expected] of [["a.mjs", "1.0.0 functionfunction\n"], ["b.cjs", "1.0.0 function\n"]]) {
      const run = spawnSync(process.execPath, [file], { cwd: app, encoding: "utf8" });
      assert.equal(run.status, 0, run.stderr);
      assert.equal(run.stdout, expected);
    }
  } finally {
    tmp.cleanup();
  }
});
