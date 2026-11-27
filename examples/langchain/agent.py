"""The smallest LangChain agent that nomi records: one agent call that uses one tool.
Run it with `python agent.py`."""

import os

from dotenv import load_dotenv
from langchain.agents import create_agent
from langchain_anthropic import ChatAnthropic
from langchain_core.tools import tool

from nomi import Observer
from nomi.integrations.langchain import instrument

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}


@tool
def lookup_order(order_id: str) -> dict:
    """Look up an order by its ID."""
    return ORDERS.get(order_id, {"error": "no such order"})


def main():
    load_dotenv()
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
    observer = Observer.from_env("example-langchain", project="nomi-examples", agent="langchain")
    instrument(observer)  # once, at startup; reaches every chain, agent and graph

    model = ChatAnthropic(model=os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-5-5", max_tokens=512)
    agent = create_agent(model, [lookup_order], system_prompt="Answer questions about orders. Look the order up first.")
    with observer.observe("answer_customer", workflow="support", group="conversation-1"):
        state = agent.invoke({"messages": [{"role": "user", "content": "Where is my order A-1001?"}]})
        observer.decision("answered", "order status given")

    print(state["messages"][-1].text)
    observer.close(5)


if __name__ == "__main__":
    main()
