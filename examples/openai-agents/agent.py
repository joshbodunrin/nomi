"""The smallest OpenAI Agents SDK agent that nomi records: one Runner.run that calls
one tool. Run it with `python agent.py`."""

import asyncio
import os

from agents import Agent, Runner, function_tool
from dotenv import load_dotenv

from nomi import Observer
from nomi.integrations.openai_agents import instrument, run_hooks

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}


@function_tool
def lookup_order(order_id: str) -> dict:
    """Look up an order by its ID."""
    return ORDERS.get(order_id, {"error": "no such order"})


async def main():
    load_dotenv()
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
    observer = Observer.from_env("example-openai-agents", project="nomi-examples", agent="openai-agents")
    instrument(observer)  # once, at startup

    agent = Agent(
        name="Support agent",
        instructions="Answer questions about orders. Look the order up first.",
        model=os.environ.get("OPENAI_MODEL") or "gpt-5",
        tools=[lookup_order],
    )
    with observer.observe("answer_customer", workflow="support", group="conversation-1"):
        result = await Runner.run(agent, "Where is my order A-1001?", hooks=run_hooks(observer))
        observer.decision("answered", "order status given")

    print(result.final_output)
    observer.close(5)


if __name__ == "__main__":
    asyncio.run(main())
