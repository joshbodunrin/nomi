"""Offline parcel-routing runtime. Run directly; no credentials or provider needed."""

from types import SimpleNamespace

from nomi import Observer


def route(observer, parcel):
    with observer.observe(
        "assignment", lambda: {"run_context": {"task_title": "Route fixture parcel"}}
    ) as task:
        response = observer.responses(
            lambda **args: SimpleNamespace(
                model="fixture-v1",
                id="fixture-response",
                status="completed",
                usage=SimpleNamespace(input_tokens=7, output_tokens=2, total_tokens=9),
            ),
            {"model": "fixture-v1"},
            metadata=lambda: {"type": "response"},
        )
        with observer.observe("tool", lambda: {"name": "lookup_postcode"}):
            destination = {"12345": "north"}[parcel]
        observer.update(lambda: {"run_context": {"outcome": "routed"}}, scope=task)
        return destination, response.model


if __name__ == "__main__":
    assert route(Observer(), "12345") == ("north", "fixture-v1")
    failed = Observer.optional(
        lambda: (_ for _ in ()).throw(ValueError("fixture setup failure"))
    )
    assert route(failed, "12345") == ("north", "fixture-v1")
    print(
        "Disabled and failed initialization preserve fixture result; no live provider or delivery verification."
    )
