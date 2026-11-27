# Custom Loop (TypeScript)

For a TypeScript agent that calls a model provider's client itself. You mark the places
your loop already has, once each: the unit of work, each model call and each tool call.
The helpers were tested with `@anthropic-ai/sdk` 1.12.0 and `openai` 6.49.0 and 7.62.0.

`runnomi-sdk` 1.0.1 is not on npm: install the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.2/runnomi-sdk-1.0.1.tgz`). It needs Node 22
or later; it has only been run on Node 22.13.

## What is recorded

- Model calls through `observer.anthropic`, `observer.responses` and
  `observer.chatCompletions` (the official clients, or any OpenAI-compatible endpoint):
  requested and returned model, tokens, stop reason, the output cap, the response ID,
  and the prompt and reply. `observer.modelCall` covers anything else, streams included.
- Tool calls: arguments, result, duration, errors, and each attempt of one action.
- The file, function and line of each step (through source maps for compiled or
  bundled TypeScript), and the commit that ran.
- What your code declares: decisions, issues it caught, and side effects.

Not recorded: retries inside the provider's client (one longer model call), the reply
of a stream passed through `anthropic`, `responses` or `chatCompletions` (record it with
`modelCall` and `finish`), a tool function's own position (the location is the
`observer.tool` call), and anything that doesn't pass through a helper.

## Add it

```ts
import { Observer } from "runnomi-sdk";

const observer = Observer.fromEnv("my-agent", { project: "my-repo", agent: "my-agent" });

await observer.observe("handle_ticket", { workflow: "support", group: ticket.id }, async () => {
  const reply = await observer.anthropic((args) => client.messages.create(args), request);   // or responses(), chatCompletions()
  await observer.tool("issue_refund", { arguments: { order: orderId }, actionId: `refund:${orderId}` }, async (call) => {
    const refund = await payments.refund(orderId);
    call.result(refund);
    call.effect("committed", `payments:${refund.id}`);
  });
  observer.decision("refund_issued", "damaged on arrival");
});

await observer.close();   // before process.exit(), which skips the close at exit
```

Every scope takes its body as a function, runs it once and returns what it returns.
Events are held in memory only: durable delivery (the on-disk spool) is not in this
version, and what cannot be delivered is counted and said once on stderr. With nomi
up, close waits about 0.25 s for nomi's answer. nomi answers once a request is written
and syncs to disk in the background (its default durability, `batched`), so other
processes' disk syncing does not delay it past that. With `nomi configure -durability
sync_each_request`, or on a disk too slow for even the write, a healthy nomi can answer
later, and close then prints one `events ... not delivered (last failure: no answer
within close's wait)` line. Those events are counted, never lost silently. Nothing has been run against a real provider API.

Example: [examples/typescript/custom-loop](../../examples/typescript/custom-loop/).
Full notes: [the TypeScript SDK](../../sdk/typescript/README.md).
