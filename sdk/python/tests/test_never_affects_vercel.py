"""The Vercel AI SDK route, set up as nomi's guide says, is never affected by nomi.

Opt-in: it needs Node and the AI SDK's packages, which the SDK suite doesn't install. Set
NOMI_VERCEL_NODE_MODULES to a node_modules directory holding ai, @ai-sdk/otel,
@ai-sdk/anthropic, @opentelemetry/sdk-node, @opentelemetry/exporter-trace-otlp-proto and
zod (for example the support-desk-vercel test app's). Otherwise every case is skipped.

As test_never_affects_agent: the agent (agent_vercel.mjs) runs once with its spans going to
a collector that accepts them and once with nomi in each state; the answer, exit code and
requests to the model provider must match, stderr may carry at most the guide's one
`tracing: spans not exported` line, and the added time stays under a second.
"""

import os
import shutil
import subprocess
import time
from pathlib import Path

import pytest
from openai_server import FixtureServer
from test_never_affects_agent import STEPS, TRACE_HEADERS, Answering, nomi_in

HERE = Path(__file__).resolve().parent
MODULES = os.environ.get("NOMI_VERCEL_NODE_MODULES")
NODE = shutil.which("node")
pytestmark = pytest.mark.skipif(not (MODULES and NODE and Path(MODULES, "ai").is_dir()),
                                reason="set NOMI_VERCEL_NODE_MODULES to a node_modules with the AI SDK (and have node)")


def run(tmp_path, endpoint, token=None):
    # ESM resolves packages next to the script, so the script sits beside a link to them.
    app = tmp_path / "app"
    app.mkdir(exist_ok=True)
    shutil.copy(HERE / "agent_vercel.mjs", app / "agent.mjs")
    if not (app / "node_modules").exists():
        (app / "node_modules").symlink_to(MODULES)
    env = {k: v for k, v in os.environ.items() if not k.startswith(("APP_", "OTEL_", "NOMI_"))}
    with FixtureServer(STEPS) as server:
        env.update(APP_MODEL_URL=server.base, OTEL_EXPORTER_OTLP_ENDPOINT=endpoint, OTEL_EXPORTER_OTLP_TRACES_TIMEOUT="500",
                   OTEL_METRICS_EXPORTER="none", OTEL_EXPORTER_OTLP_HEADERS=f"Authorization=Bearer%20{token or 'x' * 32}")
        started = time.monotonic()
        p = subprocess.run([NODE, str(app / "agent.mjs")], env=env, cwd=str(app), capture_output=True, text=True, timeout=120)
        elapsed = time.monotonic() - started
        requests = [r["headers"] for r in server.script.requests]
    return {"exit": p.returncode, "stdout": p.stdout.splitlines(), "stderr": [x for x in p.stderr.splitlines() if x.strip()],
            "elapsed": elapsed, "requests": requests}


@pytest.fixture(scope="module")
def baseline(tmp_path_factory):
    collector = Answering(200)
    try:
        yield run(tmp_path_factory.mktemp("off"), collector.url)
    finally:
        collector.shutdown()


@pytest.mark.parametrize("state", ["up", "down", "hang", "500"])
def test_vercel_route(state, baseline, tmp_path):
    with nomi_in(state, tmp_path) as nomi:
        on = run(tmp_path, nomi["endpoint"], nomi.get("token"))
    off = baseline
    assert on["exit"] == off["exit"] == 0, on["stderr"]
    assert on["stdout"] == off["stdout"] and off["stdout"]
    extra = [line for line in on["stderr"] if line not in off["stderr"]]
    assert len(extra) <= (0 if state == "up" else 1) and all(x.startswith("tracing: spans not exported: ") for x in extra), extra
    assert len(on["requests"]) == len(off["requests"])
    for a, b in zip(off["requests"], on["requests"]):
        framework = (TRACE_HEADERS & set(a)) | {"host"}
        assert {k: v for k, v in a.items() if k not in framework} == {k: v for k, v in b.items() if k not in framework}
    # Single runs: the export timeout is 0.5 s; a second covers it with room for load.
    assert on["elapsed"] - off["elapsed"] < 1.0, (on["elapsed"], off["elapsed"])
