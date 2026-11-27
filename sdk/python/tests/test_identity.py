"""Every event says whose run it is: project, agent and the repository's root commit."""

import json
import subprocess

from opentelemetry.proto.trace.v1.trace_pb2 import Span

from nomi import Client, Observer
from nomi.client import run_identity
from nomi.code import repository


def _events(client, monkeypatch):
    rows = []
    monkeypatch.setattr(client, "_enqueue", lambda k, p: rows.append((k, p)) or True)
    try:
        with client.operation("work"):
            pass
        client.idle("no_work")
    finally:
        client.close(0.1)
    lifecycle = [json.loads(p) for k, p in rows if k == "lifecycle"]
    spans = [{a.key: a.value.string_value for a in Span.FromString(p).attributes} for k, p in rows if k == "traces"]
    return lifecycle, spans


def test_every_event_carries_the_identity(monkeypatch):
    repo = {"root_commits": ["81ee5ddde40bf008ea4ffe80e145be970e7a4030"], "source": "git"}
    c = Client("http://127.0.0.1:1", "x" * 32, "support-desk", retries=0,
                  project="support-desk-langchain", agent="triage", repository=repo)
    lifecycle, spans = _events(c, monkeypatch)
    assert lifecycle and spans
    for e in lifecycle:
        assert (e["project"], e["agent"], e["agent_basis"], e["repository"]) == ("support-desk-langchain", "triage", "declared", repo)
    for a in spans:
        assert a["inspector.project"] == "support-desk-langchain"
        assert a["inspector.agent"] == "triage" and a["inspector.agent_basis"] == "declared"
        assert json.loads(a["inspector.repository_json"]) == repo


def test_unset_project_is_left_out_and_agent_defaults_to_producer(monkeypatch):
    c = Client("http://127.0.0.1:1", "x" * 32, "support-desk", retries=0)
    lifecycle, spans = _events(c, monkeypatch)
    for e in lifecycle:
        assert "project" not in e
        assert (e["agent"], e["agent_basis"]) == ("support-desk", "producer_name")
        assert e["repository"] == {"state": "unknown", "reason": "not_reported"}
    assert all("inspector.project" not in a for a in spans)


def test_invalid_values_are_unknown_not_rejected():
    out = run_identity("p", project="has space", agent="bad/agent",
                       repository={"root_commits": ["not-hex"], "source": "git"})
    assert out == {"agent": "p", "agent_basis": "producer_name", "repository": {"state": "unknown", "reason": "not_reported"}}
    # nomi's own group names are not names a run can take.
    assert "project" not in run_identity("p", project="unknown")
    assert run_identity("p", agent="conflicting")["agent_basis"] == "producer_name"


def _git(path, *args):
    subprocess.run(["git", "-C", str(path), *args], check=True, capture_output=True,
                   env={"GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t", "GIT_COMMITTER_NAME": "t",
                        "GIT_COMMITTER_EMAIL": "t@t", "PATH": "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin"})


def test_repository_is_the_root_commit(tmp_path, monkeypatch):
    monkeypatch.delenv("X_ROOT_COMMIT", raising=False)
    monkeypatch.delenv("X_CODE_VERSION_FILE", raising=False)
    _git(tmp_path, "init", "-q")
    (tmp_path / "a").write_text("1")
    _git(tmp_path, "add", "a")
    _git(tmp_path, "commit", "-q", "-m", "first")
    root = subprocess.run(["git", "-C", str(tmp_path), "rev-parse", "HEAD"], capture_output=True, text=True).stdout.strip()
    (tmp_path / "a").write_text("2")
    _git(tmp_path, "commit", "-q", "-am", "second")
    (tmp_path / "sub").mkdir()
    assert repository("X", tmp_path / "sub") == {"root_commits": [root], "source": "git"}
    (tmp_path / ".git" / "shallow").write_text(root + "\n")
    assert repository("X", tmp_path) == {"state": "unknown", "reason": "shallow_clone"}


def test_repository_without_git(tmp_path, monkeypatch):
    monkeypatch.delenv("X_ROOT_COMMIT", raising=False)
    monkeypatch.delenv("X_CODE_VERSION_FILE", raising=False)
    assert repository("X", tmp_path) == {"state": "unknown", "reason": "no_git_repository"}
    release = tmp_path / "RELEASE.json"
    release.write_text(json.dumps({"commit": "abc1234", "root_commit": "ABCDEF0123"}))
    monkeypatch.setenv("X_CODE_VERSION_FILE", str(release))
    assert repository("X", tmp_path) == {"root_commits": ["abcdef0123"], "source": "release_file"}
    monkeypatch.setenv("X_ROOT_COMMIT", "bbbbbbb,aaaaaaa")
    assert repository("X", tmp_path) == {"root_commits": ["aaaaaaa", "bbbbbbb"], "source": "environment"}
    monkeypatch.setenv("X_ROOT_COMMIT", "nope")
    assert repository("X", tmp_path) == {"state": "unknown", "reason": "invalid_root_commit"}


def test_from_env_sets_identity_and_environment_wins(tmp_path, monkeypatch):
    token = tmp_path / "token"
    token.write_text("t" * 40)
    monkeypatch.setenv("X_ENABLED", "1")
    monkeypatch.setenv("X_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setenv("X_TOKEN_FILE", str(token))
    monkeypatch.setenv("X_ROOT_COMMIT", "aaaaaaa")
    observer = Observer.from_env("desk", project="shop", agent="refunds", prefix="X", retries=0)
    try:
        assert observer.client.identity == {"project": "shop", "agent": "refunds", "agent_basis": "declared",
                                            "repository": {"root_commits": ["aaaaaaa"], "source": "environment"}}
    finally:
        observer.close(0.1)
    monkeypatch.setenv("X_PROJECT", "shop-2")
    monkeypatch.setenv("X_AGENT", "triage")
    observer = Observer.from_env("desk", project="shop", agent="refunds", prefix="X", retries=0)
    try:
        assert (observer.client.identity["project"], observer.client.identity["agent"]) == ("shop-2", "triage")
    finally:
        observer.close(0.1)
    monkeypatch.delenv("X_PROJECT")
    monkeypatch.delenv("X_AGENT")
    observer = Observer.from_env("desk", prefix="X", retries=0)
    try:
        assert "project" not in observer.client.identity
    finally:
        observer.close(0.1)


def test_claude_code_program_gets_the_identity(monkeypatch):
    from nomi.integrations import claude_agent_sdk as adapter

    monkeypatch.delenv("OTEL_RESOURCE_ATTRIBUTES", raising=False)
    identity = run_identity("desk", "shop", "refunds", {"root_commits": ["aaaaaaa", "bbbbbbb"], "source": "git"})
    env = adapter._with_identity({"OTEL_RESOURCE_ATTRIBUTES": "service.name=desk,agent_inspector.agent=mine"}, identity)
    pairs = env["OTEL_RESOURCE_ATTRIBUTES"].split(",")
    assert "agent_inspector.agent=mine" in pairs and "agent_inspector.agent=refunds" not in pairs
    assert "agent_inspector.project=shop" in pairs
    assert "agent_inspector.root_commits=aaaaaaa;bbbbbbb" in pairs
    assert adapter._with_identity({"A": "1"}, None) == {"A": "1"}
    # the app's own value under the nomi.* spelling is kept too, and ours is not added beside it
    env = adapter._with_identity({"OTEL_RESOURCE_ATTRIBUTES": "nomi.agent=mine,nomi.project=theirs"}, identity)
    pairs = env["OTEL_RESOURCE_ATTRIBUTES"].split(",")
    assert "nomi.agent=mine" in pairs and "nomi.project=theirs" in pairs
    assert not [p for p in pairs if p.startswith(("agent_inspector.agent", "agent_inspector.project"))]
    assert "agent_inspector.root_commits=aaaaaaa;bbbbbbb" in pairs
