# Codex

Two ways to record Codex with nomi. Neither launches Codex or changes its settings,
prompts or output.

| You run Codex... | Use | What it reads |
|---|---|---|
| from your own code, as a `codex exec --json` subprocess | the Python SDK's `CodexEventObserver` | the JSON events your code already reads from stdout |
| yourself, in a terminal, in a project folder | `nomi attach codex` | the session files Codex keeps on disk |

Both were tested with Codex CLI 0.153.0. Other versions are recorded but not interpreted:
their records are kept and shown as unverified.

## From your own code: `CodexEventObserver`

Your code keeps spawning Codex and reading its output. Hand each decoded event to the
observer:

```python
from nomi import Client
from nomi.integrations.codex import CodexEventObserver

observer = CodexEventObserver(
    factory=lambda: Client.from_home("/absolute/private/nomi-home", "my-app",
                                     capture_content=False),
    invocation_id="unique-id-for-this-run",
    cli_version="0.153.0",          # what you run; not detected
    capture_content=False,
    application={"workflow_name": "my-workflow", "session": {
        "namespace": "my-app.workflow", "session_id": "workflow-42",
        "turn_id": "assignment-7:attempt-1"}},
    close_timeout=5,
)
# After each complete JSON line your reader decodes:
observer.observe_event(decoded_event, original_bytes=record_bytes)
# After your own cleanup, on every path:
observer.finish(exit_code=returncode, signal=observed_signal,
                cancelled=was_cancelled, timed_out=was_timed_out,
                reader_error=reader_failed)
observer.close(1)                   # optional, bounded wait
health = observer.diagnostics()
```

- Create the observer after spawning. The factory builds the client on the observer's
  own worker, away from your pipe reader; pass an existing client instead and you close
  it yourself.
- `invocation_id` must be unique per run (up to 256 characters); the run's trace ID is
  derived from it.
- Errors while observing never reach your code. `diagnostics()` tells loss in the
  observer apart from delivery problems in the client.
- `--ephemeral` and a temporary `CODEX_HOME` are fine here: nothing is read from disk.

What it records: turns, commands, file changes, MCP and tool calls with their results
and failures, assistant messages, and the reasoning summaries Codex prints. Codex's
token usage is a running total for the thread at the end of each turn; nomi keeps it as
reported and doesn't add it into other totals. The CLI's JSON output doesn't say which
messages are commentary, so they aren't labelled as such.

## Sessions you run yourself: `nomi attach codex`

```sh
nomi init
nomi attach codex --project /absolute/project/path
nomi attachments        # what's attached, and which sessions match
nomi start
```

Use Codex as usual in that project. `nomi doctor` shows discovery and collection; the
viewer and `nomi inspect` show the sessions. To stop observing, stop nomi and run
`nomi detach --id ATTACHMENT_ID`; what was recorded stays.

- Attaching gives consent to read **whole sessions, past and future**, whose working
  folder is the project folder. `--descendants` includes subfolders. Other worktrees
  need their own attachment.
- nomi finds sessions through Codex's own index (`state_5.sqlite` in `CODEX_HOME`, or
  `~/.codex`; `--codex-home` picks another). It opens that index read-only, reads the
  first line of each matching session file to confirm the folder, and reads nothing
  else in your Codex home: no credentials, no other sessions, no recursive scan.
- A session admitted once stays attached even if it later moves to another folder.
- `codex exec --ephemeral` writes no session file, so there is nothing to attach to.
- Stop nomi before `attach`, `detach` or `configure`.
- At most 8 attachments and 32 session files per nomi home. Records over 1 MiB, or a
  session over 64 MiB of captured data, stop that session's collection, not the others.

Tested with: Codex CLI 0.153.0 `exec --json`, including `exec resume` (which appends to
the same file), and the Codex Desktop 0.159.0 session format. The interactive CLI's
format was reviewed from source but not run. Compressed history and other versions are
kept but not interpreted.

What it records: messages, tool calls and their results, commands and their output,
file changes, turns, and token usage. A turn's outcome is a failure only when Codex wrote
one; a turn with no error recorded is shown as unspecified, not as success.

### Restarting and recovery

`nomi start` again after a normal stop rereads attached files from the start and drops
what it already has. After a crash or `kill -9`, keep the home and the session files as
they are and run `nomi start -recover`: it checks that the files still match what was
captured before reading on. If a file was replaced or truncated, nomi stops that session
and says so, instead of guessing. See [operating nomi](operating.md).

### A single file, without discovery

`nomi source-add -id NAME -path /absolute/rollout.jsonl` registers one session file
directly (stop nomi first). The low-level `nomi run -config`, `validate`, `status` and
`replay` commands work on explicit files too; `nomi` with no arguments lists them.
