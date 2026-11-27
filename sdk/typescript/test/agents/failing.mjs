// One small agent that fails in a chosen way, for the failures test: its model is
// the fixture endpoint in APP_MODEL_URL (or a closed port), nomi is set up from the
// APP_NOMI_* variables. `node failing.mjs <case>`.
import Anthropic from "@anthropic-ai/sdk";
import { Observer } from "runnomi-sdk";

const kind = process.argv[2];
const observer = Observer.fromEnv("failing-app", { prefix: "APP_NOMI", project: "failures", agent: kind });
const client = new Anthropic({ apiKey: "fixture", baseURL: process.env.APP_MODEL_URL, maxRetries: 0, timeout: kind === "timeout" ? 300 : 5000 });
const request = { model: "claude-sonnet-5-5", max_tokens: 64, messages: [{ role: "user", content: "where is A-1?" }] };
const controller = new AbortController();

async function turn() {
  return observer.observe("turn", { workflow: "failures", step: kind, signal: controller.signal }, async () => {
    if (kind === "tool_throws") {
      await observer.anthropic((args) => client.messages.create(args), request);
      return observer.tool("lookup_order", { arguments: { order_id: "A-1" }, actionId: "lookup:A-1", attempt: "1" }, async () => {
        throw new RangeError("order A-1 not found");
      });
    }
    if (kind === "cancelled") {
      setTimeout(() => controller.abort(), 100);
      return observer.anthropic((args) => client.messages.create(args, { signal: controller.signal }), request, { signal: controller.signal });
    }
    if (kind === "killed") {
      // The first model call ends; the process is killed during the tool call.
      await observer.anthropic((args) => client.messages.create(args), request);
      return observer.tool("slow_tool", async () => {
        await new Promise((done) => setTimeout(done, 300)); // the start events are sent
        console.log("ready to be killed");
        await new Promise((done) => setTimeout(done, 60000));
      });
    }
    return observer.anthropic((args) => client.messages.create(args), request);
  });
}

let outcome = "returned";
try {
  await turn();
} catch (error) {
  outcome = `threw ${error.constructor.name}`;
}
await observer.close(5);
console.log(outcome);
