"""Read-only compatibility preflight; imports no framework or provider client.

Support is a tested range per package, not an exact tuple: the adapter relies on the
tracing processor and run-hook interfaces, which are stable within these ranges. A
framework's own dependency range is not trusted on its own (openai-agents 0.4.2
accepted openai 2.54.0 and then failed pydantic validation inside the framework), so
the provider client is ranged too. Each new framework release is run through the
real-framework tests, offline, before its range is widened here.
"""

import re
from importlib.metadata import PackageNotFoundError, version

# Inclusive lower bound, exclusive upper bound, by release number. openai-agents
# starts at 0.20: before it a tool error that ends the run is not on the agent's span
# (the agent step reads as successful); 0.19.0 and earlier do not expose a function
# tool's own function (code locations are lost); 0.18.0 fails inside the framework
# with openai 2.45 and 2.54 (0.4.2 to 0.17.8 too, with 2.54). 0.20 and 0.21 take openai 2.x, 0.21 on
# openai 3.x as well.
SUPPORTED_RANGES = {
    "openai-agents": ((0, 20), (0, 26)),
    "openai": ((2, 45), (4, 0)),
}

# Combinations the full offline suite has run against (2026-11-21 and 2026-11-22).
TESTED_COMBINATIONS = [
    {"openai-agents": "0.20.0", "openai": "2.45.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.20.0", "openai": "2.54.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.21.0", "openai": "3.0.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.21.1", "openai": "3.57.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.22.0", "openai": "3.0.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.22.1", "openai": "3.57.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.22.2", "openai": "3.57.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.22.3", "openai": "3.20.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.23.1", "openai": "3.30.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.24.0", "openai": "3.51.0", "pydantic": "2.14.3"},
    {"openai-agents": "0.24.0", "openai": "3.51.0", "pydantic": "2.12.3"},
    {"openai-agents": "0.24.0", "openai": "3.57.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.25.0", "openai": "3.0.0", "pydantic": "2.14.4"},
    {"openai-agents": "0.25.0", "openai": "3.57.0", "pydantic": "2.14.4"},
]


def _release(text):
    """Leading numeric release segment ("0.24.1rc1" -> (0, 24, 1)), or None."""
    match = re.match(r"\d+(?:\.\d+)*", text or "")
    return tuple(int(p) for p in match.group(0).split(".")) if match else None


# PEP 440 pre-release and development markers after the release number
# ("2.0.0a1", "1.9.0rc2", "0.25.0.dev3", "1.2b1"); post-releases and local versions are
# not pre-releases. No pre-release is tested, so none is in a range.
_PRERELEASE = re.compile(r"[-_.]?(a|b|c|rc|alpha|beta|pre|preview|dev)[-_.]?\d*", re.IGNORECASE)


def _prerelease(text):
    """Whether `text` is a pre-release, release-candidate or development version."""
    match = re.match(r"\s*v?\d+(?:\.\d+)*", text or "")
    if not match:
        return False
    rest = (text or "")[match.end():].split("+", 1)[0]
    # A development release of a post-release ("1.0.post1.dev2") is one too.
    return bool(_PRERELEASE.match(rest) or re.search(r"dev\d*$", rest, re.IGNORECASE))


def _in_range(text, bounds):
    release = _release(text)
    return release is not None and not _prerelease(text) and bounds[0] <= release < bounds[1]


def _prereleases(installed, names):
    """The installed pre-releases among the gated packages, as "name version"."""
    return [f"{name} {installed[name]}" for name in names if installed.get(name) and _prerelease(installed[name])]


def _describe(bounds):
    low, high = (".".join(map(str, b)) for b in bounds)
    return f">={low},<{high}"


def openai_agents_support():
    installed: dict[str, str | None] = {}
    for name in ("openai-agents", "openai", "pydantic"):
        try:
            installed[name] = version(name)
        except PackageNotFoundError:
            installed[name] = None
    return {
        "installed": installed,
        "supported": all(
            _in_range(installed[name], bounds)
            for name, bounds in SUPPORTED_RANGES.items()
        ),
        "supported_ranges": {
            name: _describe(b) for name, b in SUPPORTED_RANGES.items()
        },
        "prereleases": _prereleases(installed, SUPPORTED_RANGES),
        "tested_combinations": TESTED_COMBINATIONS,
        "live_provider_verified": False,
    }


# LangChain / LangGraph: the adapter uses langchain-core's callback interface and
# the node metadata LangGraph puts on its runs. langgraph and langchain are optional
# (plain LangChain apps need neither); when installed they must be in range too.
# langchain-core starts at 1.1.2: before it a tool's callbacks carry no tool-call ID
# when the tool starts, so a tool that raises is recorded with none and a tool error
# it handled reads as a call the framework rejected. langgraph and langchain start at
# the oldest releases tested with it (2026-11-22).
LANGCHAIN_RANGES = {
    "langchain-core": ((1, 1, 2), (1, 9)),
    "langgraph": ((1, 0, 2), (1, 3)),
    "langchain": ((1, 1, 0), (1, 6)),
}
LANGCHAIN_REQUIRED = ("langchain-core",)
# Provider packages shape what a model call reports (stop reason, IDs, usage). They
# are not gated: a field a provider package doesn't give is recorded as unknown.
LANGCHAIN_PROVIDERS = ("langchain-anthropic", "langchain-openai")

LANGCHAIN_TESTED_COMBINATIONS = [
    {
        "langchain-core": "1.1.2",
        "langgraph": "1.0.4",
        "langchain": "1.1.0",
        "langchain-anthropic": "1.2.0",
        "langchain-openai": "1.1.0",
    },
    {
        "langchain-core": "1.1.3",
        "langgraph": "1.0.2",
        "langchain": "1.1.3",
        "langchain-anthropic": "1.2.0",
        "langchain-openai": "1.1.3",
    },
    {
        "langchain-core": "1.1.3",
        "langgraph": "1.0.4",
        "langchain": "1.1.3",
        "langchain-anthropic": "1.2.0",
        "langchain-openai": "1.1.3",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.0.10",
        "langchain": "1.2.0",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.0",
        "langchain": "1.2.11",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.1",
        "langchain": "1.2.12",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.2",
        "langchain": "1.2.13",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.3",
        "langchain": "1.2.14",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.4",
        "langchain": "1.2.14",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.5",
        "langchain": "1.2.15",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.2.31",
        "langgraph": "1.1.6",
        "langchain": "1.2.15",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.1.14",
    },
    {
        "langchain-core": "1.3.0",
        "langgraph": "1.1.7",
        "langchain": "1.2.15",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.2.0",
    },
    {
        "langchain-core": "1.3.0",
        "langgraph": "1.1.8",
        "langchain": "1.2.15",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.2.0",
    },
    {
        "langchain-core": "1.3.0",
        "langgraph": "1.1.9",
        "langchain": "1.2.15",
        "langchain-anthropic": "1.4.1",
        "langchain-openai": "1.2.0",
    },
    {
        "langchain-core": "1.3.3",
        "langgraph": "1.1.10",
        "langchain": "1.2.18",
        "langchain-anthropic": "1.4.3",
        "langchain-openai": "1.2.1",
    },
    {
        "langchain-core": "1.4.0",
        "langgraph": "1.2.0",
        "langchain": "1.3.0",
        "langchain-anthropic": "1.4.4",
        "langchain-openai": "1.2.2",
    },
    {
        "langchain-core": "1.4.1",
        "langgraph": "1.2.1",
        "langchain": "1.3.1",
        "langchain-anthropic": "1.4.4",
        "langchain-openai": "1.2.2",
    },
    {
        "langchain-core": "1.4.1",
        "langgraph": "1.2.2",
        "langchain": "1.3.2",
        "langchain-anthropic": "1.4.4",
        "langchain-openai": "1.2.2",
    },
    {
        "langchain-core": "1.6.0",
        "langgraph": "1.2.11",
        "langchain": "1.4.0",
        "langchain-anthropic": "1.6.0",
        "langchain-openai": "1.6.0",
    },
    {
        "langchain-core": "1.7.7",
        "langgraph": "1.2.20",
        "langchain": "1.4.10",
        "langchain-anthropic": "1.7.9",
        "langchain-openai": "1.7.4",
    },
    {
        "langchain-core": "1.8.1",
        "langgraph": "1.2.22",
        "langchain": "1.5.0",
        "langchain-anthropic": "1.7.10",
        "langchain-openai": "1.8.0",
    },
    {
        "langchain-core": "1.8.4",
        "langgraph": "1.2.24",
        "langchain": "1.5.2",
        "langchain-anthropic": "1.7.12",
        "langchain-openai": "1.8.5",
    },
]


def langchain_support():
    installed: dict[str, str | None] = {}
    for name in (*LANGCHAIN_RANGES, *LANGCHAIN_PROVIDERS):
        try:
            installed[name] = version(name)
        except PackageNotFoundError:
            installed[name] = None
    return {
        "installed": installed,
        "supported": all(
            _in_range(installed[name], bounds)
            if installed[name] is not None or name in LANGCHAIN_REQUIRED
            else True
            for name, bounds in LANGCHAIN_RANGES.items()
        ),
        "supported_ranges": {
            name: _describe(b) for name, b in LANGCHAIN_RANGES.items()
        },
        "required": list(LANGCHAIN_REQUIRED),
        "prereleases": _prereleases(installed, LANGCHAIN_RANGES),
        "tested_combinations": LANGCHAIN_TESTED_COMBINATIONS,
        "live_provider_verified": False,
    }


# Claude Agent SDK: the adapter uses the SDK's hook interface and wraps the
# `tools/call` handler of its in-process MCP servers through mcp 2.x's request
# handler API. The SDK includes the Claude Code program whose spans the collector
# reads (`claude-code/1`); its tracing is labelled beta, so the program version the
# SDK includes is reported too. Ranged by patch release: the SDK releases often and
# both its hooks and the program's span names have changed between releases. It starts
# at 0.2.140, the first release that takes mcp 2.x; earlier ones need mcp 1.x and
# build the MCP tool call without its `_meta`, so the tool-use ID that ties a tool's
# code location and nested calls to its step is not there.
CLAUDE_AGENT_SDK_RANGES = {
    "claude-agent-sdk": ((0, 2, 140), (0, 2, 188)),
    "mcp": ((2, 0), (2, 4)),
}

CLAUDE_AGENT_SDK_TESTED_COMBINATIONS = [
    {"claude-agent-sdk": "0.2.140", "claude-code": "2.1.235", "mcp": "2.0.0"},
    {"claude-agent-sdk": "0.2.140", "claude-code": "2.1.235", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.141", "claude-code": "2.1.236", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.144", "claude-code": "2.1.239", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.145", "claude-code": "2.1.247", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.146", "claude-code": "2.1.248", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.148", "claude-code": "2.1.251", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.150", "claude-code": "2.1.257", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.152", "claude-code": "2.1.259", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.153", "claude-code": "2.1.273", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.154", "claude-code": "2.1.274", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.155", "claude-code": "2.1.275", "mcp": "2.2.0"},
    {"claude-agent-sdk": "0.2.158", "claude-code": "2.1.280", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.159", "claude-code": "2.1.281", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.160", "claude-code": "2.1.283", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.161", "claude-code": "2.1.284", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.162", "claude-code": "2.1.285", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.164", "claude-code": "2.1.292", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.165", "claude-code": "2.1.294", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.166", "claude-code": "2.1.299", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.167", "claude-code": "2.1.300", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.168", "claude-code": "2.1.301", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.169", "claude-code": "2.1.305", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.170", "claude-code": "2.1.306", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.171", "claude-code": "2.1.307", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.173", "claude-code": "2.1.309", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.174", "claude-code": "2.1.310", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.175", "claude-code": "2.1.314", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.177", "claude-code": "2.1.317", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.178", "claude-code": "2.1.318", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.180", "claude-code": "2.1.321", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.184", "claude-code": "2.1.327", "mcp": "2.0.0"},
    {"claude-agent-sdk": "0.2.184", "claude-code": "2.1.327", "mcp": "2.0.1"},
    {"claude-agent-sdk": "0.2.184", "claude-code": "2.1.327", "mcp": "2.1.1"},
    {"claude-agent-sdk": "0.2.184", "claude-code": "2.1.327", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.185", "claude-code": "2.1.328", "mcp": "2.3.0"},
    {"claude-agent-sdk": "0.2.187", "claude-code": "2.1.330", "mcp": "2.3.0"},
]


def _bundled_claude_code():
    """Version of the Claude Code program the installed SDK includes, or None.

    Read from the package's version file; the SDK is not imported."""
    try:
        from importlib.util import find_spec

        spec = find_spec("claude_agent_sdk")
        if spec is None or not spec.submodule_search_locations:
            return None
        import os

        path = os.path.join(list(spec.submodule_search_locations)[0], "_cli_version.py")
        with open(path, encoding="utf-8") as f:
            match = re.search(r"__cli_version__\s*=\s*[\"']([^\"']+)[\"']", f.read())
        return match.group(1) if match else None
    except Exception:
        return None


def claude_agent_sdk_support():
    installed: dict[str, str | None] = {}
    for name in CLAUDE_AGENT_SDK_RANGES:
        try:
            installed[name] = version(name)
        except PackageNotFoundError:
            installed[name] = None
    installed["claude-code (included)"] = _bundled_claude_code()
    return {
        "installed": installed,
        "supported": all(
            _in_range(installed[name], bounds)
            for name, bounds in CLAUDE_AGENT_SDK_RANGES.items()
        ),
        "supported_ranges": {
            name: _describe(b) for name, b in CLAUDE_AGENT_SDK_RANGES.items()
        },
        "prereleases": _prereleases(installed, CLAUDE_AGENT_SDK_RANGES),
        "tested_combinations": CLAUDE_AGENT_SDK_TESTED_COMBINATIONS,
        "live_provider_verified": False,
        "note": "Model calls come from the Claude Code program's own log events, with its spans joined by ID, both switched on in ClaudeAgentOptions.env; a cli_path to another Claude Code build is not covered by this check.",
    }


# Adapters outside their tested range turn themselves off instead of raising into the
# agent; each says so once per process. strict=True keeps the old refusal.
_untested_warned: set[str] = set()


def untested(adapter, support, target, *, strict, check):
    """Handle an adapter whose installed framework is outside its tested range."""
    installed = ", ".join(
        f"{k} {v}" for k, v in (support.get("installed") or {}).items() if v
    ) or "unknown versions"
    ranges = ", ".join(f"{k} {v}" for k, v in (support.get("supported_ranges") or {}).items())
    if strict:
        raise RuntimeError(
            f"untested dependency combination; run nomi.compatibility.{check}() before instrumenting"
        )
    prereleases = support.get("prereleases") or []
    why = (
        f"{', '.join(prereleases)} {'is a pre-release' if len(prereleases) == 1 else 'are pre-releases'}, "
        "and no pre-release is tested"
        if prereleases
        else f"is outside the tested range{' (' + ranges + ')' if ranges else ''}"
    )
    note = (
        f"{adapter} adapter off: installed {installed} {why}; it records nothing, the app's own scopes "
        f"and declarations still are (see nomi.compatibility.{check}())"
    )
    notes = getattr(target, "notes", None)
    if isinstance(notes, list) and note not in notes:
        notes.append(note)
    if adapter not in _untested_warned:
        _untested_warned.add(adapter)
        import logging

        logging.getLogger("nomi").warning("nomi: %s", note)
