# Where the agent and nomi run

The settings for each place. The guide for users is `docs/where-nomi-runs.md`. `{prefix}` is the application's prefix
(`NOMI` by default). `PORT` is the home's receiver port: `sdk.listen` in the home's
`config.json` (`<home>/config.json`), which is what `nomi configure -receiver-listen`
was given. `nomi doctor` does not print it. The agent's settings go where the application reads its environment;
the home line (`nomi configure -mode sdk -source <its source> ...`) needs nomi stopped
(it is refused while nomi runs) and applies to every agent in that home: run it only
when nomi is on this machine, otherwise give it to the user.

In every place the agent also needs `{prefix}_ENABLED=1` and `{prefix}_TOKEN_FILE` =
the path of a private (0600) copy of the home's `write-token` on the agent's machine,
or mounted read-only into its container. Never read, print or copy the token's value;
give the user the line (`umask 077; ssh nomi-host cat .nomi/write-token > <path>`, or a
read-only mount).

| Place | Agent's `{prefix}_ENDPOINT` | `{prefix}_REMOTE` | Home line | CA variable |
|---|---|---|---|---|
| Same machine | `http://127.0.0.1:PORT` | not set | none | none |
| Through an SSH tunnel (`ssh -N -L PORT:127.0.0.1:PORT nomi-host` from the agent's machine, or `ssh -N -R PORT:127.0.0.1:PORT agent-host` from nomi's) | `http://127.0.0.1:<agent's local port>` | `1` | none if both ends use the same port; else `-receiver-listen 127.0.0.1:PORT -receiver-accept-host 127.0.0.1:<agent's local port>` | none: loopback needs no insecure setting |
| Agent in a container, nomi on the host (Docker Desktop) | `https://<proxy name>:<port>` through a TLS proxy container; or `http://host.docker.internal:PORT` only with the insecure setting | `1` | `-receiver-listen 127.0.0.1:PORT -receiver-accept-host host.docker.internal:PORT` | the proxy's CA |
| Another machine of theirs, through their TLS proxy | `https://<name>[:port]` | `1` | `-receiver-listen 127.0.0.1:PORT -receiver-accept-host <the Host the proxy sends>` (none if it sends `127.0.0.1:PORT`) | a private CA's; none for a public CA |
| nomi in a container beside the agent | `https://<proxy name>:<port>` through a TLS proxy container, or `http://nomi:PORT` only with the insecure setting | `1` | inside the container, on a user-defined network, no host port published: `-receiver-listen 0.0.0.0:PORT -receiver-listen-beyond-loopback -receiver-accept-host nomi:PORT` | the proxy's CA |

`{prefix}_REMOTE=1` (`remote=True`, `remote: true`) changes delivery timing only: a
loopback endpoint such as a tunnel's gets the remote timing; https and insecure http
off loopback get it anyway. It prints nothing and needs no insecure setting.

CA variables, only for a certificate from a private CA, named to the user when the
check reports `certificate: not_trusted`:

- Python: `SSL_CERT_FILE` = a file holding the system's roots **and** the CA. Python
  reads it in place of the system bundle, so the CA alone breaks every other https
  call the application makes.
- Node: `NODE_EXTRA_CA_CERTS` = the CA alone; Node adds it to its built-in roots.
- A framework's own Python OTLP exporter (Pydantic AI, Google ADK), also when
  nomi's one call set it up: `OTEL_EXPORTER_OTLP_CERTIFICATE` = the CA. It does not
  read `SSL_CERT_FILE`.

Each must be in the environment the process starts with: Node reads
`NODE_EXTRA_CA_CERTS` at start, so a `.env` the application loads is too late. Give the
check command for the user to rerun once it is set. The proxy and its certificate are
the user's: never ask for the CA, its path or the certificate. Certificate checks
cannot be switched off; never generate, install or work around a certificate.

## Rules

- **No same-machine fallback.** When the repository shows the agent runs elsewhere and
  the address is not known, write no endpoint and say what is missing.
- **Least exposure first.** Prefer, in order: the same machine; an SSH tunnel; for an
  agent in a container, `host.docker.internal` with the receiver left on
  `127.0.0.1`; a TLS proxy on nomi's machine with the receiver left on `127.0.0.1`.
  Suggest `-receiver-listen-beyond-loopback` only for nomi in a container beside the
  agent (where `0.0.0.0` is inside the container), never when a tunnel, a proxy on
  nomi's machine or `host.docker.internal` will do.
- **Insecure http needs the user's yes.** Plain http to anything but `127.x.x.x` or
  `[::1]` needs `{prefix}_ALLOW_INSECURE_HTTP=1` (`allow_insecure_http=True`,
  `allowInsecureHttp: true`). Never set it, write it into a file or suggest it as the
  thing to do without first saying, in words, that the write token will then be sent
  unencrypted to that address, and that anyone who can read that network can take
  the token and write runs as any agent; offer the https or tunnel alternative; and
  get the user's explicit yes. Without the yes, give the https or tunnel settings.
- **Docker Desktop only** for `host.docker.internal` reaching the host's `127.0.0.1`.
  On Linux Docker it reaches the bridge address, not `127.0.0.1`: say so, and offer a
  tunnel or nomi in a container instead. Not tested there.
- **Several machines, one token.** Agents on several machines share the home's write
  token and source; same-named producers on two machines can't be told apart, and
  anyone holding the token can write as any agent. Say it once, in the hand-off.
- **Places nomi does not support:** serverless and edge functions, CI runners run by
  someone else, sandboxes with no outgoing connections. Say so and attach the code
  without connection settings: a process that ends right after its reply loses its
  last events, and durable delivery needs a disk that outlives the process.
- **The check here is not the check there.** The skill's connection check runs on this
  machine; an address that only resolves where the agent runs (a container name,
  `host.docker.internal`, a tunnel not yet open) or a token path on another machine
  shows up in its lines. Report them as printed, and give the user the same check
  (`python -m nomi.check` or `npx nomi-check`) to run where the agent is deployed.
- **Over a network, the end of a run can be lost**, and it is counted and said. With
  the remote timing, close waits up to 1.0 s (at most 2.0 s for a 1 MB batch), the
  request timeout is 2.0 s, and one connection is kept. Through a delay proxy on one
  computer, https runs arrived whole at 80 ms one way in both SDKs, and at 200 ms
  except TypeScript (its last few events lost, and said). A tunnel without
  `{prefix}_REMOTE` keeps the loopback timing and lost the end of every run at 80 ms;
  with it, a tunnel gets the remote values and was whole at 20, 80 and 200 ms and
  through a 1 s reset (160/160). Three agents at once were whole (30/30); close sends a
  batch refused with `429` again inside its wait, and with five processes closing
  together 0–5 of 150 still lost a batch, said. A drop of a second during a run loses the
  events in flight, said in one `nomi:` line; Python's durable delivery
  (`{prefix}_SPOOL_DIR` with `{prefix}_SOURCE`) kept them all in that measurement,
  delivered before the process ended (its close waits up to its timeout). TypeScript's
  kept them all too (nothing lost), but its close waits no longer than without a spool:
  through a tunnel with `{prefix}_REMOTE=1` a 1 s reset was whole by the end of every run
  (20/20) and a 1 s black hole left most events on disk (one `nomi:` line), sent when the
  next process with that spool started (20/20 then); without the setting both left them
  on disk. Claude Code's own exporters
  keep their 500 ms shutdown wait (fits about 120 ms one way over http, 80 ms over
  https).
- Nothing here was run across a real network or with ssh itself; say so when you
  give settings for another machine or a tunnel.
