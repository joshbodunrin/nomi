"""The SDK endpoint rule: which receiver URLs a client accepts.

- `https://HOST[:PORT]` for any host name or IP address (port 443 by default).
- `http://127.x.x.x:PORT` and `http://[::1]:PORT` (numeric loopback, explicit port),
  exactly as before.
- `http://` to any other host only with `allow_insecure_http=True`, because the write
  token then crosses a network unencrypted; the client says so once on stderr.

No user name, query or fragment; the path is empty or `/`. The TypeScript SDK's
`src/endpoint.ts` applies the same rule, and the wire-parity test proves the two agree
case by case (sdk/typescript/test/parity.test.mjs, "the endpoint rule").

`delivery_kind` says which delivery timing an endpoint gets: "remote" for https, for
plain http off numeric loopback, and for any endpoint when the person says nomi is on
another machine (`remote=True`, `{prefix}_REMOTE=1`, for a tunnel such as `ssh -L`
whose local end is loopback); "loopback" otherwise.
"""

import ipaddress
import re
from typing import NamedTuple
from urllib.parse import urlsplit

REFUSED = (
    "nomi endpoint must be https://HOST[:PORT], or http://127.x.x.x:PORT or "
    "http://[::1]:PORT on this machine; plain http to another host sends the write "
    "token unencrypted and is refused unless allow_insecure_http=True "
    "(NOMI_ALLOW_INSECURE_HTTP=1 for Observer.from_env)"
)

_FORM = re.compile(r"(https?)://(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9_.-]+)(?::([0-9]{1,5}))?/?")
_LABEL = re.compile(r"[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?")
_QUAD = re.compile(r"(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])(?:\.(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])){3}")


class Endpoint(NamedTuple):
    scheme: str
    # The host without brackets, lower case.
    host: str
    port: int
    # Plain http to a host that is not numeric loopback (allow_insecure_http).
    insecure: bool

    @property
    def remote(self):
        """https (to any host) or plain http off loopback: the endpoint kind that gets
        the remote delivery timing (client.REMOTE_*). Loopback http keeps the local
        timing, unchanged."""
        return self.scheme == "https" or self.insecure

    @property
    def authority(self):
        """host:port as written in a URL (IPv6 in brackets)."""
        host = f"[{self.host}]" if ":" in self.host else self.host
        return f"{host}:{self.port}"

    @property
    def spool_identity(self):
        """The durable spool's binding: for http byte-identical to the form spools
        always used (`http://HOST:PORT`, IPv6 unbracketed), for https with its scheme
        and the host as written in a URL."""
        if self.scheme == "http":
            return f"http://{self.host}:{self.port}"
        return f"https://{self.authority}"

    def warning(self):
        """The one stderr line a client says at construction, or None."""
        if not self.insecure:
            return None
        return (f"nomi: the write token is sent unencrypted to http://{self.authority} "
                "(insecure http allowed)")


def _loopback_before(endpoint):
    """The rule the SDK always applied, kept exactly so a loopback endpoint that was
    accepted still is, read the same way."""
    try:
        u = urlsplit(endpoint)
        if (
            u.scheme == "http"
            and u.hostname
            and ipaddress.ip_address(u.hostname).is_loopback
            and u.port
            and u.path in ("", "/")
            and not u.query
            and not u.fragment
            and not u.username
        ):
            return Endpoint("http", u.hostname, u.port, False)
    except (ValueError, TypeError):
        pass
    return None


def _host(text):
    """The host, lower case and without brackets, or None when it is not a valid
    IPv6 address in brackets, IPv4 address or DNS-style name."""
    text = text.lower()
    if text.startswith("["):
        # IPv6 in its canonical form (RFC 5952), as a URL parser writes it.
        try:
            return str(ipaddress.IPv6Address(text[1:-1]))
        except ValueError:
            return None
    if _QUAD.fullmatch(text):
        return text
    labels = text.split(".")
    if len(text) > 253 or not all(_LABEL.fullmatch(label) for label in labels):
        return None
    # A name whose last label is a number reads as an IPv4 address elsewhere
    # (127.1, 0x7f.1): refused rather than guessed.
    if labels[-1].isdigit():
        return None
    return text


def _is_loopback(host):
    if _QUAD.fullmatch(host):
        return host.startswith("127.")
    if ":" in host:
        return ipaddress.IPv6Address(host) == ipaddress.IPv6Address("::1")
    return False


def parse(endpoint, allow_insecure_http=False):
    """The accepted endpoint, or ValueError(REFUSED)."""
    if not isinstance(endpoint, str):
        raise ValueError(REFUSED)
    before = _loopback_before(endpoint)
    if before is not None:
        return before
    m = _FORM.fullmatch(endpoint)
    host = _host(m.group(2)) if m else None
    if host is None:
        raise ValueError(REFUSED)
    scheme, port = m.group(1), m.group(3)
    if port is None and scheme == "https":
        port = 443
    elif port is None:
        raise ValueError(REFUSED)
    port = int(port)
    if not 1 <= port <= 65535:
        raise ValueError(REFUSED)
    if scheme == "https":
        return Endpoint("https", host, port, False)
    if _is_loopback(host):
        return Endpoint("http", host, port, False)
    if allow_insecure_http is not True:
        raise ValueError(REFUSED)
    return Endpoint("http", host, port, True)


def delivery_kind(endpoint, *, remote=False, allow_insecure_http=False):
    """"loopback" or "remote": the delivery timing `endpoint` gets (client.REMOTE_*
    for "remote"). `endpoint` is a URL (read by the endpoint rule, so a refused one
    raises ValueError(REFUSED)) or an Endpoint. `remote=True` (only True) says nomi is
    on another machine behind a loopback address, such as an SSH tunnel: it changes
    the timing only, prints nothing and needs no insecure setting. https, and plain
    http off loopback, are remote without it."""
    if not isinstance(endpoint, Endpoint):
        endpoint = parse(endpoint, allow_insecure_http)
    return "remote" if endpoint.remote or remote is True else "loopback"


def same_receiver(client, url):
    """True when `url` (an OTLP endpoint) names this client's receiver: the same
    scheme, host and port (443 by default for https). A loopback http client is
    matched as always by the callers (any loopback name, same port)."""
    try:
        u = urlsplit(url or "")
        port = u.port or {"https": 443, "http": 80}.get(u.scheme)
        host, own = (u.hostname or "").lower(), client.host.lower()
        if ":" in host:
            host = str(ipaddress.IPv6Address(host))
        if ":" in own:
            own = str(ipaddress.IPv6Address(own))
    except ValueError:
        return False
    return u.scheme == client.scheme and host == own and port == client.port
