"""Settings from before the rename (Agent Inspector) are named once, never read."""

import logging

import pytest

import nomi.observer as observer_module
from nomi import Observer

SECRET = "do-not-print-0123456789abcdef"


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    for name in list(__import__("os").environ):
        if name.startswith(("AGENT_INSPECTOR_", "NOMI_")) or name == "CREDENTIALS_DIRECTORY":
            monkeypatch.delenv(name)
    monkeypatch.setattr(observer_module, "_old_names_said", False)


def notices(caplog):
    return [r.getMessage() for r in caplog.records if r.name == "nomi"]


def test_old_settings_are_named_with_their_new_names_and_not_read(monkeypatch, caplog, tmp_path):
    token = tmp_path / "token"
    token.write_text(SECRET)
    monkeypatch.setenv("AGENT_INSPECTOR_ENABLED", "1")
    monkeypatch.setenv("AGENT_INSPECTOR_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setenv("AGENT_INSPECTOR_TOKEN_FILE", str(token))
    caplog.set_level(logging.WARNING, logger="nomi")

    observer = Observer.from_env("app")

    assert observer.client is None  # the old values were not read
    [said] = notices(caplog)
    assert "AGENT_INSPECTOR_ENABLED, AGENT_INSPECTOR_ENDPOINT, AGENT_INSPECTOR_TOKEN_FILE" in said
    assert "set NOMI_ENABLED, NOMI_ENDPOINT, NOMI_TOKEN_FILE instead" in said
    assert SECRET not in said and str(token) not in said and "127.0.0.1" not in said
    assert observer.notes == [said.removeprefix("nomi: ")]


def test_said_once_per_process(monkeypatch, caplog):
    monkeypatch.setenv("AGENT_INSPECTOR_ENABLED", "1")
    caplog.set_level(logging.WARNING, logger="nomi")
    Observer.from_env("app")
    Observer.from_env("app")
    assert len(notices(caplog)) == 1


def test_new_settings_still_work_beside_old_ones(monkeypatch, caplog):
    monkeypatch.setenv("AGENT_INSPECTOR_PROFILE", "metadata")
    monkeypatch.setenv("NOMI_ENABLED", "1")
    caplog.set_level(logging.WARNING, logger="nomi")
    observer = Observer.from_env("app")
    assert observer.setup == "setup_failed"  # NOMI_ENDPOINT is not set: read from NOMI_ only
    assert "NOMI_ENDPOINT is not set" in observer.notes
    assert any("AGENT_INSPECTOR_PROFILE" in n for n in notices(caplog))


def test_nothing_said_without_old_names_or_with_a_custom_prefix(monkeypatch, caplog):
    caplog.set_level(logging.WARNING, logger="nomi")
    Observer.from_env("app")
    monkeypatch.setenv("AGENT_INSPECTOR_ENABLED", "1")
    Observer.from_env("app", prefix="APP_NOMI")
    assert notices(caplog) == []


def test_old_systemd_credential_is_named(monkeypatch, caplog, tmp_path):
    (tmp_path / "inspector-write-token").write_text(SECRET)
    monkeypatch.setenv("CREDENTIALS_DIRECTORY", str(tmp_path))
    monkeypatch.setenv("NOMI_ENABLED", "1")
    monkeypatch.setenv("NOMI_ENDPOINT", "http://127.0.0.1:1")
    caplog.set_level(logging.WARNING, logger="nomi")
    observer = Observer.from_env("app")
    assert observer.client is None
    said = " ".join(notices(caplog))
    assert "'inspector-write-token'" in said and "load it as 'nomi-write-token'" in said
    assert SECRET not in said
