/**
 * Load an optional peer package (`@opentelemetry/api`) as the application has it.
 *
 * A plain `require(name)` resolves from where this SDK's files really are. An
 * application that installed the SDK from its folder (`npm install <folder>` makes a
 * symlink, and Node resolves through the real path) would then get the SDK folder's
 * own development copy, or nothing, and never the application's copy. For
 * OpenTelemetry that decides whether nomi and the application share one API state:
 * with no copy found the bridge is silently off, and with an older copy than the one
 * the application registered its tracer provider with, the API refuses to hand the
 * provider over.
 *
 * So the package is looked for where the application would find it first, in the
 * order the version gate uses (`installedVersion` in compatibility.ts): the working
 * directory, the folder of the program's entry file (as given and with symlinks
 * resolved), and only then this SDK's own location. Nothing here throws.
 */
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";

/** The folders an application's own packages are resolved from, most specific first. */
export function applicationBases(): string[] {
  const bases: string[] = [];
  const add = (make: () => string | undefined): void => {
    try {
      const base = make();
      if (base && !bases.includes(base)) bases.push(base);
    } catch {
      // a working directory that no longer exists, an entry file that is not a file
    }
  };
  add(() => process.cwd());
  const entry = process.argv[1];
  if (entry) {
    add(() => path.dirname(path.resolve(entry)));
    add(() => path.dirname(fs.realpathSync(path.resolve(entry))));
  }
  return bases;
}

/**
 * The package `name`, loaded from the application's copy when one can be found and
 * from beside this SDK otherwise; null when it is not installed or fails to load.
 */
export function applicationPeer(name: string): unknown {
  for (const base of applicationBases()) {
    try {
      return createRequire(path.join(base, "noop.js"))(name);
    } catch {
      // not there: try the next place
    }
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(name);
  } catch {
    return null;
  }
}
