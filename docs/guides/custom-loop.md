# Custom Loop

For an agent that calls a model provider's API itself. You mark the places your loop
already has, once each: the unit of work, each model call and each tool call.

## What is recorded

- Model calls through the helpers: the model, tokens, the output cap you asked for, and
  the prompt and reply. Helpers exist for Anthropic, OpenAI Responses, Chat Completions
  and any OpenAI-compatible endpoint; `model_call()` covers anything else.
- Tool calls: arguments, result, duration, errors, and each attempt of one action.
- The file, function and line of each step, and the commit that ran.
- What your code declares: decisions, issues it caught, and side effects.

Not recorded: anything that doesn't pass through a helper, retries inside the provider's
client library, and reasoning the model keeps hidden. Reasoning text a provider returns
is recorded apart from the reply: pass it to `finish(reasoning=)`, and the Chat
Completions helper keeps a `reasoning` or `reasoning_content` field.

## Add it

```python
from nomi import Observer

observer = Observer.from_env("my-agent", project="my-repo", agent="my-agent")

with observer.observe("handle_ticket", workflow="support", group=ticket.id):
    reply = observer.anthropic(client.messages.create, request)   # or responses(), chat_completions()
    with observer.tool("issue_refund", {"order": order_id}, action_id=f"refund:{order_id}") as call:
        call.result(payments.refund(order_id))
        call.effect("committed", f"payments:{order_id}")
    observer.decision("refund_issued", "damaged on arrival")
```

Example: [examples/custom-loop](../../examples/custom-loop/).
Full guide: https://runnomi.com/guides/custom-loop/
