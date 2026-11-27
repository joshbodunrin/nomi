"""Deterministic local model endpoint for real-framework tests. No provider requests.

A script is a list of steps, one per model request, in order. A step is either
{"calls": [(name, arguments), ...]} (tool calls), {"text": "..."}, or {"status": 500}
(a failed request); {"text": ..., "stop": "max_tokens"} sets a cut-off reply's stop
reason. OpenAI Responses and Chat Completions and Anthropic Messages are served, each
streamed (server-sent events) when the request asks for it.
"""

import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Script:
    def __init__(self, steps):
        self.steps = list(steps)
        self.requests = []
        self.lock = threading.Lock()

    def next(self, path, body, headers=None):
        with self.lock:
            self.requests.append({"path": path, "body": body, "headers": headers or {}})
            index = len(self.requests) - 1
        return index, self.steps[index] if index < len(self.steps) else {"text": "done"}


def _usage_responses(index):
    return {
        "input_tokens": 100 + index,
        "input_tokens_details": {"cached_tokens": 0},
        "output_tokens": 10 + index,
        "output_tokens_details": {"reasoning_tokens": 0},
        "total_tokens": 110 + 2 * index,
    }


def responses_body(index, step, body):
    if "calls" in step:
        output = [
            {
                "type": "function_call",
                "id": f"fc_{index}_{n}",
                "call_id": f"call_{index}_{n}",
                "name": name,
                "arguments": json.dumps(arguments),
                "status": "completed",
            }
            for n, (name, arguments) in enumerate(step["calls"])
        ]
    else:
        output = [
            {
                "type": "message",
                "id": f"msg_{index}",
                "role": "assistant",
                "status": "completed",
                "content": [
                    {"type": "output_text", "text": step["text"], "annotations": []}
                ],
            }
        ]
    return {
        "id": f"resp_{index}",
        "object": "response",
        "created_at": int(time.time()),
        "model": "fixture-model-2026-01-01",
        "status": "completed",
        "error": None,
        "incomplete_details": None,
        "instructions": body.get("instructions"),
        "max_output_tokens": body.get("max_output_tokens"),
        "metadata": body.get("metadata") or {},
        "output": output,
        "parallel_tool_calls": True,
        "temperature": 1.0,
        "tool_choice": "auto",
        "tools": [],
        "top_p": 1.0,
        "usage": _usage_responses(index),
    }


def chat_body(index, step, body):
    if "calls" in step:
        message = {
            "role": "assistant",
            "content": None,
            "tool_calls": [
                {
                    "id": f"call_{index}_{n}",
                    "type": "function",
                    "function": {"name": name, "arguments": json.dumps(arguments)},
                }
                for n, (name, arguments) in enumerate(step["calls"])
            ],
        }
        finish = "tool_calls"
    else:
        message, finish = {"role": "assistant", "content": step["text"]}, "stop"
    return {
        "id": f"chatcmpl_{index}",
        "object": "chat.completion",
        "created": int(time.time()),
        "model": "fixture-model-2026-01-01",
        "choices": [{"index": 0, "message": message, "finish_reason": finish}],
        "usage": {
            "prompt_tokens": 100 + index,
            "completion_tokens": 10 + index,
            "total_tokens": 110 + 2 * index,
        },
    }


def anthropic_body(index, step, body):
    if "calls" in step:
        content = [
            {"type": "tool_use", "id": f"toolu_{index}_{n}", "name": name, "input": arguments}
            for n, (name, arguments) in enumerate(step["calls"])
        ]
        stop = "tool_use"
    else:
        content, stop = [{"type": "text", "text": step["text"]}], step.get("stop", "end_turn")
    return {
        "id": f"msg_{index}",
        "type": "message",
        "role": "assistant",
        "model": "fixture-model-2026-01-01",
        "content": content,
        "stop_reason": stop,
        "stop_sequence": None,
        "usage": {"input_tokens": 100 + index, "output_tokens": 10 + index},
    }


def anthropic_events(payload):
    start = dict(payload, content=[], stop_reason=None)
    start["usage"] = {"input_tokens": payload["usage"]["input_tokens"], "output_tokens": 1}
    yield "message_start", {"type": "message_start", "message": start}
    for i, block in enumerate(payload["content"]):
        if block["type"] == "text":
            yield "content_block_start", {"type": "content_block_start", "index": i, "content_block": {"type": "text", "text": ""}}
            delta = {"type": "text_delta", "text": block["text"]}
        else:
            yield "content_block_start", {"type": "content_block_start", "index": i, "content_block": dict(block, input={})}
            delta = {"type": "input_json_delta", "partial_json": json.dumps(block["input"])}
        yield "content_block_delta", {"type": "content_block_delta", "index": i, "delta": delta}
        yield "content_block_stop", {"type": "content_block_stop", "index": i}
    yield "message_delta", {
        "type": "message_delta",
        "delta": {"stop_reason": payload["stop_reason"], "stop_sequence": None},
        "usage": dict(payload["usage"]),
    }
    yield "message_stop", {"type": "message_stop"}


def chat_events(payload, body):
    choice = payload["choices"][0]
    message = choice["message"]
    base = {k: payload[k] for k in ("id", "object", "created", "model")}
    base["object"] = "chat.completion.chunk"
    delta = {"role": "assistant", "content": message["content"] or ""}
    if message.get("tool_calls"):
        delta["tool_calls"] = [dict(t, index=n) for n, t in enumerate(message["tool_calls"])]
    yield None, dict(base, choices=[{"index": 0, "delta": delta, "finish_reason": None}])
    yield None, dict(base, choices=[{"index": 0, "delta": {}, "finish_reason": choice["finish_reason"]}])
    if (body.get("stream_options") or {}).get("include_usage"):
        yield None, dict(base, choices=[], usage=payload["usage"])


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        # Every response carries a request ID, as the Anthropic API's do; Claude Code
        # reports it on its model-call spans and reply events.
        self.server.count += 1
        self.send_header("request-id", f"req_fixture_{self.server.count}")
        super().end_headers()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["content-length"])) or b"{}")
        path = self.path.split("?", 1)[0]  # Claude Code asks for /v1/messages?beta=true
        index, step = self.server.script.next(path, body, {k.lower(): v for k, v in self.headers.items()})
        if "status" in step:
            code, payload = (
                step["status"],
                {"error": {"message": "fixture failure", "type": "server_error"}},
            )
        elif path.endswith("/chat/completions"):
            code, payload = 200, chat_body(index, step, body)
            if body.get("stream"):
                return self._stream(chat_events(payload, body), done=True)
        elif path.endswith("/messages"):
            code, payload = 200, anthropic_body(index, step, body)
            if body.get("stream"):
                return self._stream(anthropic_events(payload))
        else:
            code, payload = 200, responses_body(index, step, body)
        data = json.dumps(payload).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


    def _stream(self, events, done=False):
        self.send_response(200)
        self.send_header("content-type", "text/event-stream")
        self.end_headers()
        for event, data in events:
            head = f"event: {event}\n" if event else ""
            self.wfile.write(f"{head}data: {json.dumps(data)}\n\n".encode())
        if done:
            self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()
        self.close_connection = True


class FixtureServer:
    def __init__(self, steps):
        self.script = Script(steps)
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.server.script = self.script
        self.server.count = 0
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    @property
    def base(self):
        return f"http://127.0.0.1:{self.server.server_address[1]}"

    @property
    def url(self):
        return f"http://127.0.0.1:{self.server.server_address[1]}/v1"

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.server.shutdown()
        self.server.server_close()
