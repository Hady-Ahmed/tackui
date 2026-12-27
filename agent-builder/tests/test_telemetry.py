import asyncio
import json

from telemetry import scrub_event


def test_event_drops_private_fields_and_keeps_the_operation_and_location():
    marker = "synthetic-private-data@example.test"
    safe = scrub_event({
        "event_id": "fixture",
        "tags": {"tackui.operation": "agent_stream", "tackui.model_provider": "azure-openai-responses", "private": marker},
        "request": {"method": "POST", "headers": {"Authorization": marker}, "data": marker},
        "breadcrumbs": {"values": [{"message": marker}]},
        "user": {"email": marker},
        "exception": {"values": [{
            "type": "RuntimeError", "value": marker,
            "stacktrace": {"frames": [{
                "filename": "/srv/dispatcher.py", "function": "_stream_component_run",
                "lineno": 30, "vars": {"value": marker}, "context_line": marker,
            }]},
        }]},
    }, {})
    assert marker not in json.dumps(safe)
    assert safe["tags"] == {
        "tackui.runtime": "agent-builder",
        "tackui.operation": "agent_stream",
        "tackui.model_provider": "azure-openai-responses",
    }
    assert safe["exception"]["values"][0]["stacktrace"]["frames"][0]["filename"] == "dispatcher.py"


def test_invalid_provider_tag_is_dropped():
    safe = scrub_event({"tags": {
        "tackui.operation": "agent_stream",
        "tackui.model_provider": "synthetic-private-data@example.test",
    }}, {})
    assert "tackui.model_provider" not in safe["tags"]


def test_cancellation_is_dropped():
    assert scrub_event({}, {"exc_info": (asyncio.CancelledError, asyncio.CancelledError(), None)}) is None


def test_rejected_saved_key_is_wire_safe_and_does_not_report(monkeypatch):
    from ag_ui.core import EventType, RunErrorEvent
    import dispatcher
    from models import MODEL_API_KEY_REJECTED

    def unexpected_report(*args):
        raise AssertionError("An expected credential rejection must not report")

    monkeypatch.setattr(dispatcher, "capture_failure", unexpected_report)
    event = dispatcher._sanitize_wire_event(RunErrorEvent(
        type=EventType.RUN_ERROR,
        code=MODEL_API_KEY_REJECTED,
        message="synthetic provider secret",
        raw_event={"private": "synthetic internal data"},
    ))
    assert event.code == MODEL_API_KEY_REJECTED
    assert event.message == "The model provider rejected your saved API key."
    assert event.raw_event is None
