"""Generic metadata-only declarations; call with an already configured nomi.

No provider calls, external actions, edits or external requests are performed here.
"""

from nomi import (
    declared_action,
    declared_context,
    declared_external_id,
    declared_run_link,
)


def coding_fixture(inspector):
    with inspector.operation(
        "assignment",
        agent_name="coding-assistant",
        external_ids=[
            declared_external_id("coding-example", "assignment", "edit-review")
        ],
        run_context=declared_context(task_title="Review proposed edit"),
    ):
        # Two technical spans describe one rejection. Identity, not parentage,
        # correlates them. A retry has a fresh attempt identity.
        for name in ("gateway", "adapter"):
            try:
                with inspector.operation(
                    name,
                    logical_action=declared_action(
                        "edit-1", "attempt-1", "admission", result="rejected"
                    ),
                ):
                    raise ValueError("synthetic rejection")
            except ValueError:
                pass
        with inspector.operation(
            "retry",
            logical_action=declared_action(
                "edit-1", "attempt-2", "execution", result="completed"
            ),
        ):
            pass
        with inspector.operation(
            "retained_result",
            logical_action=declared_action(
                "edit-1",
                "attempt-3",
                "support",
                result="reused",
                reuse_of=declared_external_id(
                    "coding-example", "receipt", "edit-1-attempt-2"
                ),
            ),
        ):
            pass
        with inspector.operation(
            "disposition",
            run_context=declared_context(
                outcome="no-change",
                reason="No change was needed",
                capture_sensitive=True,
            ),
        ):
            pass


def support_fixture(inspector):
    with inspector.operation(
        "assignment",
        agent_name="support-assistant",
        external_ids=[
            declared_external_id("support-example", "assignment", "ticket-42")
        ],
        run_relationships=[
            declared_run_link(
                "recovery_of",
                declared_external_id("support-example", "assignment", "ticket-prior"),
            )
        ],
        run_context=declared_context(task_title="Review support request"),
    ):
        with inspector.operation(
            "disposition",
            run_context=declared_context(
                outcome="escalation",
                reason="Requires application owner review",
                evidence_refs="ticket:synthetic-42",
                capture_sensitive=True,
            ),
        ):
            pass
