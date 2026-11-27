"""An adapter outside its tested framework range turns itself off and says so once;
the agent runs as usual. strict=True refuses, as every adapter did before."""


import pytest

from nomi import Client, Observer, compatibility

UNSUPPORTED = {
    "supported": False,
    "installed": {"framework": "9.9.9"},
    "supported_ranges": {"framework": ">=1.0,<1.1"},
}


@pytest.fixture
def observer():
    o = Observer(Client("http://127.0.0.1:9", "x" * 32, "app"))
    compatibility._untested_warned.clear()
    yield o
    o.close(0.1)


def warnings(caplog):
    return [r.getMessage() for r in caplog.records if "adapter off" in r.getMessage()]


def test_openai_agents_outside_range_is_off_not_raised(observer, monkeypatch, caplog):
    from nomi.integrations import openai_agents

    monkeypatch.setattr(openai_agents, "openai_agents_support", lambda: dict(UNSUPPORTED))
    assert openai_agents.instrument(observer) is None
    assert openai_agents.instrument(observer) is None
    assert observer.client._processor is None
    assert len(warnings(caplog)) == 1 and "framework 9.9.9" in warnings(caplog)[0]
    assert any("OpenAI Agents adapter off" in n for n in observer.notes)
    with pytest.raises(RuntimeError, match="untested"):
        openai_agents.instrument(observer, strict=True)


def test_langchain_outside_range_is_off_not_raised(observer, monkeypatch, caplog):
    from nomi.integrations import langchain

    monkeypatch.setattr(langchain, "langchain_support", lambda: dict(UNSUPPORTED))
    assert langchain.instrument(observer) is None
    assert len(warnings(caplog)) == 1
    with pytest.raises(RuntimeError, match="untested"):
        langchain.instrument(observer, strict=True)


def test_claude_agent_sdk_outside_range_returns_options_unchanged_every_turn(observer, monkeypatch, caplog):
    from claude_agent_sdk import ClaudeAgentOptions

    from nomi.integrations import claude_agent_sdk

    monkeypatch.setattr(claude_agent_sdk, "_support", dict(UNSUPPORTED))
    for _ in range(3):  # apps build options once per turn
        options = ClaudeAgentOptions()
        assert claude_agent_sdk.instrument(observer, options) is options
    assert len(warnings(caplog)) == 1
    with pytest.raises(RuntimeError, match="untested"):
        claude_agent_sdk.instrument(observer, ClaudeAgentOptions(), strict=True)


# Pre-releases: a gated package installed as a pre-release, release candidate or
# development version turns the adapter off, as any untested version does, and the one
# line says it is a pre-release. Each case is inside the range by its release number.
def installed_as(monkeypatch, versions):
    def fake(name):
        if versions.get(name) is None:
            raise compatibility.PackageNotFoundError(name)
        return versions[name]

    monkeypatch.setattr(compatibility, "version", fake)


@pytest.mark.parametrize("package, value", [("openai-agents", "0.25.1a1"), ("openai", "3.58.0rc1")])
def test_openai_agents_pre_release_is_off(observer, monkeypatch, caplog, package, value):
    from nomi.integrations import openai_agents

    versions = {"openai-agents": "0.24.0", "openai": "3.51.0", "pydantic": "2.14.3"}
    installed_as(monkeypatch, versions)
    assert openai_agents.openai_agents_support()["supported"]
    versions[package] = value
    support = openai_agents.openai_agents_support()
    assert not support["supported"] and support["prereleases"] == [f"{package} {value}"]
    assert openai_agents.instrument(observer) is None
    assert observer.client._processor is None
    (line,) = warnings(caplog)
    assert f"{package} {value} is a pre-release, and no pre-release is tested" in line


@pytest.mark.parametrize("package, value", [("langchain-core", "1.8.5.dev0"), ("langgraph", "1.2.25b1"), ("langchain", "1.5.3rc1")])
def test_langchain_pre_release_is_off(observer, monkeypatch, caplog, package, value):
    from nomi.integrations import langchain

    versions = {"langchain-core": "1.8.1", "langgraph": "1.2.22", "langchain": "1.5.0"}
    installed_as(monkeypatch, versions)
    assert langchain.langchain_support()["supported"]
    versions[package] = value
    support = langchain.langchain_support()
    assert not support["supported"] and support["prereleases"] == [f"{package} {value}"]
    assert langchain.instrument(observer) is None
    (line,) = warnings(caplog)
    assert f"{package} {value} is a pre-release" in line


@pytest.mark.parametrize("package, value", [("claude-agent-sdk", "0.2.184a1"), ("mcp", "2.3.1rc1")])
def test_claude_agent_sdk_pre_release_is_off(observer, monkeypatch, caplog, package, value):
    from claude_agent_sdk import ClaudeAgentOptions

    from nomi.integrations import claude_agent_sdk

    versions = {"claude-agent-sdk": "0.2.184", "mcp": "2.3.0"}
    installed_as(monkeypatch, versions)
    assert compatibility.claude_agent_sdk_support()["supported"]
    versions[package] = value
    support = compatibility.claude_agent_sdk_support()
    assert not support["supported"] and support["prereleases"] == [f"{package} {value}"]
    monkeypatch.setattr(claude_agent_sdk, "_support", support)
    options = ClaudeAgentOptions()
    assert claude_agent_sdk.instrument(observer, options) is options
    (line,) = warnings(caplog)
    assert f"{package} {value} is a pre-release" in line


def test_pre_release_spellings():
    for text in ("2.0.0a1", "1.9.0rc2", "0.25.0.dev3", "1.2b1", "0.2.188-beta.1", "3.0.0c1", "2.0.0.pre1", "1.0.post1.dev2"):
        assert compatibility._prerelease(text), text
        assert not compatibility._in_range(text, ((0,), (9,))), text
    for text in ("2.0.0", "2.3.0.post1", "1.8.1+local", "0.24.0"):
        assert not compatibility._prerelease(text), text
        assert compatibility._in_range(text, ((0,), (9,))), text
