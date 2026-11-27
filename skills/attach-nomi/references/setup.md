# Shared instrumentation and verification contract

1. Identify the executable/environment, runtime ownership, shared assignment/model/
tool/outcome boundaries, and existing retry/recovery decisions. Record dependency
versions and support evidence. Preserve lockfiles and application behavior.
2. Locate the application-supplied nomi client or existing factory. Reuse it.
If absent, add a minimal optional injection point consistent with the application's
style. The caller owns construction, destination, credentials, lifetime and shutdown.
Do not require receiver setup to instrument the code. Where a framework sends its own
telemetry (the Claude Agent SDK, Pydantic AI, Google ADK, the Vercel AI SDK), the
route's one SDK call points that telemetry at the observer's nomi: add the call and
set nothing else. Never leave the user a launch line or a variable to set by hand on
those routes, and never write the token anywhere: the SDK reads the token file at
startup.
3. Attach supported framework hooks or shared manual observations. Choose the current
SDK's appropriate helper rather than blindly wrapping every function. Avoid duplicate
spans, per-tool business-code edits and a second agent execution path. Preserve
return values, exceptions, cancellation and the application's own retries.
4. Preserve configured delivery/content policy. Do not silently enable durable mode.
Use the default content profile and say what it records (see the declarations in SKILL.md). Document client lifetime constraints (after process spawn,
not inherited across fork, bounded worker reuse), without changing service startup.
Declare only explicit application facts and safe bounded metadata. Keep validation
or observer failures from changing application results, including failures before
entering a context manager (in TypeScript, before the scope's body is called). Do not catch application errors as telemetry failures.
5. Run the application's existing test suite and type check before and after; write
no new tests or probe scripts, in the repository or anywhere else. An application
with neither gets neither: check only that each edited file still parses
(`python -m py_compile <file>`, `node --check <file>`, or the project's own build
when it has one), which runs none of its code, and say in the report that there was
no suite or type check and the edited code was not run. Never run the
application's entry points or any of its code outside that suite, against any
receiver, fake or real. The connection check (SKILL.md, "Where the agent and nomi
run") is the only delivery check. Never provision homes, services, tunnels or
credentials here.
6. Provide code changes, caller/client requirements, disable instructions and a
coverage table. Report as verified only the unchanged suite and type check and the
connection check's facts; what the instrumentation records is not verified until the
user's first real run. No paid model calls or replay of application work.

A missing receiver is not an instrumentation blocker. A missing language SDK or
unsupported framework hook is a real compatibility gap: describe the minimal gap
without inventing APIs, migrating frameworks or silently downgrading dependencies.

For custom integrations, prefer `Observer.from_env` (TypeScript: `Observer.fromEnv`)
and lazy callbacks; for
Codex streams prefer `CodexObservation`. Keep only configuration, initialization,
shutdown and authoritative declarations in existing execution files. Never generate
an application telemetry/exporter/decorator module. Missing capabilities belong in
nomi. Do not join the Codex observer on the application's completion path.
