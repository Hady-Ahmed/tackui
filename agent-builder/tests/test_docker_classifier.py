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


def test_mixed_chain_dead_end_cause_root_in_context_is_unavailable():
    # Fabricated mixed chaining (#327): `raise Wrapper(...) from Inner(...)`
    # executed INSIDE an `except RootError` block — __cause__ is a non-None
    # Inner whose own spine dead-ends with no docker text anywhere, while
    # __context__ holds the root (ConnectionRefusedError). The OLD
    # single-spine walk (`e = e.__cause__ or e.__context__`) follows the
    # cause first and never returns to the abandoned context branch, so it
    # would classify False here — this test fails on that walk. The BFS
    # over both links visits the context root and classifies True.
    inner = ValueError("unrelated inner failure with no docker signal")
    wrapper = DockerPyStyleError("wrapper text, also pattern-free")
    wrapper.__cause__ = inner
    wrapper.__context__ = ConnectionRefusedError(111, "Connection refused")
    # Premise check: the cause spine is really a dead end — Inner has no
    # further links, so the only path to the root is __context__.
    assert inner.__cause__ is None and inner.__context__ is None
    assert conftest.is_docker_unavailable(wrapper)


def test_mixed_chain_neither_branch_has_docker_text_is_not_unavailable():
    # Premise inversion (#327): the same mixed shape, but NEITHER branch
    # carries docker text — the exhaustive walk must not invent matches.
    # The context node is the #326 bare-permission residual (no socket
    # path, no refused/aborted wording), which fails loudly today; the
    # walk widening must not resurrect it.
    wrapper = DockerPyStyleError("nothing to see here")
    wrapper.__cause__ = ValueError("inner, also pattern-free")
    wrapper.__context__ = OSError(13, "Permission denied", "/tmp/cache/x")
    assert not conftest.is_docker_unavailable(wrapper)


def test_socket_permission_denied_is_unavailable():
    # Docker running but unreachable to THIS caller is still unavailable
    # to you. Real orderings of socket path vs the phrase (#326): str
    # (OSError) with a filename renders the path after ("[Errno 13]
    # Permission denied: '/var/run/docker.sock'"), the daemon's message
    # renders it after too ("permission denied while trying to connect
    # to the Docker daemon socket at unix:///var/run/docker.sock"), and
    # CLI-style connect errors render it before ("dial unix
    # /var/run/docker.sock: connect: permission denied"). The bare
    # PermissionError WITHOUT the socket path no longer classifies —
    # pinned by the two not-unavailable tests below.
    with_path = PermissionError(13, "Permission denied", "/var/run/docker.sock")
    assert conftest.is_docker_unavailable(with_path)
    daemon = DockerPyStyleError(
        "403 Server Error for http+docker://localhost/v1.43/version: "
        'Forbidden ("permission denied while trying to connect to the '
        'Docker daemon socket at unix:///var/run/docker.sock")'
    )
    assert conftest.is_docker_unavailable(daemon)
    cli_style = DockerPyStyleError(
        "dial unix /var/run/docker.sock: connect: permission denied"
    )
    assert conftest.is_docker_unavailable(cli_style)


def test_docker_py_tuple_wrapped_socket_permission_is_unavailable():
    # The dominant real-world socket-permission rendering: docker-py
    # embeds the raw PermissionError in a tuple it str()-renders into
    # the wrapper message ("...('Connection aborted.', PermissionError
    # (13, 'Permission denied'))"). The text carries no docker.sock
    # path, so this classifies via the pre-existing `connection aborted`
    # alternative — pinned so the flagship real case survives any future
    # tightening of that pattern (#326 review).
    err = DockerPyStyleError(
        "Error while fetching server API version: "
        "('Connection aborted.', PermissionError(13, 'Permission denied'))"
    )
    assert conftest.is_docker_unavailable(err)


def test_local_cache_dir_permission_denied_is_not_unavailable():
    # A local, non-Docker permission failure — testcontainers tripping on
    # a tmp/cache dir — must NOT classify as docker-unavailable, else the
    # clean-skip path swallows it locally with a false "no socket
    # permission" note (#326). str(OSError) with a filename renders the
    # path after the phrase, and nothing docker-related co-occurs.
    err = OSError(13, "Permission denied", "/home/x/.cache/testcontainers/xyz")
    assert (
        str(err) == "[Errno 13] Permission denied: '/home/x/.cache/testcontainers/xyz'"
    )
    assert not conftest.is_docker_unavailable(err)


def test_daemon_permission_denied_error_response_is_unavailable():
    # Daemon-side denials ride the pre-existing "error response from
    # daemon" pattern — the socket-scoping of the "permission denied"
    # text (#326) must not drop them even when the text carries no
    # socket path.
    err = DockerPyStyleError(
        "500 Server Error for http+docker://localhost/v1.43/containers/create: "
        'Internal Server Error ("error response from daemon: error creating '
        "mount source path '/data': mkdir /data: permission denied\")"
    )
    assert conftest.is_docker_unavailable(err)


def test_bare_permission_denied_without_socket_context_is_not_unavailable():
    # The documented residual (#326): a "Permission denied" text with
    # neither the socket path nor refused/aborted wording — e.g. a
    # wrapper surfacing only the bare errno rendering — no longer
    # classifies. Locally that environment fails loudly instead of
    # skipping (the safe direction: a skip can never mask a healthy-
    # daemon failure); CI re-raises unconditionally either way.
    err = DockerPyStyleError(
        "Error while fetching server API version: [Errno 13] Permission denied"
    )
    assert not conftest.is_docker_unavailable(err)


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
