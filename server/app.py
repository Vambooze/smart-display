"""Smart Display server: serves the touch screen and talks to calendars, Kasa, Hue and Blink.

Run:  python -m server.app            (then open http://localhost:8765)
"""
import argparse
import asyncio
import logging
import os
import time
from datetime import date, timedelta

import aiohttp
from aiohttp import web

from . import calendars, store
from . import devices as device_hub
from . import extras, integrations, updater, voice
from .hue_hub import HueError

log = logging.getLogger("server")
WEB_DIR = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "web")

routes = web.RouteTableDef()


def cfg_of(request):
    return request.app["cfg"]


def ok(data=None, **extra):
    body = {"ok": True}
    if data is not None:
        body["data"] = data
    body.update(extra)
    return web.json_response(body)


def fail(message, status=400):
    return web.json_response({"ok": False, "error": str(message)}, status=status)


def pin_ok(request):
    """The PIN lock was removed (Brandon, 2026-12): everyone in the house can use Setup."""
    return True


@web.middleware
async def errors(request, handler):
    try:
        resp = await handler(request)
        if request.path.startswith("/static/"):
            resp.headers["Cache-Control"] = "no-cache"  # always pick up a freshly installed update
        return resp
    except web.HTTPException:
        raise
    except (ConnectionResetError, asyncio.CancelledError):
        raise
    except Exception as exc:  # noqa: BLE001
        log.exception("%s %s failed", request.method, request.path)
        return fail(exc, 500)


# --------------------------------------------------------------------------- page

@routes.get("/")
async def index(_request):
    return web.FileResponse(os.path.join(WEB_DIR, "index.html"),
                            headers={"Cache-Control": "no-cache"})


# --------------------------------------------------------------------------- settings

@routes.get("/api/config")
async def get_config(request):
    return ok(store.public_config(cfg_of(request)))


def lan_ips():
    """This computer's address(es) on the home network, for the phone link."""
    import socket
    ips = []
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))   # no packet is sent; this just picks the outgoing interface
            ips.append(s.getsockname()[0])
    except OSError:
        pass
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ip = info[4][0]
            if ip not in ips and not ip.startswith("127."):
                ips.append(ip)
    except OSError:
        pass
    return [ip for ip in ips if not ip.startswith("127.")]


@routes.get("/api/phone")
async def phone_status(request):
    import io
    host, port = request.app.get("listen", ("127.0.0.1", 8765))
    want = bool(cfg_of(request).get("phone_access"))
    urls = [f"http://{ip}:{port}" for ip in lan_ips()]
    qr = ""
    if urls:
        try:
            import qrcode
            import qrcode.image.svg
            buf = io.BytesIO()
            qrcode.make(urls[0], image_factory=qrcode.image.svg.SvgPathImage, box_size=10).save(buf)
            qr = buf.getvalue().decode()
            qr = qr[qr.index("<svg"):]
        except Exception:  # noqa: BLE001  (qrcode not installed yet)
            qr = ""
    return ok({"wanted": want, "open": host not in ("127.0.0.1", "localhost"), "urls": urls, "qr": qr,
               "env_override": bool(os.environ.get("SMARTDISPLAY_HOST"))})


@routes.post("/api/phone/restart")
async def phone_restart(request):
    """Phone access changes the network address the server listens on, so it restarts."""
    async def later():
        await asyncio.sleep(1)
        os._exit(updater.RESTART_EXIT_CODE)
    asyncio.ensure_future(later())
    return ok()


@routes.post("/api/pin/check")
async def check_pin(request):
    return ok() if pin_ok(request) else fail("Wrong PIN", 403)


@routes.put("/api/config")
async def put_config(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    body = await request.json()
    cfg = cfg_of(request)
    for key in ("home_name", "units", "clock_24h", "night", "location", "voice", "auto_update", "frame", "phone_access"):
        if key in body:
            cfg[key] = body[key]
    if "people" in body:
        people = []
        for i, p in enumerate(body["people"]):
            name = (p.get("name") or "").strip()
            if not name:
                continue
            people.append({
                "id": p.get("id") or f"p{int(time.time() * 1000)}{i}",
                "name": name,
                "color": p.get("color") or store.PALETTE[i % len(store.PALETTE)],
                "calendars": [{"label": (c.get("label") or "Calendar").strip(), "url": c["url"].strip()}
                              for c in p.get("calendars", []) if (c.get("url") or "").strip()],
            })
        cfg["people"] = people or store.DEFAULT_CONFIG["people"]
        calendars.forget_cache()
    if "kasa" in body:
        cfg["kasa"]["username"] = body["kasa"].get("username", cfg["kasa"]["username"])
        if body["kasa"].get("password"):
            cfg["kasa"]["password"] = body["kasa"]["password"]
        if body["kasa"].get("clear_password"):
            cfg["kasa"]["password"] = ""
    if "pin" in body:
        cfg["pin"] = str(body["pin"] or "")
    store.save_config(cfg)
    return ok(store.public_config(cfg))


# --------------------------------------------------------------------------- calendar

@routes.get("/api/events")
async def get_events(request):
    try:
        start = date.fromisoformat(request.query["start"])
        end = date.fromisoformat(request.query["end"])
    except (KeyError, ValueError):
        return fail("start and end must be dates like 2026-12-01")
    if (end - start).days > 120:
        return fail("Ask for at most 120 days at a time")
    events, errs = await calendars.events_between(request.app["http"], cfg_of(request), start, end)
    return ok(events, errors=errs)


def _clean_event(body):
    title = (body.get("title") or "").strip()
    if not title:
        raise ValueError("Give the event a name")
    start, end = body.get("start"), body.get("end")
    if not start or not end or end < start:
        raise ValueError("The event needs a start and an end after it")
    return {"title": title[:200], "start": start, "end": end, "allDay": bool(body.get("allDay")),
            "personId": body.get("personId") or "family", "location": (body.get("location") or "")[:200]}


@routes.post("/api/events")
async def add_event(request):
    try:
        ev = _clean_event(await request.json())
    except ValueError as exc:
        return fail(exc)
    return ok(store.add_event(ev))


@routes.put("/api/events/{id}")
async def edit_event(request):
    try:
        ev = _clean_event(await request.json())
    except ValueError as exc:
        return fail(exc)
    saved = store.update_event(request.match_info["id"], ev)
    return ok(saved) if saved else fail("That event is gone", 404)


@routes.delete("/api/events/{id}")
async def remove_event(request):
    return ok() if store.delete_event(request.match_info["id"]) else fail("That event is gone", 404)


@routes.post("/api/calendars/refresh")
async def refresh_calendars(_request):
    calendars.forget_cache()
    return ok()


# --------------------------------------------------------------------------- lists

@routes.get("/api/lists")
async def get_lists(_request):
    return ok(store.load_lists()["lists"])


@routes.post("/api/lists/{list_id}/items")
async def add_items(request):
    body = await request.json()
    names = body.get("names") or [body.get("name", "")]
    try:
        return ok(store.add_list_items(request.match_info["list_id"], names, body.get("by")))
    except KeyError as exc:
        return fail(exc, 404)


@routes.patch("/api/lists/{list_id}/items/{item_id}")
async def edit_item(request):
    item = store.update_list_item(request.match_info["list_id"], request.match_info["item_id"],
                                  await request.json())
    return ok(item) if item else fail("That item is gone", 404)


@routes.delete("/api/lists/{list_id}/items/{item_id}")
async def delete_item(request):
    store.remove_list_items(request.match_info["list_id"], item_ids={request.match_info["item_id"]})
    return ok()


@routes.post("/api/lists/{list_id}/clear-done")
async def clear_done(request):
    return ok(store.remove_list_items(request.match_info["list_id"], done=True))


# --------------------------------------------------------------------------- weather (Open-Meteo, no key needed)

_weather = {"at": 0, "key": None, "data": None}


async def get_weather(app):
    """Open-Meteo forecast for the configured town (cached 15 minutes), or None."""
    cfg = app["cfg"]
    loc = cfg["location"]
    if loc.get("lat") is None:
        return None
    unit = cfg.get("units", "fahrenheit")
    key = (loc["lat"], loc["lon"], unit)
    if _weather["key"] == key and time.time() - _weather["at"] < 900:
        return _weather["data"]
    params = {
        "latitude": loc["lat"], "longitude": loc["lon"], "timezone": "auto", "forecast_days": 5,
        "current": "temperature_2m,weather_code,is_day",
        "daily": "weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max",
        "temperature_unit": unit,
    }
    try:
        async with app["http"].get("https://api.open-meteo.com/v1/forecast", params=params,
                                   timeout=aiohttp.ClientTimeout(total=10)) as resp:
            resp.raise_for_status()
            data = await resp.json()
    except Exception as exc:  # noqa: BLE001  (offline: keep showing the last forecast)
        log.warning("Weather unavailable: %r", exc)
        return _weather["data"] if _weather["key"] == key else None
    _weather.update(at=time.time(), key=key, data=data)
    return data


@routes.get("/api/weather")
async def weather(request):
    return ok(await get_weather(request.app))


@routes.get("/api/geocode")
async def geocode(request):
    q = request.query.get("q", "").strip()
    if not q:
        return ok([])
    async with request.app["http"].get("https://geocoding-api.open-meteo.com/v1/search",
                                       params={"name": q, "count": 6},
                                       timeout=aiohttp.ClientTimeout(total=10)) as resp:
        data = await resp.json()
    return ok([{"name": ", ".join(x for x in (r.get("name"), r.get("admin1"), r.get("country_code")) if x),
                "lat": r["latitude"], "lon": r["longitude"]} for r in data.get("results", [])])


# --------------------------------------------------------------------------- smart home

@routes.get("/api/devices")
async def devices(request):
    tiles, errs = await device_hub.list_all(request.app)
    return ok(tiles, errors=errs)


@routes.post("/api/devices/{id}")
async def set_device(request):
    body = await request.json()
    try:
        await device_hub.set_one(request.app, request.match_info["id"], body.get("on"), body.get("brightness"))
    except (KeyError, HueError) as exc:
        return fail(exc.args[0] if exc.args else exc)
    return ok()


@routes.post("/api/kasa/rediscover")
async def kasa_rediscover(request):
    await request.app["kasa"].discover(cfg_of(request), force=True)
    return ok(len(request.app["kasa"].devices))


@routes.get("/api/hue/discover")
async def hue_discover(request):
    return ok(await request.app["hue"].discover(request.app["http"]))


@routes.post("/api/hue/pair")
async def hue_pair(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    ip = ((await request.json()).get("ip") or "").strip()
    if not ip:
        return fail("Enter the bridge's IP address")
    try:
        username = await request.app["hue"].pair(request.app["http"], ip)
    except HueError as exc:
        return fail(exc)
    except Exception as exc:  # noqa: BLE001
        return fail(f"Couldn't reach a Hue Bridge at {ip} ({exc})")
    cfg = cfg_of(request)
    cfg["hue"] = {"bridge_ip": ip, "username": username}
    store.save_config(cfg)
    return ok()


@routes.post("/api/hue/forget")
async def hue_forget(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    cfg = cfg_of(request)
    cfg["hue"] = {"bridge_ip": "", "username": ""}
    store.save_config(cfg)
    return ok()


# --------------------------------------------------------------------------- updates

@routes.get("/api/update/status")
async def update_status(request):
    return ok(request.app["updater"].status())


@routes.post("/api/update/check")
async def update_check(request):
    await request.app["updater"].check(request.app["http"])
    return ok(request.app["updater"].status())


@routes.post("/api/update/install")
async def update_install(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    asyncio.ensure_future(request.app["updater"].update(request.app["http"], request.app))
    return ok()


@routes.post("/api/update/token")
async def update_token(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    updater.save_token((await request.json()).get("token", ""))
    return ok(request.app["updater"].status())


# --------------------------------------------------------------------------- AiDot

@routes.get("/api/aidot/status")
async def aidot_status(request):
    hub = request.app["aidot"]
    return ok({"state": hub.state, "error": hub.error, "username": hub.username, "count": len(hub.devices)})


@routes.post("/api/aidot/login")
async def aidot_login(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    body = await request.json()
    try:
        state = await request.app["aidot"].login(request.app["http"], body.get("email", "").strip(),
                                                 body.get("password", ""), body.get("country") or "US")
    except Exception as exc:  # noqa: BLE001
        return fail(exc)
    return ok({"state": state})


@routes.post("/api/aidot/logout")
async def aidot_logout(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    await request.app["aidot"].logout()
    return ok()


# --------------------------------------------------------------------------- Hubspace

@routes.get("/api/hubspace/status")
async def hubspace_status(request):
    hub = request.app["hubspace"]
    return ok({"state": hub.state, "error": hub.error, "username": hub.username})


@routes.get("/api/hubspace/debug")
async def hubspace_debug(request):
    return ok(request.app["hubspace"].debug())


@routes.post("/api/hubspace/login")
async def hubspace_login(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    body = await request.json()
    try:
        state = await request.app["hubspace"].login(request.app["http"], body.get("email", "").strip(),
                                                    body.get("password", ""))
    except Exception as exc:  # noqa: BLE001
        return fail(exc)
    return ok({"state": state})


@routes.post("/api/hubspace/verify")
async def hubspace_verify(request):
    code = ((await request.json()).get("code") or "").strip()
    try:
        state = await request.app["hubspace"].verify(request.app["http"], code)
    except Exception as exc:  # noqa: BLE001
        return fail(f"That code didn't work ({exc})")
    return ok({"state": state})


@routes.post("/api/hubspace/logout")
async def hubspace_logout(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    await request.app["hubspace"].logout()
    return ok()


# --------------------------------------------------------------------------- Blink

@routes.get("/api/blink/status")
async def blink_status(request):
    hub = request.app["blink"]
    return ok({"state": hub.state, "error": hub.error})


@routes.post("/api/blink/login")
async def blink_login(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    body = await request.json()
    try:
        state = await request.app["blink"].login(request.app["http"], body.get("email", "").strip(),
                                                 body.get("password", ""))
    except Exception as exc:  # noqa: BLE001
        return fail(exc)
    return ok({"state": state})


@routes.post("/api/blink/verify")
async def blink_verify(request):
    code = ((await request.json()).get("code") or "").strip()
    try:
        state = await request.app["blink"].verify(code)
    except Exception as exc:  # noqa: BLE001
        return fail(f"That code didn't work ({exc})")
    return ok({"state": state})


@routes.post("/api/blink/logout")
async def blink_logout(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    await request.app["blink"].logout()
    return ok()


@routes.get("/api/blink/cameras")
async def blink_cameras(request):
    try:
        return ok(await request.app["blink"].cameras())
    except RuntimeError as exc:
        return fail(exc, 409)


@routes.get("/api/blink/cameras/{name}/thumb")
async def blink_thumb(request):
    data = await request.app["blink"].thumbnail(request.match_info["name"])
    if not data:
        raise web.HTTPNotFound()
    return web.Response(body=data, content_type="image/jpeg", headers={"Cache-Control": "no-store"})


@routes.post("/api/blink/cameras/{name}/snap")
async def blink_snap(request):
    await request.app["blink"].snap(request.match_info["name"])
    return ok()


@routes.post("/api/blink/systems/{name}/arm")
async def blink_arm(request):
    if not pin_ok(request):
        return fail("Wrong PIN", 403)
    body = await request.json()
    await request.app["blink"].arm(request.match_info["name"], body.get("armed"))
    return ok()


@routes.get("/api/blink/cameras/{name}/live")
async def blink_live(request):
    """MJPEG stream: an <img src> on the page shows it as live video."""
    try:
        sess = await request.app["blink"].live_session(request.match_info["name"])
    except Exception as exc:  # noqa: BLE001
        return fail(f"Couldn't start the live view ({exc})", 502)
    resp = web.StreamResponse(headers={
        "Content-Type": "multipart/x-mixed-replace; boundary=frame",
        "Cache-Control": "no-store"})
    await resp.prepare(request)
    sess.viewers += 1
    seen = 0
    try:
        while True:
            async with sess.new_frame:
                await sess.new_frame.wait_for(lambda: sess.frame_no != seen or sess.ended)
                if sess.ended and sess.frame_no == seen:
                    break
                jpeg, seen = sess.frame, sess.frame_no
            await resp.write(b"--frame\r\nContent-Type: image/jpeg\r\nContent-Length: "
                             + str(len(jpeg)).encode() + b"\r\n\r\n" + jpeg + b"\r\n")
    except (ConnectionResetError, asyncio.CancelledError):
        pass
    finally:
        sess.viewers -= 1
        sess.last_viewer_left = time.monotonic()
    return resp


@routes.get("/api/blink/clips")
async def blink_clips(request):
    try:
        clips = await request.app["blink"].clips(days=int(request.query.get("days", 7)))
    except RuntimeError as exc:
        return fail(exc, 409)
    request.app["clips"] = {c["id"]: c for c in clips}
    return ok([{k: v for k, v in c.items() if not k.startswith("_")} for c in clips])


def _clip(request):
    clip = request.app["clips"].get(request.match_info["id"])
    if clip is None:
        raise web.HTTPNotFound()
    return clip


@routes.get("/api/blink/clips/{id}/thumb")
async def blink_clip_thumb(request):
    path = await request.app["blink"].clip_thumbnail(_clip(request))
    if not path:
        raise web.HTTPNotFound()
    return web.FileResponse(path, headers={"Cache-Control": "max-age=86400"})


@routes.get("/api/blink/clips/{id}/video")
async def blink_clip_video(request):
    path = await request.app["blink"].clip_video(_clip(request))
    return web.FileResponse(path, headers={"Content-Type": "video/mp4"})


# --------------------------------------------------------------------------- app

async def _startup(app):
    app["http"] = aiohttp.ClientSession(trust_env=True)  # honours system proxy settings
    for integ_id in integrations.enabled(app["cfg"]):
        integrations.start(app, integ_id)
    app["update_task"] = asyncio.ensure_future(app["updater"].nightly(app))
    app["force_task"] = asyncio.ensure_future(app["updater"].watch_force(app))


async def _cleanup(app):
    if integrations.available("blink"):
        for sess in list(app["blink"].live.values()):
            await sess.stop()
    for integ_id in ("hubspace", "aidot"):
        if integrations.available(integ_id):
            await app[integ_id].logout(forget=False)
    await app["http"].close()


def make_app():
    app = web.Application(middlewares=[errors])
    app["cfg"] = store.load_config()
    integrations.migrate(app["cfg"])
    app["updater"] = updater.Updater()
    app["clips"] = {}
    app.add_routes(routes)
    voice.setup_routes(app)
    extras.setup_routes(app)
    integrations.setup_routes(app)
    app.router.add_static("/static/", WEB_DIR)
    app.on_startup.append(_startup)
    app.on_cleanup.append(_cleanup)
    return app


def main():
    parser = argparse.ArgumentParser(description="Smart Display server")
    parser.add_argument("--host", default=os.environ.get("SMARTDISPLAY_HOST"),
                        help="127.0.0.1 = only this computer; 0.0.0.0 = also phones on your Wi-Fi "
                             "(default: Setup → Phones decides)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("SMARTDISPLAY_PORT", 8765)))
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    logging.getLogger("aiohttp.access").setLevel(logging.WARNING)
    log.info("Data folder: %s", store.DATA_DIR)
    app = make_app()
    host = args.host or ("0.0.0.0" if app["cfg"].get("phone_access") else "127.0.0.1")
    app["listen"] = (host, args.port)
    log.info("Listening on %s:%s", host, args.port)
    web.run_app(app, host=host, port=args.port, print=None)


if __name__ == "__main__":
    main()
