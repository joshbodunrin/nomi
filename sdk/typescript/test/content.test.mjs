// Content capture: the same limits, truncation markers and credential masking as the
// Python SDK. The first half states the behaviour; the second runs the same inputs
// through the Python SDK's content.py and compares every result.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { describe, test } from "node:test";

import { pythonJson, pythonProgram } from "../test-support/python.mjs";

const require = createRequire(import.meta.url);
const content = require("../dist/cjs/content.js");
const { redact, redactStructure, capturedText, field, fields, encoded, boundedStructure } = content;

describe("credential masking", () => {
  const cases = [
    ["key sk-abcdefghijklmnop1234 end", "key [redacted] end", 1],
    ["ghp_" + "a1B2".repeat(9), "[redacted]", 1],
    ["token xoxb-1234567890-abcdef here", "token [redacted] here", 1],
    ["AKIAABCDEFGHIJKLMNOP", "[redacted]", 1],
    ["jwt eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4", "jwt [redacted]", 1],
    ["Authorization: Bearer abcdefghijklmnop.qrst", "Authorization: Bearer [redacted]", 1],
    ["authorization: BEARER   abcdefghijklmnopqrst", "authorization: BEARER   [redacted]", 1],
    ['{"api_key": "abcdefgh12345678"}', '{"api_key": "[redacted]"}', 1],
    ["PASSWORD=hunter2hunter2; next", "PASSWORD=[redacted]; next", 1],
    ["Access-Token : 'zzzzzzzzzzzz'", "Access-Token : '[redacted]'", 1],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIB\nabc\n-----END RSA PRIVATE KEY----- tail", "[redacted] tail", 1],
    ["nothing secret here, password is short=abc", "nothing secret here, password is short=abc", 0],
    ["mysecret=abcdefghijk and xsecret: abcdefghijkl", "mysecret=abcdefghijk and xsecret: abcdefghijkl", 0],
    ["sk-short and secret=12345678 sk-abcdefghijklmnopqrstuv", "sk-short and secret=[redacted] [redacted]", 2],
  ];
  for (const [input, expected, count] of cases) {
    test(JSON.stringify(input.slice(0, 40)), () => assert.deepEqual(redact(input), [expected, count]));
  }

  test("every string in a structure", () => {
    const [value, count] = redactStructure({ a: ["password=abcdefgh1", { b: "sk-abcdefghijklmnop1234" }], n: 3 });
    assert.deepEqual(value, { a: ["password=[redacted]", { b: "[redacted]" }], n: 3 });
    assert.equal(count, 2);
  });
});

describe("limits", () => {
  test("short text is captured whole", () => {
    assert.deepEqual(capturedText("hello", 100), { state: "captured", text: "hello" });
  });

  test("long text keeps its start and its end, with a marker between", () => {
    const text = "S".repeat(3000) + "E".repeat(3000);
    const kept = capturedText(text, 900);
    assert.equal(kept.state, "truncated");
    assert.equal(kept.retained, "start_and_end");
    assert.equal(kept.original_characters, 6000);
    assert.equal(kept.start_characters + kept.end_characters, kept.retained_characters);
    assert.match(kept.text, /^S+\n\n\[\.\.\. \d+ characters not captured \.\.\.\]\n\nE+$/);
    assert.ok(encoded(kept.text).length <= 900 + 4);
    const omitted = Number(/\[\.\.\. (\d+) characters/.exec(kept.text)[1]);
    assert.equal(omitted, 6000 - kept.retained_characters);
  });

  test("a value that is not plain JSON data is omitted, never stringified", () => {
    class Custom {}
    assert.deepEqual(capturedText({ a: new Custom() }, 100), { state: "omitted", reason: "unsupported_source_structure" });
    assert.deepEqual(capturedText(() => 1, 100), { state: "omitted", reason: "unsupported_source_structure" });
    assert.deepEqual(field(new Date(0), 100), [null, { state: "omitted", reason: "unsupported_source_structure" }]);
    assert.throws(() => encoded({ a: NaN }));
    const loop = {};
    loop.self = loop;
    assert.throws(() => encoded(loop));
  });

  test("characters are code points, and no surrogate pair is cut in half", () => {
    const text = "😀".repeat(400);
    const [kept, info] = field(text, 100);
    assert.equal(info.state, "truncated");
    assert.equal(info.original_characters, 400);
    assert.equal([...kept].length, info.retained_characters);
    assert.ok(Buffer.from(kept, "utf8").toString("utf8") === kept && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(kept));
  });

  test("a structure too deep or too wide is refused before it is encoded", () => {
    let deep = 1;
    for (let i = 0; i < 12; i++) deep = [deep];
    assert.equal(boundedStructure(deep, 1000), false);
    assert.equal(boundedStructure(Array.from({ length: 300 }, (_, i) => i), 100000), false);
    assert.equal(boundedStructure({ a: [1, "x", null, true, 1.5] }, 100), true);
    assert.equal(boundedStructure({ a: 2n ** 300n }, 100), false);
  });
});

const PYTHON_WAIT_MS = 60000;
const PYTHON = `
import json, sys
from nomi import content
cases = json.load(sys.stdin)
out = []
for name, args in cases:
    try:
        result = getattr(content, name)(*args)
    except Exception as error:
        result = {"raised": type(error).__name__}
    out.append(result)
json.dump(out, sys.stdout)
`;

describe("the same results as the Python SDK", { skip: pythonProgram() ? false : "needs the Python SDK's environment: set NOMI_PYTHON" }, () => {
  // A small deterministic generator, so both SDKs see the same varied inputs.
  let seed = 20261123;
  const random = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const alphabet = ["a", "b", " ", "\n", "é", "漢", "😀", '"', "\\", "\u0007", "=", ":", "x", "0", "-", " "];
  const secrets = ["sk-abcdefghijklmnop1234", "password=hunter2hunter2", "Bearer abcdefghijklmnop.qrst", "AKIAABCDEFGHIJKLMNOP", "api_key: 'abcdefgh12345678'", "eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeKKF2QT4"];
  // `length` code points at least. The count is kept as pieces are added: counting
  // the whole string again for every piece took about 40 s of CPU for these inputs
  // (the 40000-character ones), before Python was even started, and several minutes
  // on a loaded machine. The inputs are the same, piece for piece.
  const text = (length) => {
    let out = "";
    let points = 0;
    while (points < length) {
      const piece = random() < 0.04 ? " " + pick(secrets) + " " : pick(alphabet);
      out += piece;
      points += [...piece].length;
    }
    return out;
  };
  const cases = [];
  for (const length of [0, 1, 63, 64, 65, 200, 255, 256, 257, 700, 1500, 4000, 9000, 40000]) {
    for (const limit of [64, 100, 255, 256, 300, 1024, 4096, 15872]) {
      const value = text(length);
      cases.push(["captured_text", [value, limit]]);
      cases.push(["field", [value, limit]]);
    }
    cases.push(["redact", [text(length)]]);
  }
  const structures = [
    { role: "user", content: text(50) },
    [{ role: "user", content: [{ type: "text", text: text(300) }] }, { role: "assistant", content: text(2000) }],
    { order: 1, ok: true, none: null, ratio: 0.5, nested: { a: [1, 2, { b: "c" }] } },
    Array.from({ length: 300 }, (_, i) => i),
    { deep: [[[[[[[[[[1]]]]]]]]]] },
    text(10),
    12345,
    null,
    { "ключ": "значение", emoji: "😀😀", secret: "token password=abcdefgh12345 end" },
  ];
  for (const value of structures) {
    for (const limit of [64, 256, 1000, 4096]) {
      cases.push(["captured_text", [value, limit]]);
      cases.push(["field", [value, limit]]);
      cases.push(["_bounded_structure", [value, limit]]);
    }
    cases.push(["redact_structure", [value]]);
    cases.push(["encoded", [value]]);
  }
  const many = Object.fromEntries(Array.from({ length: 70 }, (_, i) => ["key" + i, text(i * 7)]));
  for (const data of [many, { a: 1, b: text(5000), c: [text(100), text(100)], ["k".repeat(200)]: 1, d: null }, { usage: { input_tokens: 5 }, name: "n", type: "response" }, {}]) {
    for (const budget of [256, 1000, 3584, 15872]) cases.push(["fields", [data, budget]]);
  }

  const names = { captured_text: capturedText, field, fields, redact, redact_structure: redactStructure, encoded, _bounded_structure: boundedStructure };

  // Bounded twice: Python is killed, and the test fails saying so, if it has not
  // answered within PYTHON_WAIT_MS (it takes under a second; 60 s leaves room for a
  // loaded machine), and the test itself cannot outlast its own timeout.
  test(`${cases.length} inputs through both`, { timeout: PYTHON_WAIT_MS + 30000 }, () => {
    const expected = pythonJson(PYTHON, cases, { timeoutMs: PYTHON_WAIT_MS });
    assert.equal(expected.length, cases.length);
    let compared = 0;
    cases.forEach(([name, args], index) => {
      let actual;
      try {
        actual = names[name](...args);
      } catch (error) {
        actual = { raised: error.constructor.name };
      }
      // Compare as JSON values (key order is not part of the result).
      const canonical = (value) => JSON.stringify(value, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));
      assert.equal(canonical(actual), canonical(expected[index]), `${name} case ${index}: ${JSON.stringify(args).slice(0, 200)}`);
      compared += 1;
    });
    assert.equal(compared, cases.length);
  });
});
