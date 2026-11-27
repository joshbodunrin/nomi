// The Python SDK, for tests that compare the two SDKs. Read-only use of an existing
// environment: nothing is installed into it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

import { CHECKOUT } from "./receiver.mjs";

/**
 * A Python that has the Python SDK's dependencies: NOMI_PYTHON if set, else
 * `.venv-sdk/bin/python` in this checkout or (from a git worktree) in a checkout
 * above it. Null when there is none; tests that need it then skip.
 */
export function pythonProgram() {
  if (process.env.NOMI_PYTHON) return existsSync(process.env.NOMI_PYTHON) ? process.env.NOMI_PYTHON : null;
  for (let dir = CHECKOUT; ; dir = dirname(dir)) {
    const candidate = join(dir, ".venv-sdk/bin/python");
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return null;
  }
}

/** Environment for a Python process that imports this checkout's `sdk/python`. */
export function pythonEnv(extra = {}) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(APP_|OTEL_|NOMI_|ANTHROPIC_|OPENAI_)/.test(k)));
  return { ...env, PYTHONPATH: [join(CHECKOUT, "sdk/python"), join(CHECKOUT, "sdk/python/tests")].join(":"), PYTHONUNBUFFERED: "1", PYTHONDONTWRITEBYTECODE: "1", ...extra };
}

/**
 * Run Python source with JSON on stdin; its stdout parsed as JSON. The wait is
 * bounded: a Python that has not ended within `timeoutMs` (120 s unless given) is
 * killed and this throws, saying so with what it had written to stderr, so a stuck
 * helper fails its test instead of hanging the suite.
 */
export function pythonJson(source, input, options = {}) {
  const { timeoutMs = 120000 } = options;
  const result = spawnSync(pythonProgram(), ["-c", source], { input: JSON.stringify(input), encoding: "utf8", env: pythonEnv(), maxBuffer: 512 * 1024 * 1024, timeout: timeoutMs, killSignal: "SIGKILL" });
  if (result.error?.code === "ETIMEDOUT") throw new Error(`python did not answer within ${timeoutMs / 1000} s and was killed (${pythonProgram()}); its stderr: ${JSON.stringify((result.stderr || "").slice(-2000))}`);
  if (result.error) throw new Error(`python could not be run (${pythonProgram()}): ${result.error.message}`);
  if (result.status !== 0) throw new Error(`python failed (exit ${result.status ?? result.signal}): ` + result.stderr);
  return JSON.parse(result.stdout);
}
