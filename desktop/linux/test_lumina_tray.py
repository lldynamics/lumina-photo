"""Headless tray checks. No desktop, clipboard or real supervisor is used."""
from pathlib import Path
import runpy
import unittest

tray = runpy.run_path(str(Path(__file__).with_name("lumina-tray.py")))
TrayState = tray["TrayState"]
menu = tray["build_menu_spec"]


class TrayTests(unittest.TestCase):
    def test_multihomed_addresses_and_shutdown(self):
        state = TrayState()
        addresses = [{"url": "http://192.0.2.1", "interfaceName": "eth0"},
                     {"url": "http://192.0.2.2", "interfaceName": "wlan0"}]
        msg = {"status": "running", "lanUrl": addresses[0]["url"], "lanAddresses": addresses}
        state.apply(msg)
        choices = next(row for row in menu(state) if row[0] == "addresses")
        self.assertEqual([item[1] for item in choices[2]], [a["url"] for a in addresses])
        state.quitting = True
        self.assertIsNone(state.apply(msg))
        self.assertFalse(next(row for row in menu(state) if row[0] == "addresses")[3])
        self.assertIn("正在安全关闭", state.status_title())
        self.assertEqual(state.apply({"type": "shutdown"}), "shutdown")

    def test_notifications_have_no_details_but_menu_retains_errors(self):
        state = TrayState()
        alerts = []
        error = "private test path " * 12
        msg = {"status": "error", "error": error}
        state.apply(msg, alerts.append)
        state.apply(msg, alerts.append)
        state.apply({**msg, "autostartError": "private test file"}, alerts.append)
        self.assertEqual(len(alerts), 2)
        self.assertNotIn("private", "".join(alerts))
        self.assertIn(error, [row[2] for row in menu(state) if row[0] == "copy"])
        self.assertIn("private test file", [row[2] for row in menu(state) if row[0] == "copy"])
        state.apply({"status": "running", "autostartError": None}, alerts.append)
        self.assertFalse(any("完整报错" in row[1] for row in menu(state) if row[0] == "copy"))

    def test_tray_login_only_when_available(self):
        state = TrayState()
        alerts = []
        for status, available in [("starting", True), ("running", False), ("running", True), ("error", True)]:
            state.apply({"status": status, "trayLoginAvailable": available}, alerts.append)
            shown = [row for row in menu(state) if row[0] == "action" and row[2] == "copyTrayLogin"]
            self.assertEqual(len(shown), int(status == "running" and available))
        state.apply({"status": "running", "trayLoginCopied": True}, alerts.append)
        self.assertIn("60 秒", alerts[-1])
        state.apply({"trayLoginCopied": False}, alerts.append)
        self.assertIn("失败", alerts[-1])

    def test_clipboard_reply_reports_failure(self):
        state = TrayState()
        alerts = []
        for result in [False, True]:
            state.pending_feedback = "已复制"
            state.apply({"copyResult": result}, alerts.append)
            self.assertIsNone(state.pending_feedback)
        self.assertIn("失败", alerts[0])
        self.assertEqual(alerts[1], "已复制")


if __name__ == "__main__":
    unittest.main()
