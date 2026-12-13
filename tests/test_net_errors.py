import socket
import unittest

from app.net_errors import NO_CONNECTION, download_failure, no_connection


class LocalEntryNotFoundError(FileNotFoundError):
    """As huggingface_hub names it."""


class NoConnectionTest(unittest.TestCase):
    """Without the internet a download failed with a library's message (found on a PC): the user is told it is
    the connection."""

    def test_onnx_asr_without_the_network(self):
        # onnx-asr 0.13 raises its own error, from huggingface_hub's, which came from the failed name lookup
        try:
            try:
                try:
                    raise socket.gaierror(11001, "getaddrinfo failed")
                except OSError as e:
                    raise LocalEntryNotFoundError("Cannot find the requested files in the disk cache") from e
            except LocalEntryNotFoundError:
                raise FileNotFoundError("File '<missing files in local snapshot>' not found in path "
                                        "'istupakov/gigaam-v4-onnx'.")
        except FileNotFoundError as e:
            self.assertEqual(download_failure(e), NO_CONNECTION)

    def test_whisper_without_the_network(self):
        self.assertTrue(no_connection(OSError(11002, "getaddrinfo failed")))
        self.assertEqual(download_failure(RuntimeError("[Errno 11002] getaddrinfo failed")), NO_CONNECTION)

    def test_other_errors_keep_their_words(self):
        e = OSError(28, "No space left on device")
        self.assertEqual(download_failure(e), str(e))
        self.assertFalse(no_connection(ValueError("bad checksum")))


class DownloadMessageTest(unittest.TestCase):
    def test_settings_show_the_reason(self):
        from unittest import mock

        from app import asr_onnx

        def fail(_):
            raise FileNotFoundError("File '<missing files in local snapshot>' not found in path 'x'.")

        with mock.patch.object(asr_onnx, "ensure_package"), mock.patch.object(asr_onnx, "fetch", fail), \
             mock.patch.object(asr_onnx, "is_installed", return_value=False), \
             mock.patch.object(asr_onnx, "download_progress", return_value=0), \
             mock.patch.dict(asr_onnx._downloads, {}, clear=True):
            with self.assertRaises(FileNotFoundError):
                asr_onnx.ensure_downloaded("gigaam-v4", lambda pct: None)
            self.assertEqual(asr_onnx._downloads["gigaam-v4"]["error"], NO_CONNECTION)


if __name__ == "__main__":
    unittest.main()
