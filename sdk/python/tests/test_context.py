import unittest

from nomi import declared_action, declared_context


class ContextTests(unittest.TestCase):
    def test_policy_and_limits(self):
        c = declared_context(task_title="Review", outcome="escalation", reason="secret")
        self.assertNotIn("reason", c)
        self.assertEqual(c["reason_state"], "omitted")
        self.assertEqual(
            declared_context(reason="redacted", capture_sensitive=True)["reason"],
            "redacted",
        )
        with self.assertRaises(ValueError):
            declared_context(task_title="x" * 129)
        self.assertEqual(
            declared_action("edit", "retry", "admission", result="rejected")[
                "attempt_id"
            ],
            "retry",
        )
        with self.assertRaises(ValueError):
            declared_action("edit", "1", "guessed")


def test_context_survives_metadata_only_operation():
    from test_framework import client

    with client() as c:
        observed = []
        c.lifecycle = lambda *args: observed.append(args[4])
        c.completed = lambda *args, **kwargs: observed.append(args[5])
        with c.operation(
            "task",
            run_context=declared_context(outcome="escalation", reason="private"),
            logical_action=declared_action("a", "1", "admission", result="rejected"),
        ):
            pass
        assert len(observed) == 2
        for metadata in observed:
            assert metadata["run_context"]["reason_state"] == "omitted"
            assert "reason" not in metadata["run_context"]
            assert metadata["run_context"]["outcome"] == "escalation"
            assert metadata["content_policy"] == "metadata_only"
            assert metadata["logical_action"]["result"] == "rejected"


def test_scoped_links_effects_and_separate_explanation_policy():
    import json

    from test_framework import client

    from nomi import declared_external_id, declared_run_link

    ref = declared_external_id("app", "assignment", "old")
    assert declared_run_link("recovery_of", ref)["target"] == ref
    assert (
        declared_action("a", "2", "support", result="reused", reuse_of=ref)["reuse_of"]
        == ref
    )
    with unittest.TestCase().assertRaises(ValueError):
        declared_action("a", "2", "support", result="reused")
    with unittest.TestCase().assertRaises(ValueError):
        declared_action(
            "a",
            "2",
            "support",
            result="reused",
            reuse_of=ref,
            effect={"state": "committed", "authority": "owner", "reference": "receipt"},
        )
    with client() as c:
        rows = []
        c._enqueue = lambda kind, payload: rows.append((kind, payload))
        with c.observe("assignment"):
            c.explain("developer_decision", "approved brief", capture_sensitive=True)
        explanations = [
            json.loads(p)
            for k, p in rows
            if k == "lifecycle" and json.loads(p)["kind"] == "explanation"
        ]
        assert explanations[0]["metadata"]["content"]["text"] == "approved brief"
        assert c.capture_content is False
