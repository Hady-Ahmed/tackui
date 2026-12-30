import os
import socket
import ssl

from pytds import NonMarsConnection, lcid, tds_base, tls
from pytds.row_strategies import tuple_row_strategy
from pytds.tds_socket import _TdsSocket

from data_sources.connections import CONNECT_TIMEOUT, QUERY_TIMEOUT, DataSourceEndpointError, NetworkSettings


def connect_mssql(settings: NetworkSettings, password: str, address: str) -> NonMarsConnection:
    # pytds.connect follows TDS server redirects by opening a new, unchecked
    # socket. Use its TDS login on the validated socket and reject redirects.
    login = tds_base._TdsLogin()
    login.client_host_name = socket.gethostname()[:128]
    login.server_name = settings.host
    login.port = settings.port
    login.user_name = settings.username
    login.password = password
    login.database = settings.database
    login.app_name = "TackUI Data sources"
    login.library = "Python TDS Library"
    login.pid = os.getpid()
    login.client_lcid = lcid.LANGID_ENGLISH_US
    login.option_flag2 = tds_base.TDS_ODBC_ON
    login.bytes_to_unicode = True
    login.connect_timeout = CONNECT_TIMEOUT
    login.query_timeout = QUERY_TIMEOUT
    login.enc_flag = tds_base.PreLoginEnc.ENCRYPT_NOT_SUP
    if settings.tls:
        cafile = ssl.get_default_verify_paths().cafile
        if not cafile:
            raise DataSourceEndpointError("A system certificate store is required.")
        login.cafile = cafile
        login.tls_ctx = tls.create_context(cafile)
        login.enc_flag = tds_base.PreLoginEnc.ENCRYPT_ON

    sock = socket.create_connection((address, settings.port), timeout=CONNECT_TIMEOUT)
    try:
        tds = _TdsSocket(sock=sock, login=login, row_strategy=tuple_row_strategy, autocommit=True)
        if tds.login() is not None:
            raise DataSourceEndpointError("Connect directly to the database rather than a routing endpoint.")
        sock.settimeout(QUERY_TIMEOUT)
        return NonMarsConnection(pooling=False, key=(), tds_socket=tds)
    except BaseException:
        sock.close()
        raise
