"""Kitchen helpers: timers, the meal planner, family notes and the photo frame."""
import os
import re
import time
import uuid

from aiohttp import web

from . import store

PHOTO_TYPES = {".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
               ".webp": "image/webp", ".gif": "image/gif"}
DAY = re.compile(r"^\d{4}-\d{2}-\d{2}$")


class Timers:
    """Kitchen timers live in memory: they are short, and a restart just drops them."""

    def __init__(self):
        self.items = []

    def add(self, seconds, label=""):
        seconds = max(1, min(int(seconds), 24 * 3600))
        t = {"id": uuid.uuid4().hex[:8], "label": (label or "").strip()[:40],
             "seconds": seconds, "ends": time.time() + seconds}
        self.items.append(t)
        return t

    def remove(self, timer_id=None, label=None):
        before = len(self.items)
        if timer_id:
            self.items = [t for t in self.items if t["id"] != timer_id]
        elif label:
            self.items = [t for t in self.items if t["label"].lower() != label.lower()]
        else:
            self.items = []
        return before - len(self.items)

    def active(self):
        now = time.time()
        # a finished timer keeps ringing on screen until it is dismissed, for up to 10 minutes
        self.items = [t for t in self.items if t["ends"] > now - 600]
        return sorted(self.items, key=lambda t: t["ends"])

    def running(self):
        now = time.time()
        return [t for t in self.active() if t["ends"] > now]


def _ok(data=None):
    return web.json_response({"ok": True, "data": data})


def _fail(msg, status=400):
    return web.json_response({"ok": False, "error": msg}, status=status)


async def get_timers(request):
    return web.json_response({"ok": True, "data": request.app["timers"].active(), "now": time.time()})


async def add_timer(request):
    body = await request.json()
    try:
        seconds = int(body.get("seconds", 0))
    except (TypeError, ValueError):
        return _fail("Pick how long the timer should run.")
    if seconds <= 0:
        return _fail("Pick how long the timer should run.")
    return _ok(request.app["timers"].add(seconds, body.get("label", "")))


async def delete_timer(request):
    request.app["timers"].remove(request.match_info["id"])
    return _ok()


async def get_meals(_request):
    return _ok(store.load_meals())


async def put_meal(request):
    day = request.match_info["day"]
    if not DAY.match(day):
        return _fail("Bad date")
    body = await request.json()
    return _ok(store.set_meal(day, body.get("meal", "")))


async def get_notes(_request):
    return _ok(store.load_notes())


async def add_note(request):
    body = await request.json()
    text = (body.get("text") or "").strip()
    if not text:
        return _fail("Write something first.")
    return _ok(store.add_note(text, body.get("personId")))


async def delete_note(request):
    store.delete_note(request.match_info["id"])
    return _ok()


def _photos():
    names = [n for n in os.listdir(store.PHOTOS_DIR)
             if os.path.splitext(n)[1].lower() in PHOTO_TYPES]
    return sorted(names)


async def list_photos(_request):
    return _ok(_photos())


async def upload_photos(request):
    reader = await request.multipart()
    saved = []
    while True:
        part = await reader.next()
        if part is None:
            break
        if not part.filename:
            continue
        ext = os.path.splitext(part.filename)[1].lower()
        if ext not in PHOTO_TYPES:
            continue
        name = uuid.uuid4().hex[:12] + ext
        with open(os.path.join(store.PHOTOS_DIR, name), "wb") as f:
            while chunk := await part.read_chunk(1 << 16):
                f.write(chunk)
        saved.append(name)
    if not saved:
        return _fail("Pick JPG, PNG, WebP or GIF photos.")
    return _ok(saved)


def _photo_path(request):
    name = os.path.basename(request.match_info["name"])
    path = os.path.join(store.PHOTOS_DIR, name)
    if os.path.splitext(name)[1].lower() not in PHOTO_TYPES or not os.path.isfile(path):
        raise web.HTTPNotFound()
    return name, path


async def get_photo(request):
    name, path = _photo_path(request)
    return web.FileResponse(path, headers={"Cache-Control": "max-age=86400",
                                           "Content-Type": PHOTO_TYPES[os.path.splitext(name)[1].lower()]})


async def delete_photo(request):
    _, path = _photo_path(request)
    os.remove(path)
    return _ok()


def setup_routes(app):
    app["timers"] = Timers()
    r = app.router
    r.add_get("/api/timers", get_timers)
    r.add_post("/api/timers", add_timer)
    r.add_delete("/api/timers/{id}", delete_timer)
    r.add_get("/api/meals", get_meals)
    r.add_put("/api/meals/{day}", put_meal)
    r.add_get("/api/notes", get_notes)
    r.add_post("/api/notes", add_note)
    r.add_delete("/api/notes/{id}", delete_note)
    r.add_get("/api/photos", list_photos)
    r.add_post("/api/photos", upload_photos)
    r.add_get("/api/photos/{name}", get_photo)
    r.add_delete("/api/photos/{name}", delete_photo)
