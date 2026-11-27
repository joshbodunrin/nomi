"""Deterministic metadata-only onboarding. No models or application side effects."""

import argparse
import json
import uuid
from pathlib import Path

from nomi import (
    Client,
    Observer,
    declared_action,
    declared_context,
    declared_external_id,
)


def assignment(observer, assignment_id):

    with observer.observe(
        "assignment",
        lambda: {
            "agent_name": "onboarding-example",
            "run_context": declared_context(task_title="Sum a fixed fixture"),
            "external_ids": [
                declared_external_id("onboarding", "assignment", assignment_id)
            ],
        },
    ):
        with observer.observe(
            "sum_fixture",
            lambda: {
                "logical_action": declared_action("sum", "attempt-1", "execution"),
            },
        ):
            result = sum((1, 2, 3))
        with observer.observe(
            "disposition",
            lambda: {
                "run_context": declared_context(outcome="completed"),
            },
        ):
            pass
        return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--endpoint")
    parser.add_argument("--token-file", type=Path)
    parser.add_argument("--source")
    parser.add_argument("--disabled", action="store_true")
    args = parser.parse_args()
    if not args.disabled and not all((args.endpoint, args.token_file, args.source)):
        parser.error("supply --endpoint, --token-file and --source, or --disabled")
    assignment_id = "fixture-" + uuid.uuid4().hex
    observer = Observer.optional(
        lambda: Client(
            args.endpoint,
            args.token_file.read_text().strip(),
            "onboarding-example",
            capture_content=False,
        ),
        enabled=not args.disabled,
    )
    try:
        result = assignment(observer, assignment_id)
    finally:
        observer.close(timeout=5)
    print(
        json.dumps(
            {
                "synthetic": True,
                "assignment_id": assignment_id,
                "application_result": result,
                "expected_receiver_source": args.source,
                "delivery": observer.diagnostics(),
            }
        )
    )


if __name__ == "__main__":
    main()
