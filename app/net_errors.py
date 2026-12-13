"""
What a failed download tells the user: no connection reads as such, not as a library's message.

Without the internet a GigaAM v4 download (onnx-asr through huggingface_hub) failed with
«File '<missing files in local snapshot>' not found in path 'istupakov/gigaam-v4-onnx'» and a Whisper one with
«[Errno 11002] getaddrinfo failed» (found on a PC, 2026-12-13): the user could not tell it was the network.
"""

import socket

NO_CONNECTION = "нет связи с huggingface.co: интернет недоступен или сайт заблокирован"

# Messages of the libraries (huggingface_hub, httpx, requests, urllib3, onnx-asr) when the server is not reached
_SIGNS = ("getaddrinfo", "missing files in local snapshot", "failed to establish a new connection",
          "name or service not known", "temporary failure in name resolution", "connection refused",
          "connection reset", "connecterror", "connecttimeout", "read timed out", "timed out", "max retries exceeded",
          "network is unreachable", "no route to host", "offline mode is enabled", "cannot find the requested files",
          "outgoing traffic has been disabled", "proxyerror")
_TYPES = ("LocalEntryNotFoundError", "OfflineModeIsEnabled", "ConnectError", "ConnectTimeout", "ConnectionError",
          "ProxyError", "ReadTimeout", "Timeout", "TimeoutException", "NetworkError", "MaxRetryError")


def no_connection(e: BaseException) -> bool:
    """The error, or one it came from, says the server was not reached."""
    seen = set()
    while e is not None and id(e) not in seen:
        seen.add(id(e))
        if isinstance(e, (socket.gaierror, socket.timeout, ConnectionError, TimeoutError)):
            return True
        if any(type(e).__name__ == t or t in [c.__name__ for c in type(e).__mro__] for t in _TYPES):
            return True
        text = str(e).lower()
        if any(s in text for s in _SIGNS):
            return True
        e = e.__cause__ or e.__context__
    return False


def download_failure(e: BaseException) -> str:
    """The reason shown after «Не удалось скачать модель …:» and in Settings beside the model."""
    return NO_CONNECTION if no_connection(e) else str(e)
