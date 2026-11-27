// The shared version gate for adapters: an adapter outside its tested framework
// range turns itself off and says so once; the agent runs as usual. strict throws.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, describe, test } from "node:test";

import { Client, Observer, setNoticeSink } from "runnomi-sdk";
import { _resetUntestedWarnings, describe as describeRange, inRange, installedVersion, prerelease, release, support, untested } from "runnomi-sdk/compatibility";

import { temporaryFolder } from "../test-support/receiver.mjs";

let said = [];
before(() => setNoticeSink((line) => said.push(line)));
afterEach(() => {
  said = [];
  _resetUntestedWarnings();
});
after(() => setNoticeSink(null));

const RANGES = { framework: [[1, 0], [1, 3]], "provider-client": [[2, 45], [4, 0]] };

describe("ranges", () => {
  test("inclusive lower bound, exclusive upper bound, by release number", () => {
    assert.equal(inRange("1.0.0", RANGES.framework), true);
    assert.equal(inRange("1.2.99", RANGES.framework), true);
    assert.equal(inRange("1.3.0", RANGES.framework), false);
    assert.equal(inRange("0.9.9", RANGES.framework), false);
    assert.equal(inRange("1.10.0", RANGES.framework), false);
    assert.equal(inRange(null, RANGES.framework), false);
    assert.equal(inRange("not-a-version", RANGES.framework), false);
    assert.deepEqual(release("0.24.1-rc.1"), [0, 24, 1]);
    assert.equal(describeRange(RANGES.framework), ">=1.0,<1.3");
  });

  test("no pre-release is in a range", () => {
    for (const version of ["1.1.0-beta.1", "1.1.0-rc.2", "1.1.0-canary.5", "1.1.0-dev.20261123.1", "1.1.0-alpha"]) {
      assert.equal(prerelease(version), true, version);
      assert.equal(inRange(version, RANGES.framework), false, version);
    }
    for (const version of ["1.1.0", "1.1.0+build.5", "v1.1.0"]) assert.equal(prerelease(version), false, version);
  });

  test("installed versions are read from package.json, without loading the package", () => {
    const tmp = temporaryFolder("nomi-ts-compat-");
    try {
      mkdirSync(join(tmp.folder, "node_modules/framework"), { recursive: true });
      mkdirSync(join(tmp.folder, "node_modules/@scope/provider-client"), { recursive: true });
      writeFileSync(join(tmp.folder, "node_modules/framework/package.json"), JSON.stringify({ name: "framework", version: "1.2.3", main: "throws.js" }));
      writeFileSync(join(tmp.folder, "node_modules/framework/throws.js"), "throw new Error('loaded')");
      writeFileSync(join(tmp.folder, "node_modules/@scope/provider-client/package.json"), JSON.stringify({ name: "@scope/provider-client", version: "3.0.0-rc.1", exports: {} }));
      assert.equal(installedVersion("framework", tmp.folder), "1.2.3");
      assert.equal(installedVersion("@scope/provider-client", tmp.folder), "3.0.0-rc.1");
      assert.equal(installedVersion("not-installed-anywhere-xyz", tmp.folder), null);
      assert.equal(installedVersion("typescript"), "5.9.3"); // this package's own dev dependency
    } finally {
      tmp.cleanup();
    }
  });

  test("the support report", () => {
    const tested = [{ framework: "1.2.0", "provider-client": "3.0.0" }];
    assert.deepEqual(support(RANGES, tested, { framework: "1.2.0", "provider-client": "3.1.0" }), {
      installed: { framework: "1.2.0", "provider-client": "3.1.0" },
      supported: true,
      supported_ranges: { framework: ">=1.0,<1.3", "provider-client": ">=2.45,<4.0" },
      prereleases: [],
      tested_combinations: tested,
    });
    const off = support(RANGES, tested, { framework: "9.9.9", "provider-client": "3.0.0-rc.1" });
    assert.equal(off.supported, false);
    assert.deepEqual(off.prereleases, ["provider-client 3.0.0-rc.1"]);
    assert.equal(support(RANGES, tested, { framework: "1.2.0" }).supported, false); // one package missing
  });
});

describe("an adapter outside its tested range", () => {
  const check = "exampleSupport() in runnomi-sdk/integrations/example";
  // What an adapter's instrument() does with the gate.
  const instrument = (observer, found, strict = false) => {
    if (!found.supported) {
      untested("Example", found, observer, { strict, check });
      return null;
    }
    return "instrumented";
  };

  test("is off, says so in one line, once, and notes it on the observer", async () => {
    const observer = new Observer(new Client("http://127.0.0.1:9", "x".repeat(32), "app"));
    const found = support(RANGES, [], { framework: "9.9.9", "provider-client": "3.0.0" });
    assert.equal(instrument(observer, found), null);
    assert.equal(instrument(observer, found), null);
    assert.deepEqual(said, [
      "nomi: Example adapter off: installed framework 9.9.9, provider-client 3.0.0 is outside the tested range (framework >=1.0,<1.3, provider-client >=2.45,<4.0); " +
        "it records nothing, the app's own scopes and declarations still are (see exampleSupport() in runnomi-sdk/integrations/example)",
    ]);
    assert.deepEqual(observer.notes, [said[0].slice("nomi: ".length)]);
    // The application's own scopes still work.
    assert.equal(observer.observe("turn", () => 1), 1);
    assert.equal(instrument(observer, support(RANGES, [], { framework: "1.1.0", "provider-client": "3.0.0" })), "instrumented");
    await observer.close(0);
  });

  test("a pre-release says it is a pre-release", () => {
    untested("Example", support(RANGES, [], { framework: "1.1.0-rc.1", "provider-client": "3.0.0" }), null, { check });
    assert.match(said[0], /^nomi: Example adapter off: installed framework 1\.1\.0-rc\.1, provider-client 3\.0\.0 framework 1\.1\.0-rc\.1 is a pre-release, and no pre-release is tested; /);
  });

  test("nothing installed says unknown versions; strict throws", () => {
    untested("Example", support(RANGES, [], {}), null, { check });
    assert.match(said[0], /^nomi: Example adapter off: installed unknown versions is outside the tested range/);
    assert.throws(() => instrument(null, support(RANGES, [], {}), true), /untested dependency combination; run exampleSupport\(\) in runnomi-sdk\/integrations\/example before instrumenting/);
  });
});
