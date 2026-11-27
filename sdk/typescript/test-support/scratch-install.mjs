// A scratch application with runnomi-sdk installed the way an application installs it,
// for the tests that check what an installed copy does (which the in-repo tests cannot:
// they load the SDK from this folder, beside its own development packages).
//
// The SDK folder a scratch application installs from is a copy of this one's
// package.json and dist/ with no node_modules: what a fresh clone has after a build
// elsewhere, and the case in which a plain require() from the SDK's real location
// finds no optional peer at all.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SDK_ROOT } from "./receiver.mjs";

// No provider key, coding-agent variable or npm setting of the machine reaches npm.
const NPM_ENV = { PATH: process.env.PATH, HOME: process.env.HOME, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}) };

function npm(cwd, ...args) {
  const result = spawnSync("npm", [...args, "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd, encoding: "utf8", env: NPM_ENV });
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} in ${cwd} failed:\n${result.stderr}`);
  return result.stdout;
}

/** A copy of the built SDK folder under `folder`, without node_modules, and its packed tarball. */
export function sdkCopy(folder) {
  const copy = join(folder, "sdk");
  mkdirSync(copy, { recursive: true });
  for (const name of ["package.json", "dist", "README.md", "LICENSE", "NOTICE"]) cpSync(join(SDK_ROOT, name), join(copy, name), { recursive: true });
  const tarball = join(folder, npm(copy, "pack", "--silent", "--pack-destination", folder).trim().split("\n").pop());
  return { folder: copy, tarball };
}

/**
 * An application folder with runnomi-sdk installed by npm from `spec` (the SDK folder:
 * a link; or the tarball: a copy), and then the packages in `packages` (a map of
 * name -> folder) put into its node_modules as the application's own. `copy: true`
 * copies them; otherwise each is a link to its folder. Nothing is fetched.
 */
export function scratchApp(folder, spec, { type = "module", packages = {}, copy = true } = {}) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "scratch-app", version: "0.0.0", private: true, type }));
  npm(folder, "install", spec);
  for (const [name, from] of Object.entries(packages)) {
    const target = join(folder, "node_modules", name);
    mkdirSync(join(target, ".."), { recursive: true });
    if (copy) cpSync(from, target, { recursive: true });
    else symlinkSync(from, target, "dir");
  }
  return folder;
}

/** Every package in `nodeModules` except `skip`, as a map for `scratchApp` (scoped ones one by one). */
export function packagesIn(nodeModules, skip = ["runnomi-sdk"]) {
  const found = {};
  for (const name of readdirSync(nodeModules)) {
    if (name.startsWith(".") || skip.includes(name)) continue;
    if (name.startsWith("@")) for (const inner of readdirSync(join(nodeModules, name))) found[`${name}/${inner}`] = join(nodeModules, name, inner);
    else found[name] = join(nodeModules, name);
  }
  return found;
}
