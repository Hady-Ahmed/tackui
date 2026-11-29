"""Unit tests for the docker-unavailability classifier.

``conftest.is_docker_unavailable`` decides which container-start failures may
skip the real-Postgres fixture locally: ONLY "this environment can't reach a
usable Docker daemon" (daemon down, socket missing, no socket permission).
A failed container start on a HEALTHY daemon must never classify as
unavailable, so a skip can never mask a broken probe (#229). These are
pure-function tests — no fixtures, no Docker.
"""

import conftest


class DockerPyStyleError(Exception):
    """docker-py exception shape (message text is what matters)."""


def refusal_chain():
    """A requests-style wrapper (``__cause__``) around the raw socket error.

    The wrapper's own text is pattern-free — the match must come from the
    chain, or the test would pass even with the cause walk deleted (the
    wrapper message embedding the refused text would match at the top
    level).
    """
    err = ConnectionError("the daemon endpoint request failed")
    err.__cause__ = ConnectionRefusedError(111, "Connection refused")
    return err


def test_connection_refused_wrapper_is_unavailable():
    assert conftest.is_docker_unavailable(refusal_chain())


def test_docker_exception_with_context_only_root_is_unavailable():
    # docker-py raises DockerException WITHOUT `from`, so the root socket
    # error is reachable only via __context__ — the walk must cover it.
    # The wrapper text is pattern-free: with a __cause__-only walk (or no
    # walk at all) this would classify False and the test would fail.
    err = DockerPyStyleError("Error while fetching server API version")
    err.__context__ = ConnectionRefusedError(111, "Connection refused")
    assert err.__cause__ is None
    assert conftest.is_docker_unavailable(err)


def test_socket_permission_denied_is_unavailable():
    # Docker running but unreachable to THIS caller is still unavailable
    # to you. Python str(OSError) renders "[Errno 13] Permission denied" —
    # never the EACCES/EPERM token — so the text pattern is what fires.
    assert conftest.is_docker_unavailable(PermissionError(13, "Permission denied"))


def test_port_clash_on_healthy_daemon_is_not_unavailable():
    err = DockerPyStyleError(
        '500 Server Error for http+docker://localhost/v1.43/containers/create: '
        'Internal Server Error ("driver failed programming external connectivity '
        "on endpoint pgvector: Bind for 0.0.0.0:5432 failed: port is already "
        'allocated")'
    )
    assert not conftest.is_docker_unavailable(err)


def test_image_pull_failure_is_not_unavailable():
    err = DockerPyStyleError(
        '404 Client Error for http+docker://localhost/v1.43/images/create?tag=latest: '
        'Not Found ("pull access denied for no-such-image, repository does not '
        'exist or may require authorization: authorization required")'
    )
    assert not conftest.is_docker_unavailable(err)


def test_unrelated_bug_is_not_unavailable():
    assert not conftest.is_docker_unavailable(ValueError("a plain library bug"))
