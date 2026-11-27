import json

from nomi import Client


def test_async_losses_reported_as_running_total(monkeypatch):
    sent, up = [], {"ok": False}

    def send(self, kind, payload):
        if up["ok"]:
            sent.append((kind, payload))
        return up["ok"]

    monkeypatch.setattr(Client, "_send", send)
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0, batch_size=1)
    with c.observe("while_down"):
        pass
    c.flush(2)
    lost = c.diagnostics()["lost_since_boot"]
    assert lost >= 2  # start event and completed span were undelivered
    up["ok"] = True
    with c.observe("after_recovery"):
        pass
    c.flush(2)
    reports = [json.loads(p) for k, p in sent if k == "lifecycle" and json.loads(p)["kind"] == "producer"]
    assert len(reports) == 1
    loss = reports[0]["metadata"]["coverage_loss"]
    assert loss["lost_since_boot"] == lost and loss["basis"] == "async_dropped_or_undelivered"
    assert reports[0]["metadata"]["client_durable"] is False
    # Nothing new was lost, so no further report.
    with c.observe("steady"):
        pass
    c.flush(2)
    assert sum(1 for k, p in sent if k == "lifecycle" and json.loads(p)["kind"] == "producer") == 1
    c.close(1)


def test_queue_drop_counts_as_loss():
    c = Client("http://127.0.0.1:1", "x" * 32, "fixture", retries=0, max_event_bytes=1024, max_queue_bytes=1024)
    assert c._enqueue("lifecycle", b"x" * 2000) is False
    assert c.diagnostics()["lost_since_boot"] == 1
    c.close(0.1)
