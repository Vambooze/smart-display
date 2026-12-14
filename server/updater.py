"""Keeps the display up to date from its GitHub repository.

Checks at start-up, every hour, and when "Check for updates" is tapped in Setup.
A new version is downloaded, copied over the app folder (settings live elsewhere, in the data
folder, and are never touched), its Python packages are installed, and the server restarts.
"""
import asyncio
import io
import json
import logging
import os
import shutil
import subprocess
import sys
import zipfile
from datetime import datetime, timedelta

import aiohttp

from . import store

log = logging.getLogger("updater")

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VERSION_FILE = os.path.join(APP_DIR, "VERSION")          # commit the files came from
REPO_FILE = os.path.join(APP_DIR, "update_source.json")   # {"repo": "owner/name", "branch": "main"}
TOKEN_FILE = os.path.join(store.DATA_DIR, "github_token.txt")
FORCE_SEEN_FILE = os.path.join(store.DATA_DIR, "force_update_seen.txt")
FORCE_EVERY = 5 * 60   # seconds between looks at FORCE_UPDATE in the repository  # only needed for a private repo
RESTART_EXIT_CODE = 3   # the launcher (systemd / Windows) starts the server again
KEEP = {".venv", ".git", "VERSION", "update_source.json"}


def is_dev_checkout():
    """A git clone is someone's working copy: never overwrite it (use git pull there)."""
    return os.path.isdir(os.path.join(APP_DIR, ".git"))


def source():
    try:
        with open(REPO_FILE, encoding="utf-8") as f:
            data = json.load(f)
        return data.get("repo"), data.get("branch", "main")
    except (OSError, ValueError):
        return None, "main"


def _git(*args):
    return subprocess.run(["git", *args], cwd=APP_DIR, capture_output=True, text=True, timeout=120)


def installed_version():
    if is_dev_checkout():
        r = _git("rev-parse", "HEAD")
        if r.returncode == 0:
            return r.stdout.strip()
    try:
        with open(VERSION_FILE, encoding="utf-8") as f:
            return f.read().strip()
    except OSError:
        return ""


def token():
    try:
        with open(TOKEN_FILE, encoding="utf-8") as f:
            return f.read().strip() or None
    except OSError:
        return None


def save_token(value):
    if value:
        with open(TOKEN_FILE, "w", encoding="utf-8") as f:
            f.write(value.strip())
        try:
            os.chmod(TOKEN_FILE, 0o600)
        except OSError:
            pass
    elif os.path.exists(TOKEN_FILE):
        os.remove(TOKEN_FILE)


class Updater:
    def __init__(self):
        self.state = "idle"       # idle | checking | updating | up_to_date | available | error
        self.message = ""
        self.latest = None
        self.latest_date = None
        self.checked_at = None

    def _headers(self):
        h = {"Accept": "application/vnd.github+json", "User-Agent": "smart-display-updater"}
        t = token()
        if t:
            h["Authorization"] = f"Bearer {t}"
        return h

    def status(self):
        repo, branch = source()
        return {"state": self.state, "message": self.message, "repo": repo, "branch": branch,
                "installed": installed_version()[:7], "latest": (self.latest or "")[:7],
                "latest_date": self.latest_date, "has_token": bool(token()),
                "checked_at": self.checked_at}

    async def check(self, session):
        repo, branch = source()
        if not repo:
            self.state, self.message = "error", "No update source set (update_source.json is missing)."
            return False
        self.state, self.message = "checking", ""
        try:
            url = f"https://api.github.com/repos/{repo}/commits/{branch}"
            async with session.get(url, headers=self._headers(), timeout=aiohttp.ClientTimeout(total=20)) as r:
                if r.status in (401, 403, 404):
                    raise RuntimeError("GitHub refused access. For a private repo, add a read-only token in Setup → Updates."
                                       if r.status != 403 else "GitHub refused access (check the token, or try again later).")
                r.raise_for_status()
                data = await r.json()
            self.latest = data["sha"]
            self.latest_date = data["commit"]["committer"]["date"]
            self.checked_at = datetime.now().isoformat(timespec="minutes")
            newer = self.latest != installed_version()
            self.state = "available" if newer else "up_to_date"
            self.message = "A new version is available." if newer else "Up to date."
            return newer
        except Exception as exc:  # noqa: BLE001
            self.state, self.message = "error", str(exc)
            log.warning("Update check failed: %s", exc)
            return False

    async def update(self, session, app=None):
        """Download, install and restart. Returns only if something went wrong."""
        repo, _ = source()
        if is_dev_checkout():
            # A git clone may hold someone's own edits: only fast-forward, never overwrite files.
            loop = asyncio.get_running_loop()
            before = installed_version()
            r = await loop.run_in_executor(None, lambda: _git("pull", "--ff-only", "origin", source()[1]))
            if r.returncode != 0:
                self.state, self.message = "error", "Couldn't update this git copy: " + (r.stderr.strip().splitlines() or ["git pull failed"])[-1]
                return
            if installed_version() == before:
                self.state, self.message = "up_to_date", "Up to date."
                return
            req = os.path.join(APP_DIR, "requirements.txt")
            await loop.run_in_executor(None, lambda: subprocess.run(
                [sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", "-r", req]))
            log.info("Pulled %s; restarting", installed_version()[:7])
            self.message = "Restarting…"
            await asyncio.sleep(1)
            os._exit(RESTART_EXIT_CODE)
        if not self.latest and not await self.check(session):
            if self.state != "available":
                return
        self.state, self.message = "updating", "Downloading the new version…"
        try:
            url = f"https://api.github.com/repos/{repo}/zipball/{self.latest}"
            async with session.get(url, headers=self._headers(), timeout=aiohttp.ClientTimeout(total=300)) as r:
                r.raise_for_status()
                blob = await r.read()
            loop = asyncio.get_running_loop()
            self.message = "Installing…"
            await loop.run_in_executor(None, self._install, blob, self.latest)
        except Exception as exc:  # noqa: BLE001
            log.exception("Update failed")
            self.state, self.message = "error", f"Update failed: {exc}"
            return
        log.info("Updated to %s; restarting", self.latest[:7])
        self.message = "Restarting…"
        await asyncio.sleep(1)
        os._exit(RESTART_EXIT_CODE)  # the launcher starts the new version

    def _install(self, blob, sha):
        staging = os.path.join(store.DATA_DIR, "update-staging")
        shutil.rmtree(staging, ignore_errors=True)
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            z.extractall(staging)
        top = os.path.join(staging, os.listdir(staging)[0])   # GitHub wraps it in owner-repo-sha/
        # Remove files that no longer exist in the new version, then copy the new files in.
        for root, dirs, files in os.walk(APP_DIR, topdown=True):
            rel = os.path.relpath(root, APP_DIR)
            if rel == ".":
                dirs[:] = [d for d in dirs if d not in KEEP]
                files = [f for f in files if f not in KEEP]
            dirs[:] = [d for d in dirs if d != "__pycache__"]
            for name in list(dirs):
                if not os.path.isdir(os.path.join(top, rel, name)):
                    shutil.rmtree(os.path.join(root, name), ignore_errors=True)
                    dirs.remove(name)
            for name in files:
                if not os.path.exists(os.path.join(top, rel, name)):
                    os.remove(os.path.join(root, name))
        shutil.copytree(top, APP_DIR, dirs_exist_ok=True)
        shutil.rmtree(staging, ignore_errors=True)
        req = os.path.join(APP_DIR, "requirements.txt")
        subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", "-r", req], check=True)
        with open(VERSION_FILE, "w", encoding="utf-8") as f:
            f.write(sha)

    async def nightly(self, app):
        """Check at start-up and then every hour; install automatically if newer.
        (Named nightly for history: it used to run only at 3 am.)"""
        await asyncio.sleep(20)
        while True:
            if await self.check(app["http"]) and app["cfg"].get("auto_update", True):
                await self.update(app["http"], app)
            await asyncio.sleep(3600)

    async def watch_force(self, app):
        """Force-push: when the number in the repository's FORCE_UPDATE file changes, every display
        installs the newest version within a few minutes, even if automatic updates are off."""
        await asyncio.sleep(45)
        while True:
            try:
                await self._force_once(app)
            except Exception as exc:  # noqa: BLE001
                log.debug("Force-update check failed: %s", exc)
            await asyncio.sleep(FORCE_EVERY)

    async def _force_once(self, app):
        repo, branch = source()
        if not repo or self.state == "updating":
            return
        url = f"https://raw.githubusercontent.com/{repo}/{branch}/FORCE_UPDATE"
        async with app["http"].get(url, headers=self._headers(), timeout=aiohttp.ClientTimeout(total=20)) as r:
            if r.status != 200:
                return
            value = (await r.text()).strip()
        try:
            with open(FORCE_SEEN_FILE, encoding="utf-8") as f:
                seen = f.read().strip()
        except OSError:
            seen = None
        if value == seen:
            return
        log.info("Force update %s requested", value)
        with open(FORCE_SEEN_FILE, "w", encoding="utf-8") as f:
            f.write(value)
        if await self.check(app["http"]):
            await self.update(app["http"], app)
