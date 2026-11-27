// Type-checked, never run: an ES module application using the package's shipped
// declarations through its public entry points (`npm run typecheck`).
import {
  Client,
  Observer,
  declaredAction,
  declaredSession,
  setNoticeSink,
  VERSION,
  type ClientOptions,
  type FinishFacts,
  type Metadata,
  type ModelCall,
  type ToolCall,
} from "runnomi-sdk";
import { support, untested, type Bounds, type Support } from "runnomi-sdk/compatibility";
import { usageCounts } from "runnomi-sdk/integrations/providers";
import { responseMetadata } from "runnomi-sdk/integrations/responses";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";

class RateLimitWait extends Error {}

const options: ClientOptions = { captureContent: true, retries: 1 };
const client: Client = new Client("http://127.0.0.1:4320", "x".repeat(32), "app", options);
const observer: Observer = Observer.fromEnv("app", { prefix: "APP_NOMI", project: "p", agent: "a", expected: [RateLimitWait], metadataFilter: (data) => data });
const optional: Observer = Observer.optional(() => client, { enabled: true });

// The body's own return type comes back: a value for a sync body, a promise for an async one.
const count: number = observer.observe("turn", () => 1);
const text: Promise<string> = observer.observe("turn", { workflow: "w", group: 7, step: "s", metadata: { a: 1 } }, async (scope: Metadata) => {
  scope.extra = true;
  return "done";
});
const called: Promise<number> = observer.modelCall("model", { provider: "p", input: "x", maxOutputTokens: 5 }, async (call: ModelCall) => {
  const facts: FinishFacts = { output: "x", usage: { input_tokens: 1 }, returnedModel: "m", responseId: "r", status: "stop" };
  call.finish(facts);
  return 1;
});
const tooled: string = observer.tool("tool", { arguments: { id: 1 }, actionId: "a:1", attempt: "1" }, (call: ToolCall) => {
  call.result("x");
  call.effect("committed", "ref", { authority: "payments" });
  call.reused("ns", "kind", "value");
  return "x";
});
interface Reply { id: string }
const create = async (args: { model: string; max_tokens: number; messages: unknown[] }): Promise<Reply> => ({ id: args.model });
const reply: Promise<Reply> = observer.anthropic(create, { model: "m", max_tokens: 5, messages: [] });
const chat: Promise<Reply> = observer.chatCompletions(create, { model: "m", max_tokens: 5, messages: [] }, { provider: "openrouter", client: { baseURL: "http://127.0.0.1:1/v1" } });
const responded: Promise<Reply> = observer.responses(async (args: { model: string; input: string }) => ({ id: args.input }), { model: "m", input: "hi" });

// Arguments typed with the provider client's own parameter interface (which has no
// index signature) are accepted as they are, and the client's return type comes back.
declare const anthropic: Anthropic;
declare const openai: OpenAI;
declare const messageParams: Anthropic.MessageCreateParamsNonStreaming;
declare const chatParams: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
declare const responseParams: OpenAI.Responses.ResponseCreateParamsNonStreaming;
const message: Promise<Anthropic.Message> = observer.anthropic((args) => anthropic.messages.create(args), messageParams);
const completion: Promise<OpenAI.Chat.ChatCompletion> = observer.chatCompletions((args) => openai.chat.completions.create(args), chatParams, { client: openai });
const response: Promise<OpenAI.Responses.Response> = observer.responses((args) => openai.responses.create(args), responseParams, { client: openai });
// Arguments written in place: TypeScript infers the literal's own type, in which a
// message's `role: "user"` is a string, so the client's `create` rejects it. Saying
// the type once, on the literal or on the function's parameter, is enough.
const inline: Promise<Anthropic.Message> = observer.anthropic((args) => anthropic.messages.create(args), { model: "m", max_tokens: 5, messages: [{ role: "user", content: "hi" }] } satisfies Anthropic.MessageCreateParamsNonStreaming);
const annotated: Promise<OpenAI.Chat.ChatCompletion> = observer.chatCompletions((args: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming) => openai.chat.completions.create(args), { model: "m", messages: [{ role: "user", content: "hi" }] });
const plain: Promise<OpenAI.Responses.Response> = observer.responses((args) => openai.responses.create(args), { model: "m", input: "hi" });
const withResponse = observer.anthropic((args) => anthropic.messages.create(args).withResponse(), messageParams);
const requestId: Promise<string | null | undefined> = withResponse.then((r) => r.request_id);
// An application's own interface, the same way.
interface OwnParams { model: string; max_tokens: number; messages: unknown[] }
declare const ownParams: OwnParams;
const own: Promise<Reply> = observer.anthropic(create, ownParams);
// @ts-expect-error arguments are an object, not a string
observer.anthropic(async (args: string) => args, "m");
void [message, completion, response, inline, annotated, plain, requestId, own];
observer.decision("ok", "why", { kind: "issue" });
observer.update({ a: 1 }, { scope: observer.current });
observer.declare((scope) => void (scope.b = 2));
const queued: boolean = observer.idle("no_work", new Date());
const explained: string | undefined = observer.explain("developer_plan", "x", { actionIds: ["a"] });
const closed: Promise<boolean> = observer.close(1);
const flushed: Promise<boolean> = client.flush(1);
const session = declaredSession("ns", "id", { turnOrder: 1 });
const action = declaredAction("a", "1", "execution", { result: "completed" });
const ran: number = client.operation("op", { session, logicalAction: action }, (span: string) => span.length);
setNoticeSink((line: string) => void line);
const version: string = VERSION;

const ranges: Record<string, Bounds> = { framework: [[1, 0], [2, 0]] };
const found: Support = support(ranges, [{ framework: "1.0.0" }]);
if (!found.supported) untested("Example", found, observer, { strict: false, check: "exampleSupport()" });
void [optional, count, text, called, tooled, reply, chat, responded, queued, explained, closed, flushed, ran, version, usageCounts({}), responseMetadata({})];

// @ts-expect-error a scope's body is required
observer.observe("turn");
// @ts-expect-error an unknown decision kind
observer.decision("x", "y", { kind: "maybe" });
// @ts-expect-error an unknown effect state
observer.tool("t", (call) => call.effect("exploded", "ref"));
