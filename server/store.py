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
    "voice": {"enabled": False, "wake": "computer", "speak": True},
    "frame": {"enabled": True, "idle_minutes": 5, "seconds": 15},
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


# --------------------------------------------------------------------------- lists (groceries etc.)
LISTS_FILE = os.path.join(DATA_DIR, "lists.json")
DEFAULT_LISTS = {"lists": [{"id": "groceries", "name": "Groceries", "items": []},
                           {"id": "todo", "name": "To-do", "items": []}]}


def load_lists():
    return _read(LISTS_FILE, json.loads(json.dumps(DEFAULT_LISTS)))


def _find_list(data, list_id):
    for lst in data["lists"]:
        if lst["id"] == list_id:
            return lst
    raise KeyError("That list doesn't exist")


def add_list_items(list_id, names, person_id=None):
    """Adds items, skipping ones already on the list (an unchecked duplicate)."""
    with _lock:
        data = load_lists()
        lst = _find_list(data, list_id)
        added = []
        for name in names:
            name = " ".join(name.split())[:120]
            name = name[:1].upper() + name[1:]
            if not name:
                continue
            dup = next((i for i in lst["items"] if i["name"].lower() == name.lower()), None)
            if dup:
                dup["done"] = False
                continue
            item = {"id": uuid.uuid4().hex[:10], "name": name, "done": False, "by": person_id}
            lst["items"].append(item)
            added.append(item)
        _write(LISTS_FILE, data)
        return added


def update_list_item(list_id, item_id, changes):
    with _lock:
        data = load_lists()
        lst = _find_list(data, list_id)
        for item in lst["items"]:
            if item["id"] == item_id:
                if "done" in changes:
                    item["done"] = bool(changes["done"])
                if changes.get("name"):
                    item["name"] = changes["name"].strip()[:120]
                _write(LISTS_FILE, data)
                return item
    return None


def remove_list_items(list_id, item_ids=None, done=False, names=None):
    """Remove by ids, all checked-off items (done=True), or by name (for voice)."""
    with _lock:
        data = load_lists()
        lst = _find_list(data, list_id)
        names = {n.lower() for n in (names or [])}
        before = len(lst["items"])
        lst["items"] = [i for i in lst["items"]
                        if not ((item_ids and i["id"] in item_ids) or (done and i["done"])
                                or (names and i["name"].lower() in names))]
        _write(LISTS_FILE, data)
        return before - len(lst["items"])


# --------------------------------------------------------------------------- meal planner
MEALS_FILE = os.path.join(DATA_DIR, "meals.json")


def load_meals():
    """{"2026-12-14": "Tacos", ...}"""
    return _read(MEALS_FILE, {})


def set_meal(day, meal):
    with _lock:
        meals = load_meals()
        meal = " ".join((meal or "").split())[:80]
        if meal:
            meals[day] = meal[:1].upper() + meal[1:]
        else:
            meals.pop(day, None)
        # keep the most recent 60 days so the file stays small
        meals = dict(sorted(meals.items())[-60:])
        _write(MEALS_FILE, meals)
        return meals.get(day, "")


# --------------------------------------------------------------------------- family notes
NOTES_FILE = os.path.join(DATA_DIR, "notes.json")


def load_notes():
    return _read(NOTES_FILE, [])


def add_note(text, person_id=None):
    import time
    with _lock:
        notes = load_notes()
        note = {"id": uuid.uuid4().hex[:10], "text": " ".join(text.split())[:240],
                "personId": person_id, "created": int(time.time())}
        notes.insert(0, note)
        _write(NOTES_FILE, notes[:40])
        return note


def delete_note(note_id):
    with _lock:
        notes = load_notes()
        kept = [n for n in notes if n["id"] != note_id]
        _write(NOTES_FILE, kept)
        return len(kept) != len(notes)


# --------------------------------------------------------------------------- photo frame
PHOTOS_DIR = os.path.join(DATA_DIR, "photos")
os.makedirs(PHOTOS_DIR, exist_ok=True)
