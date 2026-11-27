"""The README's tested-combination tables list exactly what nomi/compatibility.py says
was executed, row for row."""

import re
from pathlib import Path

import pytest

from nomi import compatibility

README = Path(__file__).resolve().parents[1] / "README.md"
LISTS = {
    "openai-agents": compatibility.TESTED_COMBINATIONS,
    "langchain": compatibility.LANGCHAIN_TESTED_COMBINATIONS,
    "claude-agent-sdk": compatibility.CLAUDE_AGENT_SDK_TESTED_COMBINATIONS,
}


def table(name):
    """The README table between `<!-- tested: name ... -->` and `<!-- /tested -->`."""
    text = README.read_text(encoding="utf-8")
    match = re.search(rf"<!-- tested: {re.escape(name)}\b[^>]*-->\n(.*?)<!-- /tested -->", text, re.S)
    assert match, f"README has no tested table for {name}"
    lines = [line for line in match.group(1).splitlines() if line.startswith("|")]
    header = [c.strip() for c in lines[0].strip("|").split("|")]
    return [dict(zip(header, (c.strip() for c in line.strip("|").split("|")))) for line in lines[2:]]


@pytest.mark.parametrize("name", LISTS)
def test_readme_lists_the_tested_combinations(name):
    rows = table(name)
    listed = [{k: v for k, v in combination.items() if k in rows[0]} for combination in LISTS[name]]
    missing = [c for c in listed if c not in rows]
    extra = [r for r in rows if r not in listed]
    assert not missing and not extra, (
        f"README table '{name}' and compatibility.py disagree; "
        f"missing from the README: {missing}; not in compatibility.py: {extra}"
    )
    assert set(rows[0]) == set(LISTS[name][0]), "the table's columns are the list's keys"
