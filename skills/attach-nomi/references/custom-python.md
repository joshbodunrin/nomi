# Custom Python runtimes: owned observers

For a TypeScript or JavaScript application, read
[custom TypeScript runtimes](custom-typescript.md) instead.

The SDK supplies `Observer.from_env` and provider-neutral helpers. The existing service owner creates it after
process creation and injects it through existing runtime/request objects. No new
application instrumentation module or context subsystem is needed.

```python
from nomi import Observer
# Reads APP_NOMI_ENABLED / _ENDPOINT / _TOKEN_FILE (or the systemd credential
# "nomi-write-token") and _PROFILE. Always returns a usable observer.
observer = Observer.from_env("my-app", project="my-repo", agent="my-app", prefix="APP_NOMI", expected=(Wait,))
result = run_existing_runtime(observer)
```

If the package itself may be absent, catch its import once at startup and pass a
plain `Observer()` (disabled) instead. There is no SDK global default. Inherited
observers refuse observation after fork; the child owner must initialize a fresh one.

```python
# Any agent shape: a ticket, a pull request, a conversation, a pipeline job.
with observer.observe("handle_ticket", lambda: safe_ticket_facts(),
                      workflow="support", group=ticket_id, step="resolve"):
    reply = observer.anthropic(client.messages.create, existing_arguments)
    # or observer.responses(...), observer.chat_completions(..., provider="..."),
    # (each also takes client.<...>.with_raw_response.create when the app reads response headers),
    # or `with observer.model_call(model, provider=..., input=..., max_output_tokens=cap) as call: ...; call.finish(text, usage=...)`
    with observer.tool("issue_refund", tool_arguments, action_id=f"refund:{order}", attempt=str(n)) as call:
        result = existing_tool_call()
        call.result(result)
        call.effect("committed", f"payments:{result.id}")
    observer.decision("validator_rejected_draft", reason_text, kind="issue")

# Between units of work, when the loop decides to wait on purpose:
observer.idle("rate_limited", until=resume_at)
```

`workflow`, `group` and `step` are kept outside any metadata filter; scopes sharing a
group appear together under Sessions, and `step` titles the run. Model helpers record
model, usage, prompt and reply (content policy and redaction apply); use `model_call`
for any other client, streaming or async code. `tool` records arguments and result,
and its `action_id` / `attempt` / `effect` / `reused` facts are what let nomi tell
retries from new actions and committed effects from unknown ones. `decision(outcome,
reason, kind=)` keeps a short outcome on the scope and records the reason as an
explanation; `kind="issue"` marks a problem the agent caught itself. Exceptions listed
in `expected` end the scope as deferred, not failed, and are re-raised unchanged.
Model helpers also record the requested output cap (`max_output_tokens` for
`model_call`); without one it is unknown, not zero. `idle(reason, until=)` declares
that the process is waiting on purpose, outside any run: call it when a wait begins
and again while it lasts; nomi shows it beside when it last heard from the
process, and reports unknown when nothing was declared.

Construction belongs **inside** the telemetry-only lambda. Never put execution in
that callback. The body runs once, its result and exception identity are preserved,
and telemetry errors never cause body replay. `declarations`, `on_error` and
`on_finish` are guarded callbacks for application facts. `find(scope_key)` selects
an explicit ancestor of the same instance/task; `update` and `declare` are guarded.
A metadata filter can enforce the caller's explicit allowlist; dropped keys are
listed on the scope (`filtered_metadata_keys`) and counted in `diagnostics()`. This is
not automatic secret detection. Do not read receipts/artifacts or infer success to fill metadata.

Responses support: synchronous non-streaming `create(**arguments)` with ordinary
response attributes. Maps exact reported model, response ID, status, input/output/
total usage and cached/reasoning subsets. With content capture on (the `dev`
profile), instructions, input and reply text are attached, bounded and redacted. No
sum inference, stream iteration, retry or async qualification.

For shape, read (don't run) `sdk/python/examples/owned_runtime.py` (ownership,
assignment/tool boundaries, a model fixture, application outcome, disabled
initialization, failed observation) and `examples/custom_runtime.py`.

For CLI streams, use `CodexObservation.optional(configuration_callback)` from
`nomi.integrations.codex`. Configuration supplies existing home/source,
CLI version, application identity, content policy, delivery and optional spool root.
Feed the already-parsed events with original bytes. Call `finish` with the existing
owner's exit/cancellation facts; **do not join** on return/cancellation. SDK creates
an isolated per-invocation durable spool only when configured; pending evidence is
never silently rebound or recovered. This is an observer, not a subprocess runner.

Framework hooks, custom API boundaries, and CLI event streams are distinct routes.
A missing receiver is not a code-instrumentation blocker.
