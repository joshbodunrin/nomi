import json
import os

import pytest

from nomi.config import managed_configuration


def test_explicit_private_configuration(tmp_path):
    config = tmp_path / "config.json"
    token = tmp_path / "write-token"
    config.write_text(
        json.dumps(
            {
                "version": 2,
                "mode": "sdk",
                "sdk": {"source": "test", "listen": "127.0.0.1:4320"},
            }
        )
    )
    config.chmod(0o600)
    token.write_text("a" * 64)
    token.chmod(0o600)
    assert managed_configuration(tmp_path) == {
        "endpoint": "http://127.0.0.1:4320",
        "source": "test",
        "token": "a" * 64,
    }
    token.chmod(0o644)
    with pytest.raises(ValueError):
        managed_configuration(tmp_path)
    token.unlink()
    token.symlink_to(config)
    with pytest.raises(OSError):
        managed_configuration(tmp_path)
    os.chmod(config, 0o600)
    config.write_text(json.dumps({"version": 999}))
    with pytest.raises(ValueError):
        managed_configuration(tmp_path)


def _home(tmp_path, sdk):
    config = tmp_path / "config.json"
    token = tmp_path / "write-token"
    config.write_text(json.dumps({"version": 2, "mode": "sdk", "sdk": sdk}))
    config.chmod(0o600)
    token.write_text("a" * 64)
    token.chmod(0o600)
    return tmp_path


def test_receiver_listen_settings(tmp_path):
    def endpoint(sdk):
        return managed_configuration(_home(tmp_path, dict(source="test", **sdk)))["endpoint"]

    # Unchanged: 127.0.0.1, with or without accepted Host names.
    assert endpoint({"listen": "127.0.0.1:5201"}) == "http://127.0.0.1:5201"
    assert endpoint({"listen": "127.0.0.1:5201", "accept_hosts": ["host.docker.internal:5201"]}) == "http://127.0.0.1:5201"
    # A wildcard answers on 127.0.0.1.
    assert endpoint({"listen": "0.0.0.0:5201", "listen_beyond_loopback": True}) == "http://127.0.0.1:5201"
    # A wildcard without the setting is not a configuration nomi writes.
    with pytest.raises(ValueError, match="enabled version-2 SDK configuration required"):
        endpoint({"listen": "0.0.0.0:5201"})
    # A specific address: pass the endpoint explicitly.
    with pytest.raises(ValueError, match="pass the endpoint explicitly"):
        endpoint({"listen": "192.0.2.10:5201", "listen_beyond_loopback": True})
    for listen in ("192.0.2.10:5201", "[::]:5201", "localhost:5201", "0.0.0.0:0", "0.0.0.0:70000", "0.0.0.0", 5201):
        with pytest.raises(ValueError, match="enabled version-2 SDK configuration required"):
            endpoint({"listen": listen})
    for listen in ("[::]:5201", "localhost:5201", "0.0.0.0:0"):
        with pytest.raises(ValueError, match="enabled version-2 SDK configuration required"):
            endpoint({"listen": listen, "listen_beyond_loopback": True})
    with pytest.raises(ValueError, match="enabled version-2 SDK configuration required"):
        endpoint({"listen": "0.0.0.0:5201", "listen_beyond_loopback": "yes"})
