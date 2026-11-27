// The fixture model's answers for the parity scenario, one per model request, in
// the order both scenario files make them.
export const STEPS = [
  { calls: [["lookup_order", { order_id: "A-1" }]] }, // nested: first Anthropic call
  { text: "A-1 was delivered." }, // nested: second Anthropic call
  { status: 500 }, // errors: the provider fails
  { text: "chat reply" }, // models: chat completions
  { text: "streamed" }, // models: chat completions, streamed
  { text: "responses reply" }, // models: responses
  { text: "anthropic streamed" }, // models: Anthropic, streamed
  { text: "cut off here", stop: "max_tokens" }, // models: Anthropic, at the cap
];
