"""Code version on root scopes and code location on every scope."""

import importlib.util
import json
import shutil
import subprocess
from types import SimpleNamespace

import pytest
from opentelemetry.proto.trace.v1.trace_pb2 import Span

from nomi import Observer

APP = '''
def handle(observer, reply):
    with observer.observe("handle_ticket", step="resolve"):
        with observer.observe("lookup"):
            pass
        observer.anthropic(lambda **kw: reply, {"model": "m", "messages": []})
        with observer.tool("issue_refund", {"order": 1}):
            pass
'''

git = pytest.mark.skipif(shutil.which("git") is None, reason="git not installed")


def run(*args, cwd):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout.strip()


def repo(tmp_path):
    root = tmp_path / "app"
    root.mkdir()
    (root / "agent_app.py").write_text(APP)
    run("git", "init", "-q", cwd=root)
    run("git", "add", "agent_app.py", cwd=root)
    run("git", "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "init", cwd=root)
    return root


def observer(monkeypatch, tmp_path, cwd, **env):
    token = tmp_path / "token"
    token.write_text("x" * 32)
    monkeypatch.chdir(cwd)
    for key, value in dict(APP_INSPECTOR_ENABLED="1", APP_INSPECTOR_ENDPOINT="http://127.0.0.1:1",
                           APP_INSPECTOR_TOKEN_FILE=str(token), **env).items():
        monkeypatch.setenv(key, value)
    o = Observer.from_env("app", prefix="APP_INSPECTOR")
    rows = []
    monkeypatch.setattr(o.client, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    return o, rows


def metas(rows):
    out = {}
    for kind, payload in rows:
        if kind == "traces":
            meta = json.loads(Span.FromString(payload).attributes[0].value.string_value)
            out[meta["name"]] = meta
    return out


def load_app(root):
    spec = importlib.util.spec_from_file_location("agent_app", root / "agent_app.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


REPLY = SimpleNamespace(id="m1", model="m", content=[], usage=None, stop_reason="end_turn")


@git
def test_git_commit_and_locations(monkeypatch, tmp_path):
    root = repo(tmp_path)
    o, rows = observer(monkeypatch, tmp_path, root)
    load_app(root).handle(o, REPLY)
    found = metas(rows)
    head = run("git", "rev-parse", "HEAD", cwd=root)
    assert found["handle_ticket"]["code_version"] == {"commit": head, "dirty": False, "source": "git"}
    # Only the root scope carries the version; every scope carries its location.
    assert "code_version" not in found["lookup"]
    assert found["handle_ticket"]["code_location"] == {"function": "handle", "line": 3, "file": "agent_app.py"}
    assert found["lookup"]["code_location"]["line"] == 4
    # Helpers point at the application's call, never at the SDK.
    assert found["model_call"]["code_location"] == {"function": "handle", "line": 6, "file": "agent_app.py"}
    assert found["issue_refund"]["code_location"]["line"] == 7
    assert o.diagnostics()["code_version"]["commit"] == head
    o.close(0.1)


@git
def test_uncommitted_changes_marked_dirty(monkeypatch, tmp_path):
    root = repo(tmp_path)
    (root / "agent_app.py").write_text(APP + "\n# local edit\n")
    o, rows = observer(monkeypatch, tmp_path, root)
    assert o.diagnostics()["code_version"]["dirty"] is True
    o.close(0.1)


def test_explicit_version_and_release_file(monkeypatch, tmp_path):
    release = tmp_path / "release"
    release.mkdir()
    (release / "RELEASE.json").write_text(json.dumps({"commit": "ff7f2136d4f0", "built": 1}))
    o, _ = observer(monkeypatch, tmp_path, release, APP_INSPECTOR_CODE_VERSION_FILE=str(release / "RELEASE.json"))
    assert o.diagnostics()["code_version"] == {"commit": "ff7f2136d4f0", "source": "release_file"}
    o.close(0.1)
    o, _ = observer(monkeypatch, tmp_path, release, APP_INSPECTOR_CODE_VERSION="v1.4.2")
    assert o.diagnostics()["code_version"] == {"commit": "v1.4.2", "source": "environment"}
    o.close(0.1)


def test_code_outside_root_is_named_by_module(monkeypatch, tmp_path):
    elsewhere = tmp_path / "elsewhere"
    elsewhere.mkdir()
    o, rows = observer(monkeypatch, tmp_path, elsewhere)
    with o.observe("step"):
        pass
    where = metas(rows)["step"]["code_location"]
    assert "file" not in where and where["module"] == __name__ and where["function"] == "test_code_outside_root_is_named_by_module"
    assert "code_version" not in metas(rows)["step"]
    o.close(0.1)
