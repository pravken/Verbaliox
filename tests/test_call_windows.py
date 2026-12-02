import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import ctypes
import unittest
from ctypes import wintypes
from unittest import mock

from app import call_watch, meeting_watch, procstat, screen_capture

RPC_E_CHANGED_MODE = -2147417850  # 0x80010106 as the int ctypes returns


class MeetingWindowTest(unittest.TestCase):
    """«Экран: окно встречи»: a minimized Teams meeting window has no picture for gdigrab, the whole screen stands in."""

    def _window(self, minimized):
        with mock.patch.object(screen_capture, "supported", return_value=True), \
                mock.patch.object(meeting_watch, "current", return_value={"title": "Планёрка"}), \
                mock.patch.object(meeting_watch, "teams_windows", return_value=[(16, "Планёрка | Microsoft Teams")]), \
                mock.patch.object(screen_capture, "list_windows", return_value=[]), \
                mock.patch.object(screen_capture, "_minimized", return_value=minimized):
            return screen_capture.meeting_window()

    def test_a_minimized_meeting_window_is_not_recorded(self):
        self.assertEqual(self._window(True), "")

    def test_the_meeting_window_shown_is_recorded(self):
        self.assertEqual(self._window(False), "Планёрка | Microsoft Teams")


class ComBalanceTest(unittest.TestCase):
    """Every CoInitializeEx that succeeds is undone by its CoUninitialize: the watcher calls it every 2 s."""

    def _run(self, hr):
        windll = mock.Mock()
        windll.ole32.CoInitializeEx.return_value = hr
        windll.ole32.CoCreateInstance.return_value = 1  # no audio devices to enumerate
        with mock.patch.object(call_watch.sys, "platform", "win32"), mock.patch.object(ctypes, "windll", windll, create=True):
            self.assertEqual(call_watch.capturing_processes(), [])
        return windll.ole32.CoUninitialize.call_count

    def test_initialized_here_is_uninitialized(self):
        self.assertEqual(self._run(0), 1)

    def test_already_initialized_is_uninitialized_once_too(self):
        self.assertEqual(self._run(1), 1)

    def test_another_apartment_is_left_alone(self):
        self.assertEqual(self._run(RPC_E_CHANGED_MODE), 0)


class ImageNameTest(unittest.TestCase):
    """The process handle stays a whole HANDLE: a value above 32 bits reaches QueryFullProcessImageNameW and
    CloseHandle as it is."""

    def test_a_64_bit_handle_is_kept_and_closed(self):
        handle = wintypes.HANDLE(0x1_2345_6788)
        windll = mock.Mock()
        seen = []

        def query(h, flags, buf, size):
            seen.append(h.value)
            buf.value = "C:\\Users\\demo\\AppData\\Local\\Microsoft\\Teams\\MS-Teams.exe"
            return 1

        windll.kernel32.QueryFullProcessImageNameW.side_effect = query
        with mock.patch.object(procstat.sys, "platform", "win32"), mock.patch.object(ctypes, "windll", windll, create=True), \
                mock.patch.object(procstat, "_open", return_value=handle):
            self.assertEqual(procstat.image_name(4242), "ms-teams.exe")
        self.assertEqual(seen, [0x1_2345_6788])
        windll.kernel32.CloseHandle.assert_called_once_with(handle)

    def test_a_process_that_cannot_be_opened_has_no_name(self):
        with mock.patch.object(procstat.sys, "platform", "win32"), mock.patch.object(procstat, "_open", return_value=None):
            self.assertEqual(procstat.image_name(4242), "")


if __name__ == "__main__":
    unittest.main()
