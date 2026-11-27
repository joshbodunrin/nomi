# Example TLS proxies in front of the receiver

nomi does not terminate TLS. When agents send from another machine, or from
containers over a network you do not control, put your own encrypting proxy in front
of the receiver. These two files follow the checklist in
[operating](../../operating.md) ("What your proxy in front of the receiver should
enforce"):

- [Caddyfile](Caddyfile): Caddy 2. Settings come from its environment (`NOMI_SITE`,
  `NOMI_TLS`, `NOMI_UPSTREAM`, `NOMI_UPSTREAM_HOST`).
- [nginx.conf](nginx.conf): a whole `nginx.conf`. Replace its `${NOMI_*}`
  placeholders.

Both were run on 2026-11-25 with the official `caddy:2` and `nginx:alpine` images, in
front of a receiver in a container (`-receiver-listen 0.0.0.0:5611
-receiver-listen-beyond-loopback -receiver-accept-host nomi:5611`), and checked with
curl from the same Mac over Docker's virtual network (not a real network).

## What was checked

| Checklist item | Caddy | nginx |
|---|---|---|
| TLS only: plain http to the TLS port | 400, nothing served | 400, nothing served |
| Only the forwarded POST routes: `GET /inspector/v1/status`, `POST /api/v1/runs` | 404 at the proxy | 404 at the proxy |
| `GET /v1/traces` | 404 at the proxy | 403 at the proxy (`limit_except`) |
| `POST /inspector/v1/lifecycle` reaches the receiver | yes (the receiver's 400 for an empty body) | yes (same) |
| 33 MiB body | 413 at the proxy | 413 at the proxy |
| `Content-Encoding: gzip` | 415 at the proxy | 415 at the proxy |
| 9000-byte header, HTTP/1.1 | **passed** (Go allows 4 KiB over its limit; the receiver also accepted it) | 400 at the proxy |
| 13000-byte header, HTTP/1.1 | 431 at the proxy | 400 at the proxy |
| 9000-byte header, HTTP/2 | stream reset by the proxy | 400 at the proxy |
| An answer passes through: valid token | 200 from the receiver | 200 from the receiver |
| An answer passes through: wrong token | 401 from the receiver | 401 from the receiver |
| The receiver sees an accepted Host | yes (200; Host rewritten to `nomi:5611`) | yes (200; Host set to `nomi:5611`) |
| `Origin` not added, browser requests still refused | 403 from the receiver | 403 from the receiver |
| Authorization not logged | access log shows `"Authorization":["REDACTED"]`; the token is not in the log | the log format has no Authorization; the token is not in the log |
| Per-client connection limit (12 slow uploads from one address) | **none**: all 12 reached the receiver (stock Caddy has no such limit) | 8 passed, 4 got 503 at the proxy |
| Buffering, timeouts, upstream cap of 16, no caching | set in the file; not exercised | set in the file; not exercised |

Notes from the run:

- nginx: behind an `upstream` block, the default `Host` (`$proxy_host`) is the block's
  name (`nomi_receiver`), and the receiver answers 403. That was checked. The file
  therefore sets `proxy_set_header Host` explicitly.
- Clients reaching a published container port from the Mac arrive at the proxy from
  the Docker bridge gateway address (172.x.0.1), so a per-client limit sees all of
  them as one client.
- The 429s in the connection-limit check came from the receiver, not the proxy.

## The connection check's route (2026-11-26)

Both files now forward five POST routes: the four write routes and
`POST /inspector/v1/check`, which the SDKs' connection check (`python -m nomi.check`,
`npx nomi-check`) uses and which stores nothing. Run on 2026-11-26 with the same images
on the same Mac, the proxy in a container and the receiver on the host's `127.0.0.1`
(reached as `host.docker.internal`, `Host` set to the receiver's own address):

| | Caddy (`tls internal`) | nginx (a test CA made with openssl) |
|---|---|---|
| Python check, CA given (`SSL_CERT_FILE`) | exit 0: reached, token accepted, certificate trusted | not trusted: Python 3.13 refused the first test certificate ("Missing Authority Key Identifier"); a second one was not served (a stale mount, not investigated). Not shown trusted |
| Node check, CA given (`NODE_EXTRA_CA_CERTS`) | exit 0 | exit 0 |
| Wrong token (Python) | `401` from the receiver, token rejected | not run |
| No CA given (Node) | not run | not trusted, `untrusted_issuer` |
| The earlier four-route Caddyfile | `404` at the proxy; the check says "nothing answers /inspector/v1/check here" | not run |
| The token in the proxy's log | absent | absent |
| Stored by the receiver | nothing (`-inspect`: no operations) | nothing |

