# Operating nomi

Installing, running, restarting, recovering, backing up and removing nomi.
[Get started](getting-started.md) covers the first run.

## Install

The quickest way is the `install.sh` at the top of this repository. It picks the
download for your system, checks its checksum and installs:

```sh
sh install.sh                        # installs into ~/.local/bin
sh install.sh "$HOME/bin"            # or any absolute folder
```

Or by hand, from the release downloads:

```sh
shasum -a 256 -c SHA256SUMS --ignore-missing
tar -xzf nomi-<version>-darwin-arm64.tar.gz
cd nomi-<version>-darwin-arm64
./install.sh "$HOME/.local/bin"      # any absolute folder; the default is ~/.local/bin
```

On Linux use the `linux-amd64` or `linux-arm64` download, and `sha256sum -c` in place
of `shasum -a 256 -c`.

The archive's `install.sh` copies `nomi` and `nomi-receiver` into that folder and nothing else: no
`sudo`, no PATH or shell changes, no background service. The program needs no Go,
Python, checkout or system SQLite to run. The archive also holds:

| | |
|---|---|
| `nomi_sdk-<version>-py3-none-any.whl` | the Python SDK; install it into your agent's environment |
| `skills/` | `attach-nomi` and `debug-agent-with-nomi`, for your coding agent |
| `docs/` | these docs and the Python SDK reference |
| `LICENSE`, `NOTICE`, `LICENSING.md`, `sdk-LICENSE`, `licenses/`, `NOTICES.txt` | licences, including every bundled dependency's |
| `CONTENTS.sha256`, `BUILD.json` | checksums of every file, and what the build was made from |

macOS amd64 is the tested platform. `BUILD.json` in the archive says whether its Mac
programs are signed and notarized. Where they are not: the repository's `install.sh`
downloads with `curl`, which macOS does not quarantine, so the programs run; an
archive downloaded with a browser is quarantined, and macOS refuses to run its
programs until you allow them in System Settings, under Privacy & Security.

## The home

Everything nomi keeps is in one folder, `~/.nomi` unless you pass `-home
/absolute/folder` (every command takes it). Its parent must exist; nomi creates the folder
with mode 0700 and its files with 0600.

| | |
|---|---|
| `config.json` | what `init`, `configure`, `attach` and `source-add` set |
| `token` | the read credential (viewer, CLI, MCP, HTTP API) |
| `write-token` | the write credential (your agents, OpenTelemetry exporters) |
| `receipts/` | the receipt journal: every request the receiver accepted |
| `data/state.db` | the database the viewer, CLI and MCP tools read |
| `pricing.json` | optional: your own model prices ([get started](getting-started.md)) |

[What nomi stores](what-is-stored.md) has what can be in the journal and database, and
how to limit it.

## Configure

```sh
nomi init
nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320
```

- `init` creates the home and both credentials. Running it again keeps everything.
  `init -listen 127.0.0.1:PORT` moves the viewer and API off port 8765.
- `-mode sdk` runs the receiver for your agents; `-mode codex` only reads Codex session
  files ([Codex](codex.md)); `-mode both` does both.
- `-source` names where this home's data comes from. It can't be changed later; use
  another home for another destination.
- `-retention-days N`, `-max-database-gib N` and `-content record|omit`: see
  [what nomi stores](what-is-stored.md).

Stop nomi before `configure`, `attach`, `detach` or `source-add`; they are refused while
it runs.

### Agents that are not on 127.0.0.1 (opt-in)

By default the receiver listens on `127.0.0.1` and accepts a request only when its
`Host` header is exactly that address. Two settings, both off unless you name them,
widen this for agents in containers, on other machines, or behind a tunnel or proxy:

```sh
nomi configure -mode sdk -source my-agent -receiver-listen 127.0.0.1:4320 \
  -receiver-accept-host host.docker.internal:4320
nomi configure -mode sdk -source my-agent -receiver-listen 0.0.0.0:4320 \
  -receiver-listen-beyond-loopback -receiver-accept-host nomi:4320
```

- `-receiver-accept-host NAME[:PORT]` (repeatable, at most 8) lists extra `Host` values
  to accept: the name a container or a proxy uses, a compose service name, or
  `127.0.0.1:PORT` for a port forwarder or SSH `-L`/`-R` whose local port differs from
  the receiver's (the agent then sends `Host: 127.0.0.1:<forwarder port>`). `NAME` is a
  DNS name or a numeric IPv4 address. Without a port it matches only a `Host` with no
  port, which is how a proxy passes a public name on the default port. Use it with a
  `127.0.0.1` listen when your own TLS proxy or forwarder on this machine passes
  requests in.
- `-receiver-listen-beyond-loopback` lets `-receiver-listen` be another numeric IPv4
  address or `0.0.0.0`. Without it such an address is refused, as before. A wildcard
  listen accepts `Host: 127.0.0.1:PORT` and the listed hosts, never any `Host`.
- Requests that carry `Origin` are still refused, so browsers cannot send. The viewer,
  API, `serve` and `browser` stay on `127.0.0.1` only.
- Each `configure` with `-mode sdk` states the whole binding. Leaving these flags out
  turns them off. The listen may change between `127.0.0.1` and a beyond-loopback
  address on the same port. Changing the port or source still needs another home.
- An agent on this machine that reads the home (`from_home` / `fromHome`) sends to
  `http://127.0.0.1:PORT` for a wildcard listen. For a specific address it is refused
  and asks you to pass the endpoint explicitly.

What this exposes, and what `doctor` reports under `receiver.network_exposure` once
either setting is on: anyone who can reach the listen address, or whatever forwards to
it, can send requests and try write tokens. nomi does not terminate TLS, so the write
token travels as plain http on that network unless your own encrypting proxy or tunnel
is in front. Prefer a private network or an SSH tunnel. Put an encrypting proxy in front
on any network you do not control. An agent that reaches nomi through an SSH tunnel
sends to `http://127.0.0.1:PORT`, which looks like this machine; set
`<prefix>_REMOTE=1` in its environment (Python `remote=True`, TypeScript
`remote: true`) so its SDK uses the remote delivery timing. It needs no insecure
setting and prints nothing. Several agents closing at once can meet the receiver's
`429` (two request slots); the SDKs send a refused batch again inside close's wait,
and say what is still lost. [Where nomi runs](where-nomi-runs.md) has each case
(containers, another machine, SSH tunnels, several machines) with its commands and
what was tested.

A caller without the write token gets `401` (or `403` for an unaccepted `Host` or any
`Origin`) on every path and method, and then the connection closes. Nothing is
written before the token checks out. Refusals are counted, never logged, under
`rejected_since_start` in `doctor` (`*_requests_http_401`). A burst there that your
agents did not cause means someone is trying tokens. A 256-bit token cannot be
guessed this way, and there is no lockout, because a lockout would let a stranger
lock your agent out. The receiver holds at most 32 connections for everyone. Anyone
who can reach it directly can keep them all busy, and your agents then fail to
connect and keep their events to retry. Per-client limits belong in front of it.

What your proxy in front of the receiver should enforce:

- TLS only. Do not also serve plain http on the network.
- Forward only these five POST routes: `POST /v1/traces`, `POST /v1/logs`,
  `POST /inspector/v1/lifecycle`, `POST /inspector/v1/lifecycle/batch` and
  `POST /inspector/v1/check` (the connection check's route, added after the first
  four; it stores nothing and answers only "accepted"). Answer anything else at the
  proxy. `doctor` reads `/inspector/v1/status` on `127.0.0.1` and needs no proxy
  route.
- A request body limit of 32 MiB, the receiver's own limit for `/v1/traces` and
  `/v1/logs` (lifecycle requests stop at 1 MiB). Refuse `Content-Encoding`: the
  receiver does not decompress and answers `415`.
- Headers of at most 8 KiB, which is what the receiver reads.
- Buffer each request body before passing it on (nginx does this by default). The
  receiver allows 3 s for headers and 5 s for the whole request. A 32 MiB upload passed
  through at network speed needs about 55 Mbit/s to arrive in 5 s.
- Client timeouts of about 10 s for headers and body. Wait at least 15 s for the
  receiver's answer: it can take up to 10 s to write it.
- Per-client limits: about 8 connections per client address, and at most 16 upstream
  connections to the receiver in total, so the proxy never uses all 32.
- Send a `Host` the receiver accepts: its own `127.0.0.1:PORT`, or the public name
  listed with `-receiver-accept-host`. nginx's default (`$proxy_host`) is that address
  only for a direct `proxy_pass http://127.0.0.1:PORT`; behind an `upstream` block it
  is the block's name, and the receiver answers `403`, so set `proxy_set_header Host`
  explicitly. Do not add `Origin`. The receiver reads no `X-Forwarded-*`
  header, so sending them changes nothing.
- No caching. Do not log the `Authorization` header.
- Optionally, an address allow-list or client certificates (mTLS).

### Checking an agent's connection

On the agent's machine, with the agent's own environment, run the SDK's connection
check: `python -m nomi.check` (Python) or `npx nomi-check` (Node), `--prefix` for
another setting prefix, `--json` for one JSON object. It sends a few requests to
`POST /inspector/v1/check` through the agent's own client (its TLS checks, CA setting,
timeouts and connection reuse) and prints facts: whether nomi was reached, whether the
token was accepted, whether the certificate was trusted, round-trip times, the timing
values the endpoint gets, and whether durable delivery is on and its folder usable. It
stores nothing and never prints the token. Exit code 0 means an event would be
accepted. Through a proxy, the proxy must forward the check's route (above); otherwise
the check reports `404`. [Where nomi runs](where-nomi-runs.md#check-the-connection)
shows its output.

### Reading nomi from another machine

The viewer, its API and the MCP server stay on `127.0.0.1` of the machine nomi runs
on. From another machine, use SSH (tested with a forwarder and a pipe standing in for
ssh; ssh itself was not run):

```sh
# The viewer and API. Forward the SAME port number: the viewer answers only its own
# address (http://127.0.0.1:<viewer port>), so a browser on another local port gets
# 403 host_rejected.
ssh -N -L 8765:127.0.0.1:8765 nomi-host
# Then, on this machine, with the home's read token (the file `token` in the home):
NOMI_TOKEN="$(ssh nomi-host cat /home/me/.nomi/token)" nomi browser -url http://127.0.0.1:8765

# The MCP server: run it there, over the SSH connection's stdin and stdout.
ssh nomi-host nomi mcp -home /home/me/.nomi
# The CLI the same way.
ssh nomi-host nomi runs -home /home/me/.nomi
ssh nomi-host nomi explain -home /home/me/.nomi -trace TRACE_ID
```

Use `127.0.0.1`, not `localhost`, in the browser: the viewer compares the `Host` header
exactly. If port 8765 is taken on your machine, free it rather than forwarding another
port; the viewer has no setting to accept another `Host`. A browser session cookie is
named after the viewer's address, so a forwarded viewer and a local home on the same
port number share one cookie name.

### Agents whose clock differs from nomi's

A run's start, its steps' times and the `since`/`until` window of `runs`, `failures`
and the other run lists are the agent's own clock (the times its SDK recorded).
`producers` (last heard from, and its window), the downtime record and the receipts
are nomi's clock. So, for an agent whose clock is set apart from nomi's:

- runs are ordered and filtered by the agent's time, and retention removes them by
  it: a run from a clock 2 h ahead lists above runs that began after it and falls
  outside a window that covers when it really ran;
- `explain` says when a run's recorded start is later than when nomi first received
  it (the agent's clock is ahead by at least that). A clock that is behind cannot be
  told from delivery delay, so nothing is said;
- a run's match to a time nomi was not receiving uses when nomi first received it,
  so it does not depend on the agent's clock;
- when the agent's clock is set back during a step, the step is timed by the duration
  the SDK measured on its monotonic clock (its end is its start plus that duration)
  and `explain` says so;
- when a step's wall-clock interval is longer than the SDK's monotonic duration, the
  clock moved forward or the machine slept (on macOS the monotonic clock stops during
  sleep, so the two cannot be told apart). The wall-clock duration is kept, and
  `explain` adds `active_ms`, the monotonic duration;
- starts read after a clock change are on the changed clock, so steps may be out of
  order; an offset that falls outside the run is unknown.

Keep agent machines on NTP.

## Run

```sh
nomi start
```

`start` runs in the foreground: receiver, importer, viewer and API together. Stop it
with Ctrl-C or SIGTERM; it stops accepting, imports what the receiver has stored, and
exits. If one part fails, the whole of `start` stops, and says which part.

In another terminal:

```sh
nomi doctor      # receiver, imports, database, disk and Codex collection, each separately
nomi browser -home "$HOME/.nomi"
nomi inspect -resource /api/v1/status
```

`doctor` and `inspect` never print a credential. `inspect` returns whatever API resource
you ask for, which can include recorded content. The read commands (`runs`, `failures`,
`explain`, `step`, `compare`, `work-items`, `versions`, `by-model`, `by-step`, `by-day`,
`producers`, `agents`) and
`nomi mcp` need `start` running.

To run nomi on a server where your agent runs, start it there and point your coding
agent's MCP command at it over SSH ([get started](getting-started.md)). For agents and
nomi on different machines or in containers, see [where nomi runs](where-nomi-runs.md).

## Restart and recovery

A normal restart is `nomi start` again. Nothing is lost while nomi is down: the Python
SDK reports how many events it couldn't deliver, or keeps them on disk if you turned on
durable delivery (`MYAGENT_NOMI_SPOOL_DIR`). The TypeScript SDK does the same, and with
durable delivery on says in one line how many events it kept on disk for the next start.

### Durability

The receiver answers a request once it is written to its journal (`batched`, the
default): the bytes are in the OS, so a nomi crash or `kill -9` loses nothing nomi
answered. It syncs the journal to disk in the background, at most every 100 ms. A
power loss or OS crash can therefore lose up to the last batch interval (about 100 ms)
of events nomi had already answered. For a long-lived collector that must not lose an
answered event to a power cut, sync before each answer instead:

```sh
nomi configure -durability sync_each_request
```

Either SDK's durable delivery (`MYAGENT_NOMI_SPOOL_DIR`) is not affected by the mode: it
asks nomi to sync before each answer, and keeps its own copy until nomi says the events
are on disk.

It applies on the next start (`configure` is refused while nomi runs); `-durability
batched` goes back. A home made before this setting has none in `config.json` and runs
batched from its next start. Under heavy disk syncing by other processes,
`sync_each_request` answers in hundreds of milliseconds, longer than an SDK's close
waits (0.25 s; 1.0 s for a remote endpoint) or Claude Code's exporters wait (500 ms), so the last events of a process
can go undelivered; they are counted and said, never silent. `nomi doctor` shows the
mode and batch interval (`receiver.durability`) and `unsynced_bytes`; a failed
background sync is logged by the receiver, and it then refuses writes (503) until
restarted.

After a crash, `kill -9` or a power cut:

1. Keep the whole home as it is. Don't edit or delete anything in it.
2. Run `nomi doctor` and make sure no other `nomi start` is running.
3. Run `nomi start -recover`. After an interrupted run, `start` refuses to run without
   it. It checks retained Codex captures against their session files before reading on.
   If the receiver's last journal write was cut off, or (after a power cut in
   `batched` mode) the part not yet synced is torn, `start` says so; add
   `-recover-receipt-tail` to keep that tail in a `partial-*.bin` file and repair the
   journal. Only what was synced and published is trusted without that check.
4. If Codex session files were attached and one of them was replaced or truncated, nomi
   stops that session and says so. Restore the original file if you can, or attach it in
   a new home; never point an old session at a different file.

If the database is missing or an unsupported version, `start` refuses to run rather
than create or change one. Restore the home from a backup. `nomi db-status -db
"$HOME/.nomi/data/state.db"` says what it found.

A run whose summary failed to build shows as failed in `doctor`. With nomi stopped:

```sh
nomi db-status -db "$HOME/.nomi/data/state.db"
nomi db-rebuild -db "$HOME/.nomi/data/state.db" -source my-agent
```

Nothing is ever repaired or deleted automatically.

## Credentials

Both credentials are 256 random bits in private files. Anyone who can read your home
folder as your user can read them; nomi does not protect against that user.

```sh
nomi rotate-token -kind read      # viewer, CLI, MCP, HTTP API
nomi rotate-token -kind write     # your agents
```

Rotate with nomi stopped, then start it again. Rotating ends every viewer session and
paging cursor. After rotating the write token, agents must read the new file; a durable
SDK client that still has events on disk needs `rotate_token=True` (TypeScript: `rotateToken: true`; see each SDK's
README). Events on disk are plain text; neither token encrypts them.

## Upgrade

1. Stop nomi and anything else using the home.
2. Back up the whole home, not just the database file:

   ```sh
   umask 077
   cp -Rp "$HOME/.nomi" /absolute/private/backup-folder
   ```

3. Check the new program: `nomi version`, and `nomi db-status -db
   "$HOME/.nomi/data/state.db"`.
4. Install it with `install.sh` into the same folder. It replaces both programs in one
   step.
5. If `db-status` says the database is an older schema, run `nomi db-init -db
   "$HOME/.nomi/data/state.db"` once. `start` and the API never change the schema on
   their own. A downgrade after that isn't supported; keep the backup.
6. `nomi start`.

## Delete data and uninstall

- `nomi clear-data -confirm` (nomi stopped) deletes every run, receipt and the
  database, and keeps the configuration and credentials.
- To uninstall, stop nomi and delete `nomi` and `nomi-receiver` from the folder you
  installed them to. The home stays; delete it yourself if you want everything gone.
