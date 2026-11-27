"""The smallest custom agent loop that nomi records: one model call asks for a tool,
the tool runs, and a second model call answers. Run it with `python agent.py`."""

import json
import os

import anthropic
from dotenv import load_dotenv

from nomi import Observer

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}

TOOLS = [{
    "name": "lookup_order",
    "description": "Look up an order by its ID.",
    "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
}]


def lookup_order(order_id):
    return ORDERS.get(order_id, {"error": "no such order"})


def main():
    load_dotenv()
    model = os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-5-5"
    client = anthropic.Anthropic()
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
    observer = Observer.from_env("example-custom-loop", project="nomi-examples", agent="custom-loop")

    messages = [{"role": "user", "content": "Where is my order A-1001?"}]
    with observer.observe("answer_customer", workflow="support", group="conversation-1"):
        while True:
            reply = observer.anthropic(client.messages.create, dict(
                model=model, max_tokens=512, tools=TOOLS, messages=messages))
            messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in reply.content]})
            if reply.stop_reason != "tool_use":
                break
            results = []
            for block in reply.content:
                if block.type == "tool_use":
                    with observer.tool(block.name, block.input) as call:
                        output = lookup_order(**block.input)
                        call.result(output)
                    results.append({"type": "tool_result", "tool_use_id": block.id, "content": json.dumps(output)})
            messages.append({"role": "user", "content": results})
        observer.decision("answered", "order status given")

    print("".join(b.text for b in reply.content if b.type == "text"))
    observer.close(5)


if __name__ == "__main__":
    main()
