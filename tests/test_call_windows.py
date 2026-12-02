import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest
from unittest import mock

from app import meeting_watch, screen_capture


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


if __name__ == "__main__":
    unittest.main()
