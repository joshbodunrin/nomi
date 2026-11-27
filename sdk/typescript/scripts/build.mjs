// Build the package: one CommonJS build (dist/cjs) and, for every public entry
// point, an ES module that re-exports it (dist/esm). The code therefore exists once
// per process whether it is imported or required.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
rmSync(join(root, "dist"), { recursive: true, force: true });
const tsc = spawnSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "tsconfig.json")], { stdio: "inherit" });
if (tsc.status !== 0) process.exit(tsc.status ?? 1);

// Every file in src/integrations is a public entry point (runnomi-sdk/integrations/<name>),
// so an adapter is added by adding a file.
const entries = ["index", "compatibility", ...readdirSync(join(root, "src/integrations")).filter((f) => f.endsWith(".ts") && !f.endsWith(".d.ts")).map((f) => "integrations/" + f.slice(0, -3))];
for (const entry of entries) {
  const target = join(root, "dist/esm", entry);
  const cjs = "../".repeat(entry.split("/").length) + "cjs/" + entry + ".js";
  mkdirSync(dirname(target), { recursive: true });
  // Node finds the CommonJS file's named exports itself; nothing is evaluated here.
  writeFileSync(target + ".mjs", `export * from ${JSON.stringify(cjs)};\n`);
  writeFileSync(target + ".d.mts", `export * from ${JSON.stringify(cjs)};\n`);
}
writeFileSync(join(root, "dist/cjs/package.json"), '{"type":"commonjs"}\n');
// The connection check's command (package.json "bin": npx nomi-check).
chmodSync(join(root, "dist/cjs/check.js"), 0o755);
console.log(`built ${entries.length} entry points: ${entries.join(", ")}`);
