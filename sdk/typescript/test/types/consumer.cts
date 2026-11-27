// Type-checked, never run: a CommonJS application using the package's declarations
// through require.
import nomi = require("runnomi-sdk");
import compatibility = require("runnomi-sdk/compatibility");
import providers = require("runnomi-sdk/integrations/providers");

const observer: nomi.Observer = nomi.Observer.fromEnv("app");
const value: number = observer.observe("turn", () => 1);
const client: nomi.Client = nomi.Client.fromHome("/absolute/home", "app");
const closed: Promise<boolean> = client.close();
const report: compatibility.Support = compatibility.support({ framework: [[1, 0], [2, 0]] });
const usage: Record<string, unknown> = providers.usageCounts({ input_tokens: 1 });

// Arguments typed with the provider client's own parameter interface.
import Anthropic = require("@anthropic-ai/sdk");
import OpenAI = require("openai");
declare const anthropic: Anthropic.Anthropic;
declare const openai: OpenAI.OpenAI;
declare const messageParams: Anthropic.Anthropic.MessageCreateParamsNonStreaming;
declare const chatParams: OpenAI.OpenAI.Chat.ChatCompletionCreateParamsNonStreaming;
declare const responseParams: OpenAI.OpenAI.Responses.ResponseCreateParamsNonStreaming;
const message: Promise<Anthropic.Anthropic.Message> = observer.anthropic((args) => anthropic.messages.create(args), messageParams);
const completion: Promise<OpenAI.OpenAI.Chat.ChatCompletion> = observer.chatCompletions((args) => openai.chat.completions.create(args), chatParams, { client: openai });
const response: Promise<OpenAI.OpenAI.Responses.Response> = observer.responses((args) => openai.responses.create(args), responseParams, { client: openai });
void [value, closed, report, usage, message, completion, response];
