"""Offline real Runner execution. No provider requests or credentials."""

import asyncio

from agents import Agent, RunConfig, Runner, function_tool
from agents.exceptions import UserError
from agents.items import ModelResponse
from agents.models.interface import Model
from agents.tracing import generation_span
from agents.usage import Usage
from openai.types.responses import (
    ResponseFunctionToolCall,
    ResponseOutputMessage,
    ResponseOutputText,
)


class FakeModel(Model):
    def __init__(self, tool=None):
        self.tool = tool
        self.calls = 0

    async def get_response(
        self,
        system_instructions,
        input,
        model_settings,
        tools,
        output_schema,
        handoffs,
        tracing,
        **kwargs,
    ):
        with generation_span(
            model="deterministic-fake", disabled=tracing.is_disabled()
        ) as span:
            self.calls += 1
            if tracing.include_data():
                span.span_data.input = [{"role": "user", "content": "fixture-input"}]
            if self.tool and self.calls == 1:
                output = [
                    ResponseFunctionToolCall(
                        type="function_call",
                        name=self.tool,
                        arguments="{}",
                        call_id="fixture-call",
                        id="fixture-item",
                    )
                ]
            else:
                output = [
                    ResponseOutputMessage(
                        type="message",
                        id="fixture-message",
                        role="assistant",
                        status="completed",
                        content=[
                            ResponseOutputText(
                                type="output_text",
                                text="fixture-answer",
                                annotations=[],
                            )
                        ],
                    )
                ]
            if tracing.include_data():
                span.span_data.output = [x.model_dump() for x in output]
            span.span_data.usage = {
                "input_tokens": 9007199254740993,
                "output_tokens": 1,
            }
            return ModelResponse(
                output=output,
                usage=Usage(input_tokens=2, output_tokens=1, total_tokens=3),
                response_id="fixture-response",
            )

    async def stream_response(self, *args, **kwargs):
        raise NotImplementedError("streaming not in tested subset")
        yield


async def scenario(kind, *, disabled=False, content=True, entered=None):
    calls = []

    async def work():
        calls.append("work")
        if entered:
            entered.set()
        if kind in ("cancel", "timeout", "kill"):
            await asyncio.Event().wait()
        if kind in ("handled", "propagated"):
            raise ValueError("fixture-tool-error")
        if kind == "nested":
            result = await Runner.run(
                Agent(name="inner", model=FakeModel()), "fixture-input"
            )
            return result.final_output
        return "fixture-tool-result"

    tool = (
        function_tool(work, failure_error_function=None)
        if kind == "propagated"
        else function_tool(work)
    )
    model = FakeModel(None if kind == "model" else tool.name)
    agent = Agent(
        name="fixture-agent", model=model, tools=[] if kind == "model" else [tool]
    )
    config = RunConfig(tracing_disabled=disabled, trace_include_sensitive_data=content)

    async def run():
        return await Runner.run(agent, "fixture-input", run_config=config)

    outcome = "success"
    try:
        if kind == "timeout":
            await asyncio.wait_for(run(), timeout=0.5)  # the tool blocks; the timeout cancels it mid-call
        elif kind == "cancel":
            task = asyncio.create_task(run())
            while not calls:
                await asyncio.sleep(0)
            task.cancel()
            await task
        else:
            result = await run()
            outcome = result.final_output
    except asyncio.CancelledError:
        outcome = "CancelledError"
    except (TimeoutError, UserError) as exc:
        outcome = type(exc).__name__
    return {"outcome": outcome, "tool_calls": calls, "model_calls": model.calls}
