"""Device brands are add-ons.

Setup → Devices has a search bar: pick a brand and the display installs what that brand needs
(its Python library) in the background, then turns it on. Only the brands that were added show
up in Setup, on the Home screen and in voice commands.
"""
import asyncio
import importlib
import importlib.util
import logging
import os
import subprocess
import sys

from aiohttp import web

from . import store

log = logging.getLogger("integrations")

CATALOG = [
    {"id": "aidot", "name": "AiDot / Linkind", "what": "Lights and plugs",
     "keywords": ["aidot", "linkind", "ai dot"], "packages": ["python-aidot>=0.3.50"], "module": "aidot_hub"},
    {"id": "hue", "name": "Philips Hue", "what": "Lights (needs a Hue Bridge)",
     "keywords": ["hue", "philips", "signify"], "packages": [], "module": "hue_hub"},
    {"id": "kasa", "name": "TP-Link Kasa / Tapo", "what": "Plugs, power strips, switches and bulbs",
     "keywords": ["kasa", "tp-link", "tplink", "tp link", "tapo"], "packages": ["python-kasa>=0.10"], "module": "kasa_hub"},
    {"id": "hubspace", "name": "Hubspace", "what": "Home Depot lights, plugs and fans",
     "keywords": ["hubspace", "home depot", "commercial electric", "hampton bay", "defiant", "afero", "envirolite"],
     "packages": ["aioafero>=9.0"], "module": "hubspace_hub"},
    {"id": "blink", "name": "Blink", "what": "Cameras: live view, clips, arm and disarm",
     "keywords": ["blink", "amazon camera", "camera"], "packages": ["blinkpy>=0.25.7", "av>=12", "Pillow>=10"], "module": "blink_hub"},
    # simpler brands, all in more_hubs.py ("lib" is the library that must be importable)
    {"id": "wiz", "name": "WiZ (Philips WiZ, Trio, many store brands)", "what": "Wi-Fi bulbs, found automatically",
     "keywords": ["wiz", "philips wiz", "trio", "lights", "bulb"], "packages": ["pywizlight>=0.6"], "lib": "pywizlight", "module": "more_hubs"},
    {"id": "govee", "name": "Govee", "what": "Lights, light strips and plugs (needs a free Govee API key)",
     "keywords": ["govee", "light strip", "led strip", "strip"], "packages": [], "module": "more_hubs"},
    {"id": "lifx", "name": "LIFX", "what": "Lights (needs a LIFX access token)",
     "keywords": ["lifx", "lights", "bulb"], "packages": [], "module": "more_hubs"},
    {"id": "meross", "name": "Meross", "what": "Plugs, power strips, switches and bulbs",
     "keywords": ["meross", "plug", "switch", "outlet"], "packages": ["meross-iot>=0.4.10"], "lib": "meross_iot", "module": "more_hubs"},
    {"id": "wemo", "name": "Belkin Wemo", "what": "Plugs, light switches and dimmers, found automatically",
     "keywords": ["wemo", "belkin", "switch", "dimmer", "plug"], "packages": ["pywemo>=1.4"], "lib": "pywemo", "module": "more_hubs"},
    {"id": "shelly", "name": "Shelly", "what": "Relays, plugs, switches and dimmers (by IP address)",
     "keywords": ["shelly", "relay", "switch", "dimmer", "plug"], "packages": [], "module": "more_hubs"},
]
EXTRA = {"wiz", "govee", "lifx", "meross", "wemo", "shelly"}
BY_ID = {c["id"]: c for c in CATALOG}
ALL_IDS = [c["id"] for c in CATALOG]


def enabled(cfg):
    return [i for i in cfg.get("integrations", []) if i in BY_ID]


def is_on(app, integ_id):
    return integ_id in enabled(app["cfg"]) and available(integ_id)


def available(integ_id):
    info = BY_ID[integ_id]
    if "lib" in info:
        return importlib.util.find_spec(info["lib"]) is not None
    return getattr(_module(integ_id), "AVAILABLE", True)


def migrate(cfg):
    """Displays installed before add-ons existed had every brand built in: keep them all on."""
    if "integrations" not in cfg:
        cfg["integrations"] = ["aidot", "hue", "kasa", "hubspace", "blink"] if os.path.exists(store.CONFIG_FILE) else []
        store.save_config(cfg)


def search(query):
    q = " ".join((query or "").lower().split())
    if not q:
        return CATALOG
    return [c for c in CATALOG if q in c["name"].lower() or q in c["what"].lower() or any(q in k or k in q for k in c["keywords"])]


# --------------------------------------------------------------------------- starting hubs
def _module(integ_id):
    return importlib.import_module(f".{BY_ID[integ_id]['module']}", __package__)


def make_hub(integ_id):
    mod = _module(integ_id)
    if integ_id in EXTRA:
        return mod.HUBS[integ_id]()
    return {"aidot": lambda: mod.AidotHub(), "hue": lambda: mod.HueHub(), "kasa": lambda: mod.KasaHub(),
            "hubspace": lambda: mod.HubspaceHub(), "blink": lambda: mod.BlinkHub()}[integ_id]()


def load_library(integ_id):
    """Re-run the hub module's imports after its library was installed. reload() refills the same
    module namespace, so the hub object that already exists picks the library up too."""
    if integ_id in EXTRA:
        return   # these import their library when used
    mod = _module(integ_id)
    if not getattr(mod, "AVAILABLE", True):
        importlib.reload(mod)


def start(app, integ_id):
    """Connect a brand that is on (resume its saved sign-in / look for its devices)."""
    if not available(integ_id):
        return
    hub = app[integ_id]
    if integ_id == "blink":
        asyncio.ensure_future(hub.resume(app["http"]))
        hub.prune_cache()
    elif integ_id == "kasa":
        asyncio.ensure_future(hub.discover(app["cfg"], force=True))
    elif integ_id in ("hubspace", "aidot"):
        asyncio.ensure_future(hub.resume(app["http"]))


class Installer:
    def __init__(self):
        self.status = {}   # id -> {"state": "installing" | "error", "message": str}

    async def add(self, app, integ_id):
        info = BY_ID[integ_id]
        self.status[integ_id] = {"state": "installing", "message": "Downloading what's needed…"}
        try:
            if info["packages"] and not available(integ_id):
                cmd = [sys.executable, "-m", "pip", "install", "--quiet", "--upgrade", *info["packages"]]
                loop = asyncio.get_running_loop()
                r = await loop.run_in_executor(None, lambda: subprocess.run(cmd, capture_output=True, text=True, timeout=900))
                if r.returncode != 0:
                    tail = (r.stderr or r.stdout or "").strip().splitlines()[-1:] or ["pip failed"]
                    raise RuntimeError(f"Couldn't install {info['name']}: {tail[0]}")
                importlib.invalidate_caches()
            load_library(integ_id)
            if not available(integ_id):
                raise RuntimeError(f"{info['name']} was installed but couldn't be loaded. Restart the display and try again.")
            cfg = app["cfg"]
            cfg["integrations"] = [i for i in ALL_IDS if i in enabled(cfg) or i == integ_id]
            store.save_config(cfg)
            start(app, integ_id)
            self.status.pop(integ_id, None)
            log.info("Added %s", integ_id)
        except Exception as exc:  # noqa: BLE001
            log.exception("Adding %s failed", integ_id)
            self.status[integ_id] = {"state": "error", "message": str(exc)}


def listing(app, query=""):
    out = []
    on = enabled(app["cfg"])
    for c in search(query):
        st = app["installer"].status.get(c["id"])
        state = st["state"] if st else ("added" if c["id"] in on and available(c["id"]) else "available")
        out.append({"id": c["id"], "name": c["name"], "what": c["what"], "state": state,
                    "message": st["message"] if st else ""})
    return out


# --------------------------------------------------------------------------- routes
async def get_list(request):
    return web.json_response({"ok": True, "data": listing(request.app, request.query.get("q", "")),
                              "enabled": [i for i in enabled(request.app["cfg"]) if available(i)]})


async def add(request):
    integ_id = request.match_info["id"]
    if integ_id not in BY_ID:
        return web.json_response({"ok": False, "error": "That brand isn't supported yet."}, status=404)
    installer = request.app["installer"]
    if installer.status.get(integ_id, {}).get("state") != "installing":
        installer.status[integ_id] = {"state": "installing", "message": "Starting…"}
        asyncio.ensure_future(request.app["installer"].add(request.app, integ_id))
    return web.json_response({"ok": True})


async def remove(request):
    integ_id = request.match_info["id"]
    cfg = request.app["cfg"]
    cfg["integrations"] = [i for i in enabled(cfg) if i != integ_id]
    store.save_config(cfg)
    hub = request.app.get(integ_id)
    try:   # disconnect, but keep the saved sign-in so adding it back is instant
        if integ_id in ("hubspace", "aidot"):
            await hub.logout(forget=False)
        elif integ_id == "blink":
            for sess in list(hub.live.values()):
                await sess.stop()
    except Exception:  # noqa: BLE001
        pass
    request.app["installer"].status.pop(integ_id, None)
    return web.json_response({"ok": True})


async def hub_status(request):
    hub = _extra(request)
    return web.json_response({"ok": True, "data": hub.status()})


async def hub_configure(request):
    hub = _extra(request)
    body = await request.json()
    try:
        n = await hub.configure(request.app["http"], body)
    except Exception as exc:  # noqa: BLE001
        return web.json_response({"ok": False, "error": str(exc)}, status=400)
    return web.json_response({"ok": True, "data": n})


async def hub_forget(request):
    await _extra(request).forget()
    return web.json_response({"ok": True})


async def hub_scan(request):
    hub = _extra(request)
    await hub.reset()
    await hub.list(request.app["http"], force=True)
    if hub.error:
        return web.json_response({"ok": False, "error": hub.error}, status=400)
    return web.json_response({"ok": True, "data": len(hub.tiles)})


def _extra(request):
    integ_id = request.match_info["id"]
    if integ_id not in EXTRA:
        raise web.HTTPNotFound()
    return request.app[integ_id]


def setup_routes(app):
    app["installer"] = Installer()
    for integ_id in ALL_IDS:
        app[integ_id] = make_hub(integ_id)
    app.router.add_get("/api/integrations", get_list)
    app.router.add_post("/api/integrations/{id}", add)
    app.router.add_delete("/api/integrations/{id}", remove)
    app.router.add_get("/api/hub/{id}", hub_status)
    app.router.add_post("/api/hub/{id}", hub_configure)
    app.router.add_delete("/api/hub/{id}", hub_forget)
    app.router.add_post("/api/hub/{id}/scan", hub_scan)
