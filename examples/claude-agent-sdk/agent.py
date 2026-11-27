"""The smallest Claude Agent SDK agent that nomi records: one query() that calls one
in-process tool. Run it with `python agent.py`.

Model calls, the prompt and the reply are recorded from the Claude Code program's own
telemetry (instrument switches the prompt and reply export on); the tool call is
recorded by nomi's adapter in this process. Both land in one run."""

import asyncio
import json
import os
from pathlib import Path

from claude_agent_sdk import ClaudeAgentOptions, ResultMessage, create_sdk_mcp_server, query, tool
from dotenv import load_dotenv

from nomi import Observer
from nomi.integrations.claude_agent_sdk import instrument

# Made-up data: the one order this example knows about.
ORDERS = {"A-1001": {"item": "Desk lamp", "status": "shipped", "total": 42.00}}


@tool("lookup_order", "Look up an order by its ID.", {"order_id": str})
async def lookup_order(args):
    order = ORDERS.get(args["order_id"], {"error": "no such order"})
    return {"content": [{"type": "text", "text": json.dumps(order)}]}


def claude_code_env():
    """Settings for the Claude Code program the SDK starts. Its traces go to nomi's
    receiver when NOMI_ENABLED=1."""
    env = {"CLAUDE_CONFIG_DIR": str(Path(__file__).resolve().parent / ".claude-agent")}
    if os.environ.get("NOMI_ENABLED") == "1":
        token = Path(os.environ["NOMI_TOKEN_FILE"]).read_text().strip()
        env.update(
            CLAUDE_CODE_ENABLE_TELEMETRY="1",
            CLAUDE_CODE_ENHANCED_TELEMETRY_BETA="1",
            OTEL_TRACES_EXPORTER="otlp",
            OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf",
            OTEL_EXPORTER_OTLP_ENDPOINT=os.environ["NOMI_ENDPOINT"],
            # Claude Code needs a literal space here, not %20.
            OTEL_EXPORTER_OTLP_HEADERS=f"Authorization=Bearer {token}",
        )
    return env


async def main():
    load_dotenv()
    # Reads NOMI_ENABLED, NOMI_ENDPOINT and NOMI_TOKEN_FILE. Off, it does nothing.
    observer = Observer.from_env("example-claude-agent-sdk", project="nomi-examples", agent="claude-agent-sdk")

    options = instrument(observer, ClaudeAgentOptions(
        model=os.environ.get("ANTHROPIC_MODEL") or "claude-sonnet-5-5",
        system_prompt="Answer questions about orders. Look the order up first.",
        tools=[],  # only the tool below: no files, shell or web
        mcp_servers={"shop": create_sdk_mcp_server("shop", tools=[lookup_order])},
        allowed_tools=["mcp__shop__lookup_order"],
        permission_mode="dontAsk",
        setting_sources=[],
        max_turns=4,
        env=claude_code_env(),
    ))
    answer = None
    with observer.observe("answer_customer", workflow="support", group="conversation-1"):
        async for message in query(prompt="Where is my order A-1001?", options=options):
            if isinstance(message, ResultMessage):
                answer = message.result
        observer.decision("answered", "order status given")

    print(answer)
    observer.close(5)


if __name__ == "__main__":
    asyncio.run(main())
