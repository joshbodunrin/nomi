# Custom TypeScript runtimes: owned observers

The TypeScript counterpart of [custom Python runtimes](custom-python.md), for an
application that owns its loop: it calls the provider client and dispatches tools
itself. The SDK supplies `Observer.fromEnv` and provider-neutral helpers. The existing
startup owner creates the observer and passes it through existing runtime/request
objects. No new application instrumentation module or context subsystem is needed.

`runnomi-sdk` 1.0.0 is installed from the release's packed file
(`npm install https://github.com/joshbodunrin/nomi/releases/download/v1.0.0/runnomi-sdk-1.0.0.tgz`;
SKILL.md, "TypeScript and JavaScript applications"); it is not on npm. Node 22 is its declared minimum; its tests ran on Node
22.13.0 only.

```ts
import { Observer } from "runnomi-sdk";

class Wait extends Error {}

// Reads APP_NOMI_ENABLED / _ENDPOINT / _TOKEN_FILE (or the systemd credential
// "nomi-write-token") and _PROFILE. Always returns a usable observer; never throws.
const observer = Observer.fromEnv("my-app", { project: "my-repo", agent: "my-app", prefix: "APP_NOMI", expected: [Wait] });
```

From CommonJS: `const { Observer } = require("runnomi-sdk");`. There is no SDK global
default: create one observer where the process starts and pass it on. A worker thread
creates its own. `new Observer()` is a disabled observer.

```ts
// Any agent shape: a ticket, a pull request, a conversation, a pipeline job.
const reply = await observer.observe("handle_ticket", { metadata: () => safeTicketFacts(), workflow: "support", group: ticketId, step: "resolve" }, async () => {
  const reply = await observer.anthropic((args) => client.messages.create(args), existingArguments);
  // or observer.responses((args) => openai.responses.create(args), args, { client: openai }),
  // observer.chatCompletions((args) => openai.chat.completions.create(args), args, { provider: "..." }),
  // or observer.modelCall(model, { provider, input, maxOutputTokens: cap }, async (call) => { ...; call.finish({ output, usage }); return ... })
  const refund = await observer.tool("issue_refund", { arguments: toolArguments, actionId: `refund:${order}`, attempt: String(n) }, async (call) => {
    const result = await existingToolCall();
    call.result(result);
    call.effect("committed", `payments:${result.id}`);
    return result;
  });
  observer.decision("validator_rejected_draft", reasonText, { kind: "issue" });
  return { reply, refund };
});

// Between units of work, when the loop decides to wait on purpose:
observer.idle("rate_limited", resumeAt);
```

Every scope method takes the body as its last argument, runs it exactly once and
returns what it returns: a value for a synchronous body, a promise for an async one
(the scope then ends when the promise settles). The body's errors are rethrown
unchanged, and telemetry errors never cause the body to run again. `workflow`, `group`
and `step` are kept outside any metadata filter; scopes sharing a group appear together
under Sessions, and `step` titles the run. Scopes nest by asynchronous context
(`AsyncLocalStorage`): one opened inside another, across `await`, `Promise.all`, timers
and callbacks, is its child, and concurrent runs keep their own.

Model helpers record the requested and returned model, tokens, stop reason, the
requested output cap, the response ID, and prompt and reply (content policy and
redaction apply). `call` is a function that takes the arguments, because a bare
`client.messages.create` loses its client; it is invoked once, and the client is
neither wrapped nor patched. The arguments can be the variable the application already
has, typed with the client's own parameter interface
(`Anthropic.MessageCreateParamsNonStreaming`,
`OpenAI.Chat.ChatCompletionCreateParamsNonStreaming`); the client's return type comes
back. Arguments written in place that hold a message literal need their type said
once, `{ ... } satisfies Anthropic.MessageCreateParamsNonStreaming` or
`(args: Anthropic.MessageCreateParamsNonStreaming) => client.messages.create(args)`:
TypeScript otherwise reads `role: "user"` as a string and the client's `create`
rejects it. For
`chatCompletions` and `responses`, `{ client }` records the provider as `openai` when
the client sends to api.openai.com and as the endpoint (`host:port`) otherwise;
`{ provider: "name" }` names it yourself.

`tool` records arguments and result, and its `actionId` / `attempt` / `effect` /
`reused` facts are what let nomi tell retries from new actions and committed effects
from unknown ones. `decision(outcome, reason, { kind })` keeps a short outcome on the
scope and records the reason as an explanation; `kind: "issue"` marks a problem the
agent caught itself. Errors of the classes listed in `expected` end the scope as
deferred, not failed, and are rethrown unchanged. Without a requested output cap it is
unknown, not zero. `idle(reason, until)` declares that the process is waiting on
purpose, outside any run (`until` is a `Date`): call it when a wait begins and again
while it lasts; nomi shows it beside when it last heard from the process, and reports
unknown when nothing was declared.

## Wrapping existing code without changing it

The body of a scope is a function, so a `break`, `continue` or early `return` that was
among the wrapped statements now leaves only that function. Carry the decision out
through the scope's return value:

```ts
for (;;) {
  const job = await nextJob();
  if (!job) break;
  // The scope returns what its body returns: carry the loop's decision out through it.
  const outcome = await observer.observe("job", { workflow: "pipeline", group: job.id }, () => handle(job));
  if (outcome === "stop") break;
}
```

Wrap a call to an existing function where there is one, as here; when there is none,
move the statements into the callback unchanged and return what the code after them
reads. Keep every `await`: a scope around a promise that is not returned or awaited
ends before the work does. A variable assigned inside the callback and read after it
needs `let` outside, or to be the callback's return value. Do not catch errors in the
callback to "protect" the application: they must reach the code that caught them
before.

Build metadata **inside** the `metadata` callback (`metadata: () => safeTicketFacts()`):
if building it throws, the body still runs. Never put application work in that
callback. `declarations`, `onError` and `onFinish` are guarded callbacks for
application facts. `find(scopeKey)` selects an open scope by name; `update` and
`declare` are guarded. A `metadataFilter` can enforce the caller's explicit allowlist;
dropped keys are listed on the scope (`filtered_metadata_keys`) and counted in
`diagnostics()`. This is not automatic secret detection.

## Streams, raw responses and cancellation

A stream passed through `anthropic`, `chatCompletions` or `responses` (`stream: true`)
is returned untouched and the step says its reply was not observed: no status, no
tokens. Record a stream with `modelCall`, around the application's own call:

```ts
const message = await observer.modelCall(model, { provider: "anthropic", input: messages, maxOutputTokens: cap, signal }, async (call) => {
  const stream = client.messages.stream({ model, messages, max_tokens: cap }, { signal });   // the application's own call, unchanged
  const message = await stream.finalMessage();
  call.finish({
    output: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    usage: message.usage,
    returnedModel: message.model,
    responseId: message.id,
    status: message.stop_reason,
  });
  return message;
});
```

`finish` takes `output`, `reasoning`, `usage`, `returnedModel`, `responseId` and
`status`. Usage accepts OpenAI, Anthropic, Ollama or plain counter names; a counter not
passed is unknown, never zero.

A call that ends in `.withResponse()` goes inside `call`, and the helper returns the
same `{ data, response }` with the body recorded:

```ts
const { data, response } = await observer.anthropic((args) => client.messages.create(args).withResponse(), existingArguments);
```

`.asResponse()` is returned unread, and the step says so.

Pass the body's `AbortSignal` as `signal` (every scope method takes it): a body that
throws an abort error (`AbortError`, the provider clients' `APIUserAbortError`), or any
error after the signal aborted, ends the scope as cancelled, not failed. A
`TimeoutError` is an error.

## Ending the process

```ts
await observer.close();          // before process.exit(), which skips the close at exit
```

`Observer.fromEnv` delivers what is queued when the event loop empties, within one
second, so a script that simply ends still delivers. `process.exit()`, an uncaught
exception and a signal skip that. `close(timeout = 1)` resolves to whether the queue
was emptied and never rejects. Durable delivery uses `{prefix}_SPOOL_DIR` and
`{prefix}_SOURCE`, as in Python, with a spool folder of its own.

## What this route cannot record

Retries inside the provider client (one longer model call, attempts recorded as not
reported), the reply of a stream or unread response passed through a provider helper,
a tool function's own position (the location is the `observer.tool` call), and anything
below a tool's boundary that is not declared as attempts. Code locations of compiled or
bundled TypeScript are resolved through source maps (tested with `tsc`, an esbuild
bundle and `tsx`); when a map is named and cannot be read the scope has no location
and says why.

## Checking it

For shape, read (don't run or copy) `examples/custom_runtime.ts`: explicit ownership,
nested scopes, a declared action, an application outcome and disabled
initialization. Checking is the application's existing tests and type check, and the
connection check (SKILL.md, "Verify and hand off"). A missing receiver is not a
code-instrumentation blocker. Nothing on this route has been run against a real
provider API.
