"""Small agents, one per route, run as their own process by test_never_affects_agent.

python agent_apps.py ROUTE   (manual | openai_agents | langchain | genai | genai_call |
                             pydantic_ai | adk)

The model is the fixture endpoint in APP_MODEL_URL (one tool call, then an answer).
nomi is on when APP_INSPECTOR_ENABLED=1 (the usual {prefix}_ variables); the GenAI
route also exports its own OpenTelemetry spans to OTEL_EXPORTER_OTLP_ENDPOINT, as an
application that sets its exporter up by hand does, whether or not nomi is on. The
genai_call route is the same app with nothing set at launch: nomi's one call
(`export_spans`) sets the exporter up. The pydantic_ai route is Pydantic AI itself and
the adk route Google ADK itself (AnthropicLlm), each set up by its one call
(`nomi.integrations.pydantic_ai.instrument`, `nomi.integrations.google_adk.instrument`),
again with no OTEL_* variable at launch. APP_FAULT breaks
nomi itself: "enqueue" (the client cannot queue anything) or "handler" (an adapter
handler raises past its own guard). APP_LINGER keeps the app working that many seconds
after its turn, before it closes nomi (work that outlasts nomi's request timeout). The
app prints its answer and exits 0. When a
release is being qualified (NOMI_QUALIFY_*, see qualify.py), the app accepts it as the
tests do, so the adapter is on.
"""

import asyncio
import os
import sys
import time

ROUTE = sys.argv[1]
URL = os.environ["APP_MODEL_URL"]
FAULT = os.environ.get("APP_FAULT", "")


def lookup_order(order_id: str) -> str:
    """Look up an order."""
    return f"order {order_id}: delivered"


def broken(*args, **kwargs):
    raise RuntimeError("nomi bug")


def break_nomi():
    if FAULT == "enqueue":
        from nomi.client import Client

        Client._enqueue = broken
    elif FAULT == "handler" and ROUTE == "openai_agents":
        from nomi.integrations import openai_agents

        openai_agents.Processor._span = broken
        openai_agents.Processor._state = broken
    elif FAULT == "handler" and ROUTE == "langchain":
        from nomi.integrations import langchain

        for name in ("on_chain_start", "on_chain_end", "on_chat_model_start", "on_llm_end", "on_tool_start", "on_tool_end"):
            setattr(langchain.InspectorCallbackHandler, name, broken)


def manual(observer):
    import anthropic

    client = anthropic.Anthropic(api_key="fixture", base_url=URL, max_retries=0)
    messages = [{"role": "user", "content": "where is A-1?"}]
    tools = [{"name": "lookup_order", "description": "Look up an order.",
              "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}}}]
    with observer.observe("turn"):
        while True:
            reply = observer.anthropic(client.messages.create, dict(
                model="claude-sonnet-5-5", max_tokens=64, messages=messages, tools=tools))
            messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in reply.content]})
            calls = [b for b in reply.content if b.type == "tool_use"]
            if not calls:
                return "".join(b.text for b in reply.content if b.type == "text")
            results = []
            for call in calls:
                with observer.tool(call.name, call.input) as handle:
                    out = lookup_order(**call.input)
                    handle.result(out)
                results.append({"type": "tool_result", "tool_use_id": call.id, "content": out})
            messages.append({"role": "user", "content": results})


def openai_agents(observer):
    from agents import Agent, OpenAIResponsesModel, Runner, function_tool
    from openai import AsyncOpenAI

    from nomi.integrations.openai_agents import instrument, run_hooks

    instrument(observer)
    model = OpenAIResponsesModel(model="gpt-5", openai_client=AsyncOpenAI(api_key="fixture", base_url=URL + "/v1", max_retries=0))
    agent = Agent(name="support", instructions="help", model=model, tools=[function_tool(lookup_order)])

    async def turn():
        with observer.observe("turn"):
            result = await Runner.run(agent, "where is A-1?", hooks=run_hooks(observer))
        return result.final_output

    return asyncio.run(turn())


def langchain(observer):
    from langchain.agents import create_agent
    from langchain_anthropic import ChatAnthropic
    from langchain_core.tools import tool

    from nomi.integrations.langchain import instrument

    instrument(observer)
    model = ChatAnthropic(model="claude-sonnet-5-5", api_key="fixture", base_url=URL, max_tokens=64, max_retries=0)
    agent = create_agent(model, [tool(lookup_order)])
    with observer.observe("turn"):
        state = agent.invoke({"messages": [{"role": "user", "content": "where is A-1?"}]})
    return state["messages"][-1].content


def genai(observer, by_call=False):
    # A framework that writes OpenTelemetry GenAI spans with the standard exporter.
    # By hand (the spans-only setup in nomi's docs): the app's own provider and
    # exporter, read from OTEL_* at launch, on in every run. By nomi's one call
    # (by_call): nothing at launch; the call makes the provider in every run and adds
    # the exporter when nomi is on.
    import anthropic
    from opentelemetry import trace
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    if by_call:
        from nomi.integrations.genai_spans import export_spans

        export_spans(observer)
        provider = trace.get_tracer_provider()
    else:
        provider = TracerProvider()
        provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
        trace.set_tracer_provider(provider)
    tracer = trace.get_tracer("framework")
    client = anthropic.Anthropic(api_key="fixture", base_url=URL, max_retries=0)
    messages = [{"role": "user", "content": "where is A-1?"}]
    tools = [{"name": "lookup_order", "description": "Look up an order.",
              "input_schema": {"type": "object", "properties": {"order_id": {"type": "string"}}}}]
    try:
        with observer.observe("turn"):
            while True:
                with tracer.start_as_current_span("chat claude-sonnet-5-5", attributes={"gen_ai.operation.name": "chat"}):
                    reply = client.messages.create(model="claude-sonnet-5-5", max_tokens=64, messages=messages, tools=tools)
                messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in reply.content]})
                calls = [b for b in reply.content if b.type == "tool_use"]
                if not calls:
                    return "".join(b.text for b in reply.content if b.type == "text")
                results = []
                for call in calls:
                    with tracer.start_as_current_span("execute_tool lookup_order", attributes={"gen_ai.operation.name": "execute_tool"}):
                        results.append({"type": "tool_result", "tool_use_id": call.id, "content": lookup_order(**call.input)})
                messages.append({"role": "user", "content": results})
    finally:
        provider.shutdown()


def pydantic_ai(observer):
    # Pydantic AI itself, set up by nomi's one call; nothing set at launch.
    from opentelemetry import trace
    from pydantic_ai import Agent
    from pydantic_ai.models.anthropic import AnthropicModel
    from pydantic_ai.providers.anthropic import AnthropicProvider

    from nomi.integrations.pydantic_ai import instrument

    instrument(observer)
    model = AnthropicModel("claude-sonnet-5-5", provider=AnthropicProvider(api_key="fixture", base_url=URL))
    agent = Agent(model, name="app", instructions="You answer order questions.", model_settings={"max_tokens": 64},
                  tools=[lookup_order])
    try:
        with observer.observe("turn"):
            return agent.run_sync("where is A-1?").output
    finally:
        provider = trace.get_tracer_provider()
        if hasattr(provider, "shutdown"):
            provider.shutdown()


def adk(observer):
    # Google ADK itself, set up by nomi's one call; nothing set at launch.
    os.environ.update(ANTHROPIC_BASE_URL=URL, ANTHROPIC_API_KEY="fixture")
    from google.adk.agents import LlmAgent
    from google.adk.models.anthropic_llm import AnthropicLlm
    from google.adk.runners import InMemoryRunner
    from google.genai import types
    from opentelemetry import trace

    from nomi.integrations.google_adk import instrument

    instrument(observer)
    agent = LlmAgent(name="app", model=AnthropicLlm(model="claude-sonnet-5-5"), instruction="You answer order questions.",
                     tools=[lookup_order])
    runner = InMemoryRunner(agent=agent, app_name="app")

    async def turn():
        session = await runner.session_service.create_session(app_name="app", user_id="u")
        text = ""
        message = types.Content(role="user", parts=[types.Part(text="where is A-1?")])
        async for event in runner.run_async(user_id="u", session_id=session.id, new_message=message):
            if event.is_final_response() and event.content and event.content.parts:
                text = "".join(p.text or "" for p in event.content.parts)
        return text

    try:
        with observer.observe("turn"):
            return asyncio.run(turn())
    finally:
        provider = trace.get_tracer_provider()
        if hasattr(provider, "shutdown"):
            provider.shutdown()


def main():
    from qualify import widen

    from nomi import Observer

    widen()
    break_nomi()
    observer = Observer.from_env("app", prefix="APP_INSPECTOR")
    try:
        answer = {"manual": manual, "openai_agents": openai_agents, "langchain": langchain, "genai": genai,
                  "genai_call": lambda o: genai(o, by_call=True), "pydantic_ai": pydantic_ai, "adk": adk}[ROUTE](observer)
        time.sleep(float(os.environ.get("APP_LINGER") or 0))
    finally:
        observer.close(timeout=5)
    print(answer)
    return 0


if __name__ == "__main__":
    sys.exit(main())
