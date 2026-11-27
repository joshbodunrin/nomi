// Run the test files with Node's own test runner. The receiver and the nomi program
// are built once here (when this is a source checkout with Go), so test files that
// run side by side do not each build them.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { nomiProgram, receiverProgram } from "../test-support/receiver.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const receiver = receiverProgram();
const nomi = nomiProgram();
if (!receiver || !nomi) console.error("no nomi-receiver or nomi program (set NOMI_RECEIVER and NOMI_BIN): the tests that need them are skipped");
const chosen = process.argv.slice(2);
const files = chosen.length ? chosen : readdirSync(join(root, "test")).filter((f) => f.endsWith(".test.mjs") || f.endsWith(".test.cjs")).sort().map((f) => join("test", f));
const run = spawnSync(process.execPath, ["--test", ...files], {
  cwd: root,
  stdio: "inherit",
  env: { ...process.env, ...(receiver ? { NOMI_RECEIVER: receiver } : {}), ...(nomi ? { NOMI_BIN: nomi } : {}) },
});
process.exit(run.status ?? 1);
