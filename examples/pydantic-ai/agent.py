"""The smallest Pydantic AI agent that nomi records: one run that calls one tool.
Run it with `python agent.py`.

Pydantic AI writes its own OpenTelemetry spans; one call, instrument(observer), sends
them to nomi's receiver. The Python SDK also adds the scope around the run and the
decision."""

import os

from dotenv import load_dotenv
from opentelemetry import trace
from pydantic_ai import Agent

from nomi import Observer
from nomi.integrations.pydantic_ai import instrument

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}


def main():
    load_dotenv()
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it records nothing.
    observer = Observer.from_env("example-pydantic-ai", project="nomi-examples", agent="pydantic-ai")
    # Switches on Pydantic AI's spans and, with nomi on, sends them to it: the endpoint
    # and the token come from the observer.
    instrument(observer)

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
    trace.get_tracer_provider().shutdown()  # send the spans still waiting


if __name__ == "__main__":
    main()
