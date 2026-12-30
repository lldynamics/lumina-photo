#!/usr/bin/env python3
"""
Companion system tray helper for Lumina Photo (自己用的一个相册) on Linux desktops.
Communicates over newline-delimited JSON on stdin/stdout with scripts/start.mjs.
Exits with code 75 when running headless or when no supported GUI tray backend exists.
"""

from __future__ import annotations

import json
import logging
import os
import signal
import subprocess
import sys
import threading
from pathlib import Path

EXIT_UNAVAILABLE = 75
MAX_LINE_BYTES = 262_144
log = logging.getLogger("lumina.tray")


def has_display() -> bool:
    return bool(os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY"))


def resolve_icon_path(cli_icon: str | None) -> str | None:
    candidates = []
    if cli_icon:
        candidates.append(Path(cli_icon))
    script_dir = Path(__file__).resolve().parent
    candidates.append(script_dir.parent / "assets" / "tray-icon.png")
    candidates.append(script_dir.parent / "assets" / "app-icon.png")
    for candidate in candidates:
        if candidate.is_file():
            return str(candidate)
    return None


def detect_backend():
    if not has_display():
        return None, {}

    is_wayland = bool(os.environ.get("WAYLAND_DISPLAY"))

    try:
        import gi  # type: ignore

        gi.require_version("Gtk", "3.0")
        from gi.repository import Gdk, GLib, Gtk  # type: ignore

        ok, _ = Gtk.init_check([])
        if not ok:
            raise RuntimeError("GTK display unavailable")

        try:
            gi.require_version("AyatanaAppIndicator3", "0.1")
            from gi.repository import AyatanaAppIndicator3 as Indicator  # type: ignore

            return "ayatana", {
                "Gtk": Gtk,
                "Gdk": Gdk,
                "GLib": GLib,
                "Indicator": Indicator,
            }
        except Exception:
            log.debug("Ayatana tray backend unavailable")

        try:
            gi.require_version("AppIndicator3", "0.1")
            from gi.repository import AppIndicator3 as Indicator  # type: ignore

            return "appindicator", {
                "Gtk": Gtk,
                "Gdk": Gdk,
                "GLib": GLib,
                "Indicator": Indicator,
            }
        except Exception:
            log.debug("AppIndicator tray backend unavailable")

        if not is_wayland and hasattr(Gtk, "StatusIcon"):
            return "gtk_status_icon", {"Gtk": Gtk, "Gdk": Gdk, "GLib": GLib}
    except Exception:
        log.debug("GTK tray backend unavailable")

    for pkg in ("PyQt6", "PyQt5"):
        try:
            qtwidgets = __import__(f"{pkg}.QtWidgets", fromlist=["QApplication", "QSystemTrayIcon", "QMenu"])
            qtgui = __import__(f"{pkg}.QtGui", fromlist=["QIcon", "QAction"])
            qtcore = __import__(f"{pkg}.QtCore", fromlist=["QObject", "QTimer"])
            qaction = getattr(qtgui, "QAction", None) or getattr(qtwidgets, "QAction")
            sig_attr = "pyqtSignal"
            return pkg.lower(), {
                "QApplication": qtwidgets.QApplication,
                "QSystemTrayIcon": qtwidgets.QSystemTrayIcon,
                "QMenu": qtwidgets.QMenu,
                "QIcon": qtgui.QIcon,
                "QAction": qaction,
                "QtCore": qtcore,
                "sig_attr": sig_attr,
            }
        except Exception:
            log.debug("Qt tray backend unavailable")

    return None, {}


def notify(message: str) -> None:
    # Notifications never include addresses, filesystem paths or error details.
    def deliver():
        try:
            subprocess.run(["notify-send", "自己用的一个相册", message], timeout=5,
                           stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        except (OSError, subprocess.TimeoutExpired):
            log.debug("Desktop notification unavailable")
    threading.Thread(target=deliver, daemon=True).start()


class TrayState:
    def __init__(self) -> None:
        self.status = "starting"
        self.port = None
        self.open_url = None
        self.local_url = None
        self.lan_url = None
        self.mdns_url = None
        self.public_url = None
        self.tailscale_url = None
        self.lan_addresses = []
        self.data_dir = None
        self.log_file = None
        self.autostart = False
        self.tray_login_available = False
        self.error = None
        self.autostart_error = None
        self.pending_feedback = None
        self.copied_feedback = None
        self.quitting = False

    def apply(self, msg: dict, announce=notify) -> str | None:
        msg_type = msg.get("type")
        if msg_type in ("shutdown", "alreadyRunning"):
            return msg_type
        if "status" in msg and msg["status"]:
            self.status = msg["status"]
        if msg.get("port") is not None:
            self.port = msg["port"]
        self.open_url = msg.get("openUrl") or msg.get("url")
        self.local_url = msg.get("localUrl")
        self.lan_url = msg.get("lanUrl")
        self.mdns_url = msg.get("mdnsUrl")
        self.public_url = msg.get("publicUrl")
        self.tailscale_url = msg.get("tailscaleUrl")
        if isinstance(msg.get("lanAddresses"), list):
            self.lan_addresses = msg["lanAddresses"]
        if msg.get("dataDir") is not None:
            self.data_dir = msg.get("dataDir")
        if msg.get("logFile") is not None:
            self.log_file = msg.get("logFile")
        if msg.get("autostart") is not None:
            self.autostart = bool(msg["autostart"])
        if "autostartError" in msg:
            self.autostart_error = msg["autostartError"]
            if self.autostart_error:
                announce("开机自启设置失败，可从托盘复制完整报错")
        self.tray_login_available = msg.get("trayLoginAvailable") is True
        if "trayLoginCopied" in msg:
            announce("已复制本机一次性凭据，60 秒内粘贴到本机相册登录页" if msg["trayLoginCopied"]
                     else "凭据复制失败，请检查本机登录方式或剪贴板")
        if "copyResult" in msg and self.pending_feedback:
            announce(self.pending_feedback if msg["copyResult"] else "复制失败，请检查剪贴板工具")
            self.pending_feedback = None
        if self.status == "error" and msg.get("error") and self.error != msg["error"]:
            announce("相册服务异常，可从托盘复制完整报错或重启服务")
        self.error = msg.get("error")
        return None

    def status_title(self) -> str:
        if self.quitting:
            return "◐ 自己用的一个相册 · 正在安全关闭..."
        if self.status == "running":
            if self.port:
                return f"● 自己用的一个相册 · 运行中 (端口 {self.port})"
            return "● 自己用的一个相册 · 运行中"
        if self.status == "building":
            return "◐ 正在检查并构建前端资源..."
        if self.status == "restarting":
            return "◐ 正在重启相册服务..."
        if self.status == "error":
            return "▲ 服务启动失败"
        return "◐ 正在启动相册服务..."

    def subtitle(self) -> str | None:
        if self.status == "error" and self.error:
            err = str(self.error).strip()
            return "  原因: " + (err[:65] + "..." if len(err) > 68 else err)
        if self.status == "running" and self.open_url:
            return f"  地址: {self.open_url}"
        return None


def build_menu_spec(state: TrayState) -> list[tuple]:
    entries: list[tuple] = [("disabled", state.status_title())]
    sub = state.subtitle()
    if sub:
        entries.append(("disabled", sub))
    for label, error in [("服务", state.error), ("开机自启", state.autostart_error)]:
        if error:
            entries.append(("copy", f"复制{label}完整报错", str(error), "已复制完整报错", not state.quitting))
    if state.copied_feedback:
        entries.append(("disabled", f"✓ {state.copied_feedback}"))

    entries.append(("separator",))
    entries.append(
        (
            "action",
            "打开相册",
            "open",
            None,
            state.status == "running" and bool(state.open_url) and not state.quitting,
        )
    )

    entries.append(("action", "软件更新…", "updates", None,
                    state.status == "running" and bool(state.open_url) and not state.quitting))

    if state.status == "running" and state.tray_login_available:
        entries.append(("action", "复制初次登录凭据（仅本机，60 秒）", "copyTrayLogin", None, not state.quitting))

    if state.local_url:
        entries.append(
            ("copy", f"复制本机地址 ({state.local_url})", state.local_url, "已复制本机地址", not state.quitting)
        )

    remote_added = False
    if state.public_url:
        remote_added = True
        entries.append(
            ("copy", f"复制公网地址 ({state.public_url})", state.public_url, "已复制公网地址", not state.quitting)
        )

    addresses = [a for a in state.lan_addresses if isinstance(a, dict) and a.get("url")]
    if len(addresses) > 1 and state.lan_url:
        remote_added = True
        entries.append(("addresses", "复制局域网地址", [
            (f"{a.get('interfaceName') or '局域网'} · {a['url']}", a["url"]) for a in addresses
        ], not state.quitting))
    elif state.lan_url:
        remote_added = True
        first_lan = state.lan_addresses[0] if state.lan_addresses else None
        iface = first_lan.get("interfaceName") if isinstance(first_lan, dict) else None
        suffix = f" · {iface}" if iface else ""
        entries.append(
            ("copy", f"复制局域网地址 ({state.lan_url}{suffix})", state.lan_url, "已复制局域网地址", not state.quitting)
        )
    elif state.mdns_url:
        remote_added = True
        entries.append(
            ("copy", f"复制局域网域名 ({state.mdns_url})", state.mdns_url, "已复制局域网域名", not state.quitting)
        )

    if state.tailscale_url:
        remote_added = True
        entries.append(
            ("copy", f"复制 Tailscale 地址 ({state.tailscale_url})", state.tailscale_url, "已复制 Tailscale 地址", not state.quitting)
        )

    if state.status == "running" and not remote_added:
        entries.append(("disabled", "  局域网未开放（当前仅限本机访问）"))

    entries.extend(
        [
            ("separator",),
            ("check", "开机自动启动", "toggleAutostart", state.autostart, not state.quitting),
            ("action", "打开数据目录", "openDataDir", None, not state.quitting and bool(state.data_dir)),
            ("action", "查看运行日志", "openLogs", None, not state.quitting),
            ("separator",),
            ("action", "重启服务", "restart", None, not state.quitting and state.status in ("running", "error")),
            ("action", "退出相册", "quit", None, not state.quitting),
        ]
    )
    return entries


def send_action(payload: dict) -> None:
    try:
        sys.stdout.write(json.dumps(payload, ensure_ascii=True) + "\n")
        sys.stdout.flush()
    except Exception:
        log.debug("Tray action pipe unavailable")


def start_stdin_reader(on_message, on_eof) -> None:
    def reader() -> None:
        try:
            stream = getattr(sys.stdin, "buffer", sys.stdin)
            ending = b"\n" if stream is not sys.stdin else "\n"
            while True:
                line = stream.readline(MAX_LINE_BYTES + 1)
                if not line:
                    on_eof()
                    return
                if len(line) > MAX_LINE_BYTES and not line.endswith(ending):
                    while True:
                        rest = stream.readline(MAX_LINE_BYTES)
                        if not rest or rest.endswith(ending):
                            break
                    continue
                text = line.strip()
                if not text:
                    continue
                try:
                    data = json.loads(text)
                    if isinstance(data, dict):
                        on_message(data)
                except Exception:
                    continue
        except Exception:
            on_eof()

    thread = threading.Thread(target=reader, daemon=True)
    thread.start()


def run_gtk_tray(backend_name: str, mods: dict, icon_path: str | None) -> int:
    announce = notify
    Gtk = mods["Gtk"]
    Gdk = mods["Gdk"]
    GLib = mods["GLib"]
    Indicator = mods.get("Indicator")

    state = TrayState()
    updating = {"flag": False}
    menu = Gtk.Menu()
    status_icon = None
    indicator = None

    if Indicator is not None:
        icon_name = icon_path or "image-x-generic"
        indicator = Indicator.Indicator.new(
            "lumina-photo",
            icon_name,
            Indicator.IndicatorCategory.APPLICATION_STATUS,
        )
        if icon_path:
            indicator.set_icon_full(icon_path, "自己用的一个相册")
        indicator.set_status(Indicator.IndicatorStatus.ACTIVE)
        indicator.set_menu(menu)
    else:
        if icon_path:
            status_icon = Gtk.StatusIcon.new_from_file(icon_path)
        else:
            status_icon = Gtk.StatusIcon.new_from_icon_name("image-x-generic")
        status_icon.set_visible(True)

    def copy_url(url: str, feedback: str) -> None:
        copied = False
        if not os.environ.get("WAYLAND_DISPLAY"):
            try:
                clipboard = Gtk.Clipboard.get(Gdk.SELECTION_CLIPBOARD)
                clipboard.set_text(url, -1)
                clipboard.store()
                copied = True
            except Exception:
                copied = False
        if not copied:
            state.pending_feedback = feedback
            send_action({"action": "copyUrl", "url": url})
            return
        announce(feedback)
        state.copied_feedback = feedback
        rebuild_menu()

        def clear_feedback():
            if state.copied_feedback == feedback:
                state.copied_feedback = None
                rebuild_menu()
            return False

        GLib.timeout_add(2500, clear_feedback)

    def add_disabled(label: str) -> None:
        item = Gtk.MenuItem(label=label)
        item.set_sensitive(False)
        menu.append(item)

    def add_action(label: str, cb, enabled: bool = True) -> None:
        item = Gtk.MenuItem(label=label)
        item.set_sensitive(enabled)
        if enabled:
            item.connect("activate", lambda *_: cb())
        menu.append(item)

    def on_restart():
        if state.quitting or state.status not in ("running", "error"):
            return
        state.status = "restarting"
        rebuild_menu()
        send_action({"action": "restart"})

    def on_quit():
        if state.quitting:
            return
        state.quitting = True
        rebuild_menu()
        send_action({"action": "quit"})
        # The supervisor sends shutdown after the server closes, or EOF on exit.

    def dispatch_action(action: str) -> None:
        if action == "restart":
            on_restart()
        elif action == "quit":
            on_quit()
        else:
            send_action({"action": action})

    def rebuild_menu() -> None:
        updating["flag"] = True
        try:
            for child in menu.get_children():
                menu.remove(child)

            def on_toggle_autostart(*_):
                if updating["flag"]:
                    return
                send_action({"action": "toggleAutostart"})

            for spec in build_menu_spec(state):
                kind = spec[0]
                if kind == "disabled":
                    add_disabled(spec[1])
                elif kind == "separator":
                    menu.append(Gtk.SeparatorMenuItem())
                elif kind == "addresses":
                    _, label, addresses, enabled = spec
                    parent = Gtk.MenuItem(label=label)
                    parent.set_sensitive(enabled)
                    submenu = Gtk.Menu()
                    for title, url in addresses:
                        item = Gtk.MenuItem(label=title)
                        item.connect("activate", lambda _, u=url: copy_url(u, "已复制局域网地址"))
                        submenu.append(item)
                    parent.set_submenu(submenu)
                    menu.append(parent)
                elif kind == "copy":
                    _, label, url, feedback, enabled = spec
                    add_action(label, lambda u=url, fb=feedback: copy_url(u, fb), enabled=enabled)
                elif kind == "check":
                    _, label, _action, checked, enabled = spec
                    autostart_item = Gtk.CheckMenuItem(label=label)
                    autostart_item.set_active(bool(checked))
                    autostart_item.set_sensitive(enabled)
                    autostart_item.connect("toggled", on_toggle_autostart)
                    menu.append(autostart_item)
                elif kind == "action":
                    _, label, action, _extra, enabled = spec
                    add_action(label, lambda a=action: dispatch_action(a), enabled=enabled)

            menu.show_all()

            if status_icon is not None:
                status_icon.set_tooltip_text(state.status_title())
        finally:
            updating["flag"] = False

    if status_icon is not None:
        def on_popup(_icon, button, activate_time):
            menu.popup(None, None, None, None, button, activate_time)

        status_icon.connect("activate", lambda *_: send_action({"action": "open"}) if state.status == "running" else None)
        status_icon.connect("popup-menu", on_popup)

    def handle_msg(msg: dict):
        ctrl = state.apply(msg, announce)
        if ctrl in ("shutdown", "alreadyRunning"):
            Gtk.main_quit()
            return False
        rebuild_menu()
        return False

    rebuild_menu()
    start_stdin_reader(
        lambda data: GLib.idle_add(handle_msg, data),
        lambda: GLib.idle_add(lambda: (Gtk.main_quit(), False)[1]),
    )

    try:
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGINT, lambda *_: (Gtk.main_quit(), False)[1])
        GLib.unix_signal_add(GLib.PRIORITY_DEFAULT, signal.SIGTERM, lambda *_: (Gtk.main_quit(), False)[1])
    except Exception:
        log.debug("GLib signal registration unavailable")

    Gtk.main()
    return 0


def run_qt_tray(_backend_name: str, mods: dict, icon_path: str | None) -> int:
    QApplication = mods["QApplication"]
    QSystemTrayIcon = mods["QSystemTrayIcon"]
    QMenu = mods["QMenu"]
    QIcon = mods["QIcon"]
    QAction = mods["QAction"]
    QtCore = mods["QtCore"]
    sig_factory = getattr(QtCore, mods["sig_attr"])

    app = QApplication(sys.argv[:1])
    app.setQuitOnLastWindowClosed(False)

    if not QSystemTrayIcon.isSystemTrayAvailable():
        return EXIT_UNAVAILABLE

    class Bridge(QtCore.QObject):
        msg_signal = sig_factory(dict)
        eof_signal = sig_factory()

    bridge = Bridge()
    state = TrayState()
    menu = QMenu()
    actions_ref = []

    icon = QIcon(icon_path) if icon_path else QIcon.fromTheme("image-x-generic")
    tray = QSystemTrayIcon(icon)
    tray.setContextMenu(menu)
    tray.show()

    def announce(message):
        if tray.supportsMessages():
            tray.showMessage("自己用的一个相册", message)
        else:
            notify(message)

    trigger = getattr(QSystemTrayIcon, "ActivationReason", QSystemTrayIcon).Trigger
    tray.activated.connect(lambda reason: send_action({"action": "open"})
                           if reason == trigger and state.status == "running" and not state.quitting else None)

    def copy_url(url: str, feedback: str) -> None:
        copied = False
        if not os.environ.get("WAYLAND_DISPLAY"):
            try:
                cb = app.clipboard()
                if cb is not None:
                    cb.setText(url)
                    copied = True
            except Exception:
                copied = False
        if not copied:
            state.pending_feedback = feedback
            send_action({"action": "copyUrl", "url": url})
            return
        announce(feedback)
        state.copied_feedback = feedback
        rebuild_menu()

        def clear_cb():
            if state.copied_feedback == feedback:
                state.copied_feedback = None
                rebuild_menu()

        QtCore.QTimer.singleShot(2500, clear_cb)

    def add_disabled(text: str) -> None:
        act = QAction(text, menu)
        act.setEnabled(False)
        actions_ref.append(act)
        menu.addAction(act)

    def add_action(text: str, cb, enabled: bool = True, checked: bool | None = None) -> None:
        act = QAction(text, menu)
        act.setEnabled(enabled)
        if checked is not None:
            act.setCheckable(True)
            act.setChecked(checked)
        if enabled:
            act.triggered.connect(lambda _=False: cb())
        actions_ref.append(act)
        menu.addAction(act)

    def on_restart():
        if state.quitting or state.status not in ("running", "error"):
            return
        state.status = "restarting"
        rebuild_menu()
        send_action({"action": "restart"})

    def on_quit():
        if state.quitting:
            return
        state.quitting = True
        rebuild_menu()
        send_action({"action": "quit"})
        # Keep the event loop responsive until shutdown or EOF.

    def dispatch_action(action: str) -> None:
        if action == "restart":
            on_restart()
        elif action == "quit":
            on_quit()
        else:
            send_action({"action": action})

    def rebuild_menu() -> None:
        menu.clear()
        actions_ref.clear()
        tray.setToolTip(state.status_title())

        for spec in build_menu_spec(state):
            kind = spec[0]
            if kind == "disabled":
                add_disabled(spec[1])
            elif kind == "separator":
                menu.addSeparator()
            elif kind == "addresses":
                _, label, addresses, enabled = spec
                submenu = menu.addMenu(label)
                submenu.setEnabled(enabled)
                actions_ref.append(submenu)
                for title, url in addresses:
                    item = submenu.addAction(title)
                    item.triggered.connect(lambda _=False, u=url: copy_url(u, "已复制局域网地址"))
                    actions_ref.append(item)
            elif kind == "copy":
                _, label, url, feedback, enabled = spec
                add_action(label, lambda u=url, fb=feedback: copy_url(u, fb), enabled=enabled)
            elif kind == "check":
                _, label, action, checked, enabled = spec
                add_action(label, lambda a=action: dispatch_action(a), enabled=enabled, checked=bool(checked))
            elif kind == "action":
                _, label, action, _extra, enabled = spec
                add_action(label, lambda a=action: dispatch_action(a), enabled=enabled)

    def on_msg(msg: dict) -> None:
        ctrl = state.apply(msg, announce)
        if ctrl in ("shutdown", "alreadyRunning"):
            app.quit()
            return
        rebuild_menu()

    bridge.msg_signal.connect(on_msg)
    bridge.eof_signal.connect(app.quit)

    rebuild_menu()
    start_stdin_reader(
        lambda data: bridge.msg_signal.emit(data),
        lambda: bridge.eof_signal.emit(),
    )

    stop_requested = [False]

    def handle_stop_signal(*_):
        stop_requested[0] = True

    signal.signal(signal.SIGINT, handle_stop_signal)
    signal.signal(signal.SIGTERM, handle_stop_signal)

    # Periodic check lets Python process POSIX signals safely without emitting Qt signals from signal context.
    signal_timer = QtCore.QTimer()
    signal_timer.timeout.connect(lambda: app.quit() if stop_requested[0] else None)
    signal_timer.start(200)

    return app.exec()


def main() -> int:
    check_only = "--check" in sys.argv
    cli_icon = None
    if "--icon" in sys.argv:
        idx = sys.argv.index("--icon")
        if idx + 1 < len(sys.argv):
            cli_icon = sys.argv[idx + 1]

    backend_name, mods = detect_backend()
    if check_only:
        if backend_name is None:
            return EXIT_UNAVAILABLE
        print(backend_name)
        return 0

    if backend_name is None:
        return EXIT_UNAVAILABLE

    icon_path = resolve_icon_path(cli_icon)
    if backend_name in ("ayatana", "appindicator", "gtk_status_icon"):
        return run_gtk_tray(backend_name, mods, icon_path)
    return run_qt_tray(backend_name, mods, icon_path)


if __name__ == "__main__":
    sys.exit(main())
