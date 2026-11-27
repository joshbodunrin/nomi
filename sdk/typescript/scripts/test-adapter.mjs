// Run one adapter's tests: `npm run test:adapter -- <name> [node --test arguments]`.
// The adapter's folder (test-adapters/<name>) has its own package.json and lockfile
// with the framework's packages; they are installed there, from the lockfile, the
// first time. The SDK is built first, and the receiver and nomi programs are found
// (or built) once and passed to the tests as NOMI_RECEIVER and NOMI_BIN.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { nomiProgram, receiverProgram } from "../test-support/receiver.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const [name, ...rest] = process.argv.slice(2);
const folder = name ? join(root, "test-adapters", name) : "";
if (!name || !existsSync(join(folder, "package.json"))) {
  console.error("usage: npm run test:adapter -- <name>   (a folder in test-adapters with a package.json)");
  process.exit(2);
}
const run = (command, args, cwd, env = process.env) => {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env });
  if (result.status !== 0) process.exit(result.status ?? 1);
};
run(process.execPath, [join(root, "scripts/build.mjs")], root);
if (!existsSync(join(folder, "node_modules"))) {
  run("npm", [existsSync(join(folder, "package-lock.json")) ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund"], folder);
}
const receiver = receiverProgram();
const nomi = nomiProgram();
const files = readdirSync(folder).filter((f) => /\.test\.(mjs|cjs|js)$/.test(f)).sort();
run(process.execPath, ["--test", ...rest, ...files], folder, { ...process.env, ...(receiver ? { NOMI_RECEIVER: receiver } : {}), ...(nomi ? { NOMI_BIN: nomi } : {}) });
