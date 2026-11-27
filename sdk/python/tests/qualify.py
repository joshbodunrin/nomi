"""Qualification mode, for trying a new framework release before the supported range
is widened.

With NOMI_QUALIFY_OPENAI_AGENTS=1 the tests accept the installed
openai-agents minor release and openai major release; with
NOMI_QUALIFY_LANGCHAIN=1, the installed langchain-core, langgraph and
langchain minor releases; with NOMI_QUALIFY_CLAUDE_AGENT_SDK=1, the
installed claude-agent-sdk patch release and mcp minor release. A new release can then be run against the real-framework
tests before the shipped range is widened. Test-only: the library itself never
bypasses its range.
"""

import os


def widen():
    langchain = os.environ.get("NOMI_QUALIFY_LANGCHAIN") == "1"
    if langchain:
        _widen_langchain()
    claude = os.environ.get("NOMI_QUALIFY_CLAUDE_AGENT_SDK") == "1"
    if claude:
        _widen_claude_agent_sdk()
    langchain = langchain or claude
    if os.environ.get("NOMI_QUALIFY_OPENAI_AGENTS") != "1":
        return langchain
    from importlib.metadata import version

    from nomi import compatibility

    agents = compatibility._release(version("openai-agents"))
    openai = compatibility._release(version("openai"))
    compatibility.SUPPORTED_RANGES["openai-agents"] = (
        agents[:2],
        (agents[0], agents[1] + 1),
    )
    compatibility.SUPPORTED_RANGES["openai"] = (openai[:1], (openai[0] + 1,))
    return True


def _widen_langchain():
    from importlib.metadata import PackageNotFoundError, version

    from nomi import compatibility

    for name in compatibility.LANGCHAIN_RANGES:
        try:
            release = compatibility._release(version(name))
        except PackageNotFoundError:
            continue
        compatibility.LANGCHAIN_RANGES[name] = (
            release[:2],
            (release[0], release[1] + 1),
        )


def _widen_claude_agent_sdk():
    from importlib.metadata import version

    from nomi import compatibility

    sdk = compatibility._release(version("claude-agent-sdk"))
    mcp = compatibility._release(version("mcp"))
    compatibility.CLAUDE_AGENT_SDK_RANGES["claude-agent-sdk"] = (sdk[:3], (*sdk[:2], sdk[2] + 1))
    compatibility.CLAUDE_AGENT_SDK_RANGES["mcp"] = (mcp[:2], (mcp[0], mcp[1] + 1))
