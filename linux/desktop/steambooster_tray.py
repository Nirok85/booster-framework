#!/usr/bin/env python3
"""SteamBooster Linux system tray launcher and status monitor."""

from __future__ import annotations

import argparse
import os
import shutil
import signal
import subprocess
import sys
import urllib.request
from pathlib import Path

try:
    from PyQt5.QtCore import QProcess, QTimer, Qt
    from PyQt5.QtGui import QColor, QFont, QIcon, QPainter, QPixmap
    from PyQt5.QtWidgets import (
        QAction,
        QApplication,
        QCheckBox,
        QHBoxLayout,
        QLabel,
        QMainWindow,
        QMenu,
        QMessageBox,
        QPlainTextEdit,
        QPushButton,
        QSystemTrayIcon,
        QVBoxLayout,
        QWidget,
    )
except ImportError as exc:
    sys.stderr.write(
        "PyQt5 is required for steambooster-tray (Debian/Ubuntu: sudo apt install python3-pyqt5).\n"
        f"Import error: {exc}\n"
    )
    sys.exit(1)


def xdg_data_dir() -> Path:
    base = os.environ.get("SB_DATA_DIR") or os.path.join(
        os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share"),
        "steambooster-linux",
    )
    return Path(base)


def find_steam_dir() -> Path | None:
    candidates = [
        os.environ.get("SB_STEAM_DIR"),
        os.path.expanduser("~/.local/share/Steam"),
        os.path.expanduser("~/.steam/steam"),
        os.path.expanduser("~/.var/app/com.valvesoftware.Steam/.local/share/Steam"),
    ]
    for raw in candidates:
        if raw and Path(raw).is_dir():
            return Path(raw)
    return None


def resolve_injector_command() -> list[str]:
    script_dir = Path(__file__).resolve().parent
    linux_dir = script_dir.parent
    local_bin = Path.home() / ".local" / "bin" / "steambooster-linux"
    out_bin = linux_dir / "out" / "steambooster-linux"

    for candidate in (
        shutil.which("steambooster-linux"),
        str(local_bin) if local_bin.is_file() else None,
        str(out_bin) if out_bin.is_file() else None,
    ):
        if candidate and os.access(candidate, os.X_OK):
            return [candidate]

    bun_bin = shutil.which("bun") or os.path.expanduser("~/.bun/bin/bun")
    src_entry = linux_dir / "src" / "index.ts"
    if os.access(bun_bin, os.X_OK) and src_entry.is_file():
        return [bun_bin, "run", str(src_entry)]

    raise FileNotFoundError(
        "Could not find steambooster-linux binary or bun + linux/src/index.ts."
    )


def resolve_icon() -> QIcon:
    candidates = [
        Path(__file__).resolve().parent / "steambooster.svg",
        Path.home() / ".local" / "share" / "icons" / "hicolor" / "scalable" / "apps" / "steambooster.svg",
    ]
    for path in candidates:
        if path.is_file():
            return QIcon(str(path))

    pm = QPixmap(64, 64)
    pm.fill(Qt.transparent)
    painter = QPainter(pm)
    painter.setRenderHint(QPainter.Antialiasing)
    painter.setBrush(QColor("#1b2838"))
    painter.setPen(QColor("#66c0f4"))
    painter.drawRoundedRect(4, 4, 56, 56, 12, 12)
    painter.setBrush(QColor("#75b022"))
    painter.setPen(Qt.NoPen)
    painter.drawEllipse(20, 20, 24, 24)
    painter.end()
    return QIcon(pm)


def check_cdp_alive(port: int = 8080) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=0.6) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


class SteamBoosterWindow(QMainWindow):
    def __init__(self, auto_start: bool = False) -> None:
        super().__init__()
        self.setWindowTitle("SteamBooster Linux")
        self.resize(760, 480)
        self.icon = resolve_icon()
        self.setWindowIcon(self.icon)

        self.process: QProcess | None = None
        self.quitting = False

        central = QWidget(self)
        self.setCentralWidget(central)
        layout = QVBoxLayout(central)

        self.status_label = QLabel("Status: Stopped")
        self.status_label.setFont(QFont("Sans", 10, QFont.Bold))
        self.cdp_label = QLabel("Steam CDP (127.0.0.1:8080): Checking...")
        self.cef_label = QLabel("CEF Trigger File: Checking...")
        layout.addWidget(self.status_label)
        layout.addWidget(self.cdp_label)
        layout.addWidget(self.cef_label)

        opts_row = QHBoxLayout()
        self.chk_launch = QCheckBox("Auto-launch Steam (--launch)")
        self.chk_launch.setChecked(True)
        self.chk_restart = QCheckBox("Restart Steam if CDP off (--restart-steam)")
        self.chk_restart.setChecked(False)
        self.chk_watch = QCheckBox("Watch bundles (--watch)")
        self.chk_watch.setChecked(False)
        opts_row.addWidget(self.chk_launch)
        opts_row.addWidget(self.chk_restart)
        opts_row.addWidget(self.chk_watch)
        layout.addLayout(opts_row)

        btn_row = QHBoxLayout()
        self.btn_start = QPushButton("Start Injector")
        self.btn_stop = QPushButton("Stop")
        self.btn_stop.setEnabled(False)
        self.btn_doctor = QPushButton("Run Doctor")
        self.btn_cef = QPushButton("Toggle .cef-enable-remote-debugging")
        btn_row.addWidget(self.btn_start)
        btn_row.addWidget(self.btn_stop)
        btn_row.addWidget(self.btn_doctor)
        btn_row.addWidget(self.btn_cef)
        layout.addLayout(btn_row)

        self.log_view = QPlainTextEdit()
        self.log_view.setReadOnly(True)
        self.log_view.setMaximumBlockCount(1500)
        self.log_view.setFont(QFont("Monospace", 9))
        layout.addWidget(self.log_view, 1)

        self.btn_start.clicked.connect(self.start_injector)
        self.btn_stop.clicked.connect(self.stop_injector)
        self.btn_doctor.clicked.connect(self.run_doctor)
        self.btn_cef.clicked.connect(self.toggle_cef_trigger)

        self.tray = QSystemTrayIcon(self.icon, self)
        tray_menu = QMenu()
        self.act_toggle_win = QAction("Open Status & Logs", self)
        self.act_start = QAction("Start SteamBooster", self)
        self.act_stop = QAction("Stop SteamBooster", self)
        self.act_stop.setEnabled(False)
        self.act_cef = QAction("Toggle CEF Debug File", self)
        self.act_quit = QAction("Quit", self)

        self.act_toggle_win.triggered.connect(self.toggle_window)
        self.act_start.triggered.connect(self.start_injector)
        self.act_stop.triggered.connect(self.stop_injector)
        self.act_cef.triggered.connect(self.toggle_cef_trigger)
        self.act_quit.triggered.connect(self.quit_app)

        tray_menu.addAction(self.act_toggle_win)
        tray_menu.addSeparator()
        tray_menu.addAction(self.act_start)
        tray_menu.addAction(self.act_stop)
        tray_menu.addAction(self.act_cef)
        tray_menu.addSeparator()
        tray_menu.addAction(self.act_quit)

        self.tray.setContextMenu(tray_menu)
        self.tray.activated.connect(self._on_tray_activated)
        self.tray.show()

        self.poll_timer = QTimer(self)
        self.poll_timer.setInterval(3000)
        self.poll_timer.timeout.connect(self.refresh_env_status)
        self.poll_timer.start()
        self.refresh_env_status()

        if auto_start:
            QTimer.singleShot(150, self.start_injector)

    def _on_tray_activated(self, reason: QSystemTrayIcon.ActivationReason) -> None:
        if reason in (QSystemTrayIcon.Trigger, QSystemTrayIcon.DoubleClick):
            self.toggle_window()

    def toggle_window(self) -> None:
        if self.isVisible():
            self.hide()
        else:
            self.show()
            self.raise_()
            self.activateWindow()

    def closeEvent(self, event) -> None:  # type: ignore[override]
        if self.quitting or not QSystemTrayIcon.isSystemTrayAvailable():
            self.stop_injector(wait=True)
            event.accept()
            return
        event.ignore()
        self.hide()

    def append_log(self, text: str) -> None:
        clean = text.rstrip("\n")
        if clean:
            self.log_view.appendPlainText(clean)

    def refresh_env_status(self) -> None:
        cdp_port = int(os.environ.get("SB_DEVTOOLS_PORT", "8080") or "8080")
        alive = check_cdp_alive(cdp_port)
        self.cdp_label.setText(
            f"Steam CDP (127.0.0.1:{cdp_port}): {'REACHABLE' if alive else 'Not listening'}"
        )

        steam_dir = find_steam_dir()
        if steam_dir:
            trigger = steam_dir / ".cef-enable-remote-debugging"
            present = trigger.exists()
            self.cef_label.setText(
                f"CEF Trigger File: {'Present' if present else 'Absent'} ({trigger})"
            )
        else:
            self.cef_label.setText("CEF Trigger File: Steam directory not found")

    def start_injector(self) -> None:
        if self.process and self.process.state() != QProcess.NotRunning:
            return
        try:
            cmd = resolve_injector_command()
        except FileNotFoundError as err:
            QMessageBox.critical(self, "SteamBooster Linux", str(err))
            return

        args = list(cmd[1:])
        if self.chk_launch.isChecked():
            args.append("--launch")
        if self.chk_restart.isChecked():
            args.append("--restart-steam")
        if self.chk_watch.isChecked():
            args.append("--watch")

        self.process = QProcess(self)
        self.process.setProcessChannelMode(QProcess.MergedChannels)
        self.process.readyReadStandardOutput.connect(self._on_proc_output)
        self.process.finished.connect(self._on_proc_finished)

        self.append_log(f"[tray] Starting: {cmd[0]} {' '.join(args)}")
        self.process.start(cmd[0], args)
        if not self.process.waitForStarted(3000):
            self.append_log(f"[tray] Failed to start process: {self.process.errorString()}")
            self.process = None
            return

        self.status_label.setText(f"Status: Running (PID {self.process.processId()})")
        self.tray.setToolTip("SteamBooster Linux — Running")
        self.btn_start.setEnabled(False)
        self.btn_stop.setEnabled(True)
        self.act_start.setEnabled(False)
        self.act_stop.setEnabled(True)

    def _on_proc_output(self) -> None:
        if not self.process:
            return
        data = bytes(self.process.readAllStandardOutput()).decode("utf-8", errors="replace")
        for line in data.splitlines():
            self.append_log(line)

    def _on_proc_finished(self, exit_code: int, _status) -> None:
        self.append_log(f"[tray] Injector exited with code {exit_code}")
        self.status_label.setText(f"Status: Stopped (last exit {exit_code})")
        self.tray.setToolTip("SteamBooster Linux — Stopped")
        self.btn_start.setEnabled(True)
        self.btn_stop.setEnabled(False)
        self.act_start.setEnabled(True)
        self.act_stop.setEnabled(False)
        self.process = None
        self.refresh_env_status()

    def stop_injector(self, wait: bool = False) -> None:
        if not self.process or self.process.state() == QProcess.NotRunning:
            return
        self.append_log("[tray] Stopping injector...")
        self.process.terminate()
        if wait and not self.process.waitForFinished(4000):
            self.process.kill()
            self.process.waitForFinished(1500)

    def run_doctor(self) -> None:
        try:
            cmd = resolve_injector_command()
        except FileNotFoundError as err:
            QMessageBox.critical(self, "SteamBooster Linux", str(err))
            return
        res = subprocess.run([*cmd, "--doctor"], capture_output=True, text=True)
        self.append_log(res.stdout)
        if res.stderr:
            self.append_log(res.stderr)
        self.refresh_env_status()

    def toggle_cef_trigger(self) -> None:
        steam_dir = find_steam_dir()
        if not steam_dir:
            QMessageBox.warning(self, "SteamBooster Linux", "Steam directory not found.")
            return
        trigger = steam_dir / ".cef-enable-remote-debugging"
        try:
            if trigger.exists():
                trigger.unlink()
                self.append_log(f"[tray] Removed {trigger}")
            else:
                reply = QMessageBox.question(
                    self,
                    "Enable Persistent CEF Debugging?",
                    "Creating .cef-enable-remote-debugging enables Steam's localhost CEF "
                    "debugging port on every future Steam launch.\n\n"
                    "Only enable this if you understand the local risk, or use '--launch' "
                    "to start Steam with debugging only when SteamBooster is running.\n\n"
                    "Continue?",
                    QMessageBox.Yes | QMessageBox.No,
                    QMessageBox.No,
                )
                if reply != QMessageBox.Yes:
                    return
                if trigger.is_symlink():
                    QMessageBox.warning(self, "SteamBooster Linux", "Refusing symlink trigger file.")
                    return
                fd = os.open(str(trigger), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                os.close(fd)
                self.append_log(f"[tray] Created {trigger} (mode 0600)")
        except OSError as err:
            QMessageBox.warning(self, "SteamBooster Linux", f"Failed toggling trigger file: {err}")
        self.refresh_env_status()

    def quit_app(self) -> None:
        self.quitting = True
        self.stop_injector(wait=True)
        self.tray.hide()
        QApplication.quit()


def main() -> int:
    parser = argparse.ArgumentParser(description="SteamBooster Linux tray controller")
    parser.add_argument("--start", action="store_true", help="Automatically start injector on launch")
    parser.add_argument("--minimized", action="store_true", help="Start hidden in the system tray")
    args = parser.parse_args()

    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)

    win = SteamBoosterWindow(auto_start=args.start)
    if not args.minimized or not QSystemTrayIcon.isSystemTrayAvailable():
        win.show()

    def handle_sigint(_sig: int, _frame) -> None:
        win.quit_app()

    signal.signal(signal.SIGINT, handle_sigint)
    signal.signal(signal.SIGTERM, handle_sigint)

    return app.exec_()


if __name__ == "__main__":
    sys.exit(main())
