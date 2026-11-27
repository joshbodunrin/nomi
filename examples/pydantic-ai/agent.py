"""The smallest Pydantic AI agent that nomi records: one run that calls one tool.
Run it with `python agent.py`.

Pydantic AI writes its own OpenTelemetry spans; they go to nomi's receiver with no
nomi code. The Python SDK adds the scope around the run and the decision."""

import os
from pathlib import Path

from dotenv import load_dotenv
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from pydantic_ai import Agent

from nomi import Observer

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}


def export_spans_to_nomi():
    endpoint = os.environ["NOMI_ENDPOINT"].rstrip("/") + "/v1/traces"
    token = Path(os.environ["NOMI_TOKEN_FILE"]).read_text().strip()
    provider = TracerProvider()
    provider.add_span_processor(BatchSpanProcessor(
        OTLPSpanExporter(endpoint=endpoint, headers={"Authorization": f"Bearer {token}"})))
    trace.set_tracer_provider(provider)
    Agent.instrument_all()
    return provider


def main():
    load_dotenv()
    provider = export_spans_to_nomi() if os.environ.get("NOMI_ENABLED") == "1" else None
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
    observer = Observer.from_env("example-pydantic-ai", project="nomi-examples", agent="pydantic-ai")

    agent = Agent(
        "anthropic:" + (os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-5-5"),
        instructions="Answer questions about orders. Look the order up first.",
    )

    @agent.tool_plain
    def lookup_order(order_id: str) -> dict:
        """Look up an order by its ID."""
        return ORDERS.get(order_id, {"error": "no such order"})

    with observer.observe("answer_customer", workflow="support", group="conversation-1"):
        result = agent.run_sync("Where is my order A-1001?", conversation_id="conversation-1")
        observer.decision("answered", "order status given")

    print(result.output)
    observer.close(5)
    if provider:
        provider.shutdown()


if __name__ == "__main__":
    main()
