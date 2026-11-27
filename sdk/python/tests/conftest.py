import os
from pathlib import Path

import pytest
from qualify import widen

# Subprocesses started by the tests import this checkout's package, not whatever
# copy happens to be installed in the environment.
_SOURCE = str(Path(__file__).resolve().parents[1])
os.environ["PYTHONPATH"] = os.pathsep.join(
    [_SOURCE, *filter(None, [os.environ.get("PYTHONPATH")])]
)

QUALIFYING = widen()


def pytest_configure(config):
    config.addinivalue_line(
        "markers",
        "timing: compares the agent's run time with and without nomi; skipped unless "
        "selected with -m timing, and to be run alone (other load moves single runs)",
    )


def pytest_collection_modifyitems(config, items):
    if "timing" not in (config.getoption("markexpr") or ""):
        skip = pytest.mark.skip(reason="timing check: select it with -m timing, on an otherwise idle machine")
        for item in items:
            if item.get_closest_marker("timing"):
                item.add_marker(skip)
    if QUALIFYING:
        skip = pytest.mark.skip(
            reason="checks the shipped range, not the release being qualified"
        )
        for item in items:
            if item.name == "test_version_range":
                item.add_marker(skip)
