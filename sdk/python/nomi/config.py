"""Explicit managed-home configuration; never discovers sessions or prints secrets."""

import json
import os
import re
import stat
from pathlib import Path


def private_text(path):
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    with os.fdopen(fd) as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_size > 1024 * 1024
        ):
            raise ValueError("private user-owned configuration required")
        return stream.read()


def home_endpoint(sdk):
    """The http address an agent on this machine sends to for a home's receiver.

    127.0.0.1:port as always. A wildcard listen (0.0.0.0:port, set only with
    listen_beyond_loopback) also answers on 127.0.0.1, so that is the address.
    Any other address is refused: plain http to it would need the SDK's insecure
    setting, and reading a home never turns that on.
    """
    listen = sdk.get("listen", "")
    if not isinstance(listen, str):
        return None
    match = re.fullmatch(r"([0-9]{1,3}(?:\.[0-9]{1,3}){3}):([0-9]{1,5})", listen)
    if not match or not 1 <= int(match.group(2)) <= 65535:
        return None
    host, port = match.group(1), match.group(2)
    if host == "127.0.0.1":
        return "http://" + listen
    if sdk.get("listen_beyond_loopback") is not True:
        return None
    if host == "0.0.0.0":
        return "http://127.0.0.1:" + port
    raise ValueError(
        "this home's receiver listens on %s, not on 127.0.0.1, so reading the home "
        "will not choose an address for you: pass the endpoint explicitly (https "
        "through your own encrypting proxy, or plain http only with the SDK's "
        "insecure setting turned on by name)" % listen
    )


def managed_configuration(home):
    """Read only the explicitly chosen home. Source binding is never inferred."""
    home = Path(home)
    if not home.is_absolute():
        raise ValueError("absolute managed home required")
    config = json.loads(private_text(home / "config.json"))
    sdk = config.get("sdk", {})
    if not isinstance(sdk, dict):
        sdk = {}
    if (
        config.get("version") != 2
        or config.get("mode") not in ("sdk", "both")
        or not re.fullmatch(r"[A-Za-z0-9_.:-]{1,128}", sdk.get("source", ""))
    ):
        raise ValueError("enabled version-2 SDK configuration required")
    endpoint = home_endpoint(sdk)
    if endpoint is None:
        raise ValueError("enabled version-2 SDK configuration required")
    return {
        "endpoint": endpoint,
        "source": sdk["source"],
        "token": private_text(home / "write-token").strip(),
    }
