"""Smart Display launcher for Windows (runs without a console window).

Starts the display server in the background if it isn't running yet, restarts it after an
update, and opens the display in its own app window (Microsoft Edge or Chrome app mode).
"""
import os
import shutil
import socket
import subprocess
import sys
import threading
import time
import webbrowser

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get("SMARTDISPLAY_PORT", 8765))
URL = f"http://localhost:{PORT}/"
RESTART_EXIT_CODE = 3
NO_WINDOW = 0x08000000


def server_running():
    try:
        with socket.create_connection(("127.0.0.1", PORT), timeout=1):
            return True
    except OSError:
        return False


def run_server_forever():
    python = os.path.join(APP_DIR, ".venv", "Scripts", "pythonw.exe")
    if not os.path.exists(python):
        python = sys.executable
    log = open(os.path.join(os.path.expanduser("~"), ".smartdisplay", "server.log"), "a", buffering=1)
    fails = 0
    while True:
        started = time.time()
        code = subprocess.call([python, "-m", "server.app"], cwd=APP_DIR, stdout=log, stderr=log,
                               creationflags=NO_WINDOW)
        if code == RESTART_EXIT_CODE:   # updated itself: start the new version straight away
            continue
        fails = fails + 1 if time.time() - started < 30 else 0
        time.sleep(min(60, 3 * (fails + 1)))


def open_window():
    for exe in (r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe",
                r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe",
                r"%ProgramFiles%\Google\Chrome\Application\chrome.exe",
                r"%LocalAppData%\Google\Chrome\Application\chrome.exe"):
        path = os.path.expandvars(exe)
        if os.path.exists(path):
            subprocess.Popen([path, f"--app={URL}", "--window-size=1366,800"], creationflags=NO_WINDOW)
            return
    webbrowser.open(URL)


def main():
    os.makedirs(os.path.join(os.path.expanduser("~"), ".smartdisplay"), exist_ok=True)
    background = "--background" in sys.argv
    if server_running():
        if not background:
            open_window()
        return
    t = threading.Thread(target=run_server_forever, daemon=False)
    t.start()
    if not background:
        for _ in range(60):
            if server_running():
                break
            time.sleep(1)
        open_window()
    t.join()


if __name__ == "__main__":
    main()
