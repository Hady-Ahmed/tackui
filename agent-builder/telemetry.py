"""Only code locations and fixed operational labels leave the service."""
import asyncio
import logging
import os
import re
from contextvars import ContextVar
from pathlib import Path

import sentry_sdk


def scrub_event(event, hint):
    if isinstance((hint.get("exc_info") or (None, None, None))[1], (asyncio.CancelledError, GeneratorExit)):
        return None
    input_tags = event.get("tags") or {}
    operation = input_tags.get("tackui.operation")
    if operation not in {"agent_stream", "agent_dispatch", "knowledge_ingest", "knowledge_storage"}:
        operation = None

    tags = {"tackui.runtime": "agent-builder"}
    if operation:
        tags["tackui.operation"] = operation
    provider_slug = input_tags.get("tackui.model_provider")
    if operation == "agent_stream" and isinstance(provider_slug, str) and re.fullmatch(r"[a-z][a-z0-9-]{0,63}", provider_slug):
        tags["tackui.model_provider"] = provider_slug

    values = []
    for exc in (event.get("exception") or {}).get("values", []):
        frames = []
        for frame in (exc.get("stacktrace") or {}).get("frames", []):
            filename = Path(frame.get("filename") or "").name
            function = frame.get("function")
            frames.append({
                "filename": filename if re.fullmatch(r"[A-Za-z0-9_.-]+\.py", filename) else None,
                "function": function if isinstance(function, str) and re.fullmatch(r"[\w<>]{1,80}", function) else None,
                "lineno": frame.get("lineno"),
                "in_app": frame.get("in_app"),
            })
        values.append({
            "type": exc.get("type") if exc.get("type") in {
                "TypeError", "RuntimeError", "ValueError", "OperationalError",
                "ConnectionError", "TimeoutError", "RunStreamFailure",
            } else "Error",
            "value": operation or "Unexpected AgentOS error",
            "stacktrace": {"frames": frames},
        })

    method = (event.get("request") or {}).get("method")
    return {
        **{key: event[key] for key in ("event_id", "timestamp", "platform", "environment", "release") if key in event},
        "level": "error",
        "tags": tags,
        **({"request": {"method": method}} if method in {"GET", "POST", "PUT", "PATCH", "DELETE"} else {}),
        **({"exception": {"values": values}} if values else {"message": operation or "Unexpected AgentOS error"}),
    }


def init_telemetry():
    dsn = os.getenv("SENTRY_DSN")
    if dsn:
        from sentry_sdk.integrations.fastapi import FastApiIntegration
        from sentry_sdk.integrations.logging import LoggingIntegration
        from sentry_sdk.integrations.starlette import StarletteIntegration

        sentry_sdk.init(
            dsn=dsn,
            environment=os.getenv("SENTRY_ENVIRONMENT", os.getenv("RAILWAY_ENVIRONMENT", "production")),
            traces_sample_rate=0.0,
            send_default_pii=False,
            include_local_variables=False,
            max_breadcrumbs=0,
            before_send=scrub_event,
            # Provider SDK integrations capture handled errors before the run
            # can classify them and may capture the same failure again on retry.
            auto_enabling_integrations=False,
            integrations=[
                FastApiIntegration(),
                StarletteIntegration(),
                LoggingIntegration(level=None, event_level=None, sentry_logs_level=None),
            ],
        )


def capture_failure(error, operation, *, provider_slug=None):
    with sentry_sdk.new_scope() as scope:
        scope.set_tag("tackui.operation", operation)
        if provider_slug:
            scope.set_tag("tackui.model_provider", provider_slug)
        return sentry_sdk.capture_exception(error)


_private_run = ContextVar("private_agent_run", default=False)


def mute_run_logs():
    return _private_run.set(True)


def restore_run_logs(token):
    try:
        _private_run.reset(token)
    except ValueError:
        # A cancelled response may close the generator in another task's context.
        pass


class PrivateRunLogFilter(logging.Filter):
    def filter(self, record):
        return not _private_run.get()


def protect_run_logs():
    from agno.utils.log import agent_logger, team_logger, workflow_logger

    privacy_filter = PrivateRunLogFilter()
    for logger in (agent_logger, team_logger, workflow_logger):
        logger.addFilter(privacy_filter)
