// The smallest custom agent loop that nomi records: one model call asks for a tool,
// the tool runs, and a second model call answers. Run it with
// `node --env-file=.env agent.mjs`.
import Anthropic from "@anthropic-ai/sdk";
import { Observer } from "runnomi-sdk";

// Made-up data: the one order this example knows about.
const ORDERS = { "A-1001": { item: "Desk lamp", status: "shipped", total: 42.0 } };

const TOOLS = [{
  name: "lookup_order",
  description: "Look up an order by its ID.",
  input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
}];

const lookupOrder = ({ order_id }) => ORDERS[order_id] ?? { error: "no such order" };

const model = process.env.ANTHROPIC_MODEL || "claude-sonnet-5-5";
const client = new Anthropic();
// Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
const observer = Observer.fromEnv("example-custom-loop", { project: "nomi-examples", agent: "custom-loop" });

const messages = [{ role: "user", content: "Where is my order A-1001?" }];
const reply = await observer.observe("answer_customer", { workflow: "support", group: "conversation-1" }, async () => {
  for (;;) {
    const reply = await observer.anthropic((args) => client.messages.create(args), {
      model, max_tokens: 512, tools: TOOLS, messages,
    });
    messages.push({ role: "assistant", content: reply.content });
    if (reply.stop_reason !== "tool_use") {
      observer.decision("answered", "order status given");
      return reply;
    }
    const results = [];
    for (const block of reply.content) {
      if (block.type !== "tool_use") continue;
      const output = await observer.tool(block.name, { arguments: block.input }, (call) => {
        const output = lookupOrder(block.input);
        call.result(output);
        return output;
      });
      results.push({ type: "tool_result", tool_use_id: block.id, content: JSON.stringify(output) });
    }
    messages.push({ role: "user", content: results });
  }
});

console.log(reply.content.filter((block) => block.type === "text").map((block) => block.text).join(""));
await observer.close(5);
