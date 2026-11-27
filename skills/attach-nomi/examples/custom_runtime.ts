/**
 * Deterministic metadata-only onboarding. No models or application side effects.
 * The TypeScript counterpart of custom_runtime.py.
 *
 * Node resolves `runnomi-sdk` from where this file is, so copy it into a project that has
 * the package installed (see sdk/typescript/README.md, "Install") and run it there:
 *
 *   npx tsx custom_runtime.ts --disabled
 *   node --experimental-strip-types custom_runtime.ts --disabled     # Node 22.6 or later
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { Client, Observer, declaredAction, declaredContext, declaredExternalId } from "runnomi-sdk";

function assignment(observer: Observer, assignmentId: string): number {
  // Each scope takes its body as a function, runs it once and returns what it returns.
  // The metadata is built inside a callback: if building it throws, the body still runs.
  return observer.observe(
    "assignment",
    {
      metadata: () => ({
        agent_name: "onboarding-example",
        run_context: declaredContext({ taskTitle: "Sum a fixed fixture" }),
        external_ids: [declaredExternalId("onboarding", "assignment", assignmentId)],
      }),
    },
    () => {
      const result = observer.observe(
        "sum_fixture",
        { metadata: () => ({ logical_action: declaredAction("sum", "attempt-1", "execution") }) },
        () => [1, 2, 3].reduce((total, value) => total + value, 0),
      );
      observer.observe("disposition", { metadata: () => ({ run_context: declaredContext({ outcome: "completed" }) }) }, () => undefined);
      return result;
    },
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      endpoint: { type: "string" },
      "token-file": { type: "string" },
      source: { type: "string" },
      disabled: { type: "boolean", default: false },
    },
  });
  const endpoint = values.endpoint;
  const tokenFile = values["token-file"];
  if (!values.disabled && !(endpoint && tokenFile && values.source)) {
    console.error("supply --endpoint, --token-file and --source, or --disabled");
    process.exit(2);
  }
  const assignmentId = "fixture-" + randomUUID().replaceAll("-", "");
  // Observer.optional never throws: a factory that fails gives an observer that does nothing.
  const observer = Observer.optional(
    () => new Client(endpoint as string, readFileSync(tokenFile as string, "utf8").trim(), "onboarding-example", { captureContent: false }),
    { enabled: !values.disabled },
  );
  let result: number;
  try {
    result = assignment(observer, assignmentId);
  } finally {
    await observer.close(5);
  }
  console.log(
    JSON.stringify({
      synthetic: true,
      assignment_id: assignmentId,
      application_result: result,
      expected_receiver_source: values.source ?? null,
      delivery: observer.diagnostics(),
    }),
  );
}

await main();
