"""The PowerShell that reads classic Outlook's calendar (app/calendar_outlook._SCRIPT), checked as text: the run
itself needs Outlook on Windows (docs/pc-session-audit.md)."""

import tests  # noqa: F401 - keeps the real user data out of reach (see tests/__init__.py)
import unittest

from app import calendar_outlook


class OutlookScriptTest(unittest.TestCase):
    def test_sorted_before_the_recurrences_are_included(self):
        # Outlook's documentation: Sort('[Start]') first, then IncludeRecurrences (found in an audit)
        s = calendar_outlook._SCRIPT
        self.assertLess(s.index("$items.Sort('[Start]')"), s.index("$items.IncludeRecurrences = $true"))
        self.assertLess(s.index("$items.IncludeRecurrences = $true"), s.index("$items.Restrict("))

    def test_one_appointment_that_cannot_be_read_is_left_out(self):
        s = calendar_outlook._SCRIPT
        loop = s[s.index("foreach ($a in $found) {"):s.index("ConvertTo-Json")]
        self.assertLess(loop.index("try {"), loop.index("$a.AllDayEvent"))
        self.assertIn("} catch { continue }", loop)

    def test_the_dates_of_the_filter_are_checked(self):
        """Found in a user's log: ToString('g') gave month/day while Outlook read day/month, and the calendar found
        meetings only on the days that read the same both ways. The region's own format goes first, the others
        follow until what Outlook gives lies in the span, and nothing outside the span is kept."""
        s = calendar_outlook._SCRIPT
        self.assertNotIn("$from = (Get-Date).Date.AddDays(-__BACK__).ToString('g')", s)
        self.assertLess(s.index("sShortDate"), s.index("@('g', $cur)"))
        self.assertIn("'dd.MM.yyyy HH:mm'", s)
        self.assertIn("'MM/dd/yyyy hh:mm tt', $inv", s)
        loop = s[s.index("foreach ($a in $found) {"):s.index("ConvertTo-Json")]
        self.assertLess(loop.index("if ($s -lt $fromD -or $s -gt $toD) { continue }"), loop.index("$out += "))
        self.assertIn("$inRange * 5 -ge $seen * 4", loop)
        self.assertIn("items = @($best)", s)
        # a long span tries every format and keeps the fullest (a bound misread inside it gave a part, all in range)
        self.assertIn("if (__LONG__ -eq 0 -and $inRange -gt 0", loop)
        self.assertIn("$tried.ContainsKey($filter)", s)
        self.assertIn("$s.ToString('yyyy-MM-ddTHH:mm:ss', $inv)", s)  # whatever the culture, read by fromisoformat

    def test_every_placeholder_is_filled(self):
        import inspect

        src = inspect.getsource(calendar_outlook.fetch)
        for name in ("__BACK__", "__AHEAD__", "__MAX__", "__LONG__"):
            self.assertIn(name, calendar_outlook._SCRIPT)
            self.assertIn(f'replace("{name}"', src)

    def test_the_format_used_is_logged_once(self):
        import contextlib
        import io
        import json

        calendar_outlook._last_format = None
        text = json.dumps({"me": "", "fmt": "dd.MM.yyyy H:mm", "items": []})
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            calendar_outlook._note_format(text)
            calendar_outlook._note_format(text)
        self.assertEqual(buf.getvalue().count("dd.MM.yyyy H:mm"), 1)


if __name__ == "__main__":
    unittest.main()
