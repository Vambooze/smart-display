"""Where the display keeps its settings and the events added on the screen.

Everything lives in one folder (default ~/.smartdisplay, or $SMARTDISPLAY_DATA), as JSON,
so it is easy to back up or copy to a new machine.
"""
import json
import os
import threading
import uuid

DATA_DIR = os.environ.get("SMARTDISPLAY_DATA") or os.path.join(os.path.expanduser("~"), ".smartdisplay")
os.makedirs(DATA_DIR, exist_ok=True)

CONFIG_FILE = os.path.join(DATA_DIR, "config.json")
EVENTS_FILE = os.path.join(DATA_DIR, "events.json")

PALETTE = ["#3b82f6", "#ef4444", "#22c55e", "#f59e0b", "#a855f7", "#ec4899", "#14b8a6", "#f97316"]

DEFAULT_CONFIG = {
    "home_name": "Our Home",
    "people": [
        {"id": "family", "name": "Family", "color": "#3b82f6", "calendars": []},
    ],
    "location": {"name": "", "lat": None, "lon": None},
    "units": "fahrenheit",
    "clock_24h": False,
    "pin": "",                  # optional PIN for arming/disarming cameras and opening Setup
    "night": {"start": "22:00", "end": "06:30", "brightness": 0.25},
    "kasa": {"username": "", "password": ""},
    "hue": {"bridge_ip": "", "username": ""},
}

_lock = threading.Lock()


def _read(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    os.replace(tmp, path)


def load_config():
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    saved = _read(CONFIG_FILE, {})
    for key, value in saved.items():
        if isinstance(value, dict) and isinstance(cfg.get(key), dict):
            cfg[key].update(value)
        else:
            cfg[key] = value
    return cfg


def save_config(cfg):
    with _lock:
        _write(CONFIG_FILE, cfg)


def public_config(cfg):
    """The config the screen sees: secrets are replaced by whether they are set."""
    out = json.loads(json.dumps(cfg))
    out["kasa"] = {"username": cfg["kasa"].get("username", ""),
                   "has_password": bool(cfg["kasa"].get("password"))}
    out["hue"] = {"bridge_ip": cfg["hue"].get("bridge_ip", ""),
                  "paired": bool(cfg["hue"].get("username"))}
    out["has_pin"] = bool(cfg.get("pin"))
    out.pop("pin", None)
    return out


def load_events():
    return _read(EVENTS_FILE, [])


def add_event(event):
    with _lock:
        events = _read(EVENTS_FILE, [])
        event = dict(event, id="local-" + uuid.uuid4().hex[:12])
        events.append(event)
        _write(EVENTS_FILE, events)
        return event


def update_event(event_id, changes):
    with _lock:
        events = _read(EVENTS_FILE, [])
        for e in events:
            if e["id"] == event_id:
                e.update({k: v for k, v in changes.items() if k != "id"})
                _write(EVENTS_FILE, events)
                return e
    return None


def delete_event(event_id):
    with _lock:
        events = _read(EVENTS_FILE, [])
        kept = [e for e in events if e["id"] != event_id]
        _write(EVENTS_FILE, kept)
        return len(kept) != len(events)
