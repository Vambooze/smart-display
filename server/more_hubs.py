"""More device brands: WiZ, Govee, LIFX, Meross, Wemo and Shelly.

Each brand is a small hub with the same shape, so Setup can show one generic card for it:
  fields      what the user types in Setup (an API key, a sign-in, IP addresses, or nothing)
  list()      the brand's devices as Home-screen tiles
  set()       switch one on or off, or set its brightness (0-100)
Brand libraries are imported inside the methods: they are add-ons installed from Setup → Devices.
Settings (keys, passwords) live in the data folder, one file per brand, readable only by this user.
"""
import asyncio
import json
import logging
import os
import time
import uuid

import aiohttp

from . import store

log = logging.getLogger("more_hubs")
TIMEOUT = aiohttp.ClientTimeout(total=10)


class Hub:
    id = ""
    brand = ""
    fields = []          # [{"key", "label", "type": "text" | "password" | "email", "help"}]
    needs_setup = False  # True when nothing works until the fields are filled in
    cache_seconds = 15

    def __init__(self):
        self.path = os.path.join(store.DATA_DIR, f"{self.id}.json")
        self.settings = self._load()
        self.error = None
        self.tiles = []
        self.tiles_at = 0
        self.lock = asyncio.Lock()

    # ---- settings
    def _load(self):
        try:
            with open(self.path, encoding="utf-8") as f:
                return json.load(f)
        except (OSError, ValueError):
            return {}

    def _save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(self.settings, f)
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, self.path)

    def configured(self):
        return all(self.settings.get(f["key"]) for f in self.fields if not f.get("optional"))

    def status(self):
        return {"brand": self.brand, "error": self.error, "count": len(self.tiles),
                "configured": self.configured(), "needs_setup": self.needs_setup,
                "fields": [{**f, "value": "" if f["type"] == "password" else self.settings.get(f["key"], ""),
                            "set": bool(self.settings.get(f["key"]))} for f in self.fields]}

    async def configure(self, session, values):
        for f in self.fields:
            v = (values.get(f["key"]) or "").strip()
            if v or f["type"] != "password":   # a blank password box keeps the saved one
                self.settings[f["key"]] = v
        self._save()
        await self.reset()
        await self.list(session, force=True)
        if self.error:
            raise RuntimeError(self.error)
        return len(self.tiles)

    async def forget(self):
        self.settings = {}
        self._save()
        await self.reset()
        self.tiles, self.error = [], None

    async def reset(self):
        """Drop any open connection so the next list() starts over with the new settings."""

    # ---- devices
    async def list(self, session, force=False):
        if self.needs_setup and not self.configured():
            self.tiles, self.error = [], None
            return []
        async with self.lock:
            if force or time.time() - self.tiles_at > self.cache_seconds:
                try:
                    self.tiles = await self.fetch(session)
                    self.error = None
                except Exception as exc:  # noqa: BLE001
                    log.info("%s: %r", self.brand, exc)
                    self.error = f"{self.brand}: {exc}"
                self.tiles_at = time.time()
        return self.tiles

    async def set(self, session, dev_id, on=None, brightness=None):
        await self.control(session, dev_id.split(":", 1)[1], on, brightness)
        self.tiles_at = 0   # read the new state next time

    def tile(self, dev_id, name, kind="light", on=False, brightness=None, available=True):
        return {"id": f"{self.id}:{dev_id}", "brand": self.brand, "name": name, "kind": kind,
                "on": bool(on), "brightness": brightness, "available": available}

    async def fetch(self, session):
        raise NotImplementedError

    async def control(self, session, dev_id, on, brightness):
        raise NotImplementedError


# --------------------------------------------------------------------------- Govee (cloud API key)
class GoveeHub(Hub):
    id, brand, needs_setup, cache_seconds = "govee", "Govee", True, 60
    fields = [{"key": "api_key", "label": "Govee API key", "type": "password",
               "help": "In the Govee Home app: Profile → ⚙ Settings → Apply for API Key. It arrives by email."}]
    BASE = "https://openapi.api.govee.com/router/api/v1"

    def __init__(self):
        super().__init__()
        self.devices, self.devices_at = [], 0

    async def _call(self, session, method, path, body=None):
        headers = {"Govee-API-Key": self.settings.get("api_key", ""), "Content-Type": "application/json"}
        async with session.request(method, self.BASE + path, headers=headers, json=body, timeout=TIMEOUT) as r:
            data = await r.json(content_type=None)
            if r.status == 401 or data.get("code") == 401:
                raise RuntimeError("the API key was refused")
            if r.status >= 400 or data.get("code", 200) != 200:
                raise RuntimeError(data.get("message") or data.get("msg") or f"error {r.status}")
            return data

    async def fetch(self, session):
        if not self.devices or time.time() - self.devices_at > 600:
            self.devices = (await self._call(session, "GET", "/user/devices")).get("data", [])
            self.devices_at = time.time()
        tiles = []
        for d in self.devices:
            caps = {c.get("instance") for c in d.get("capabilities", [])}
            if "powerSwitch" not in caps:
                continue
            on, bri = False, None
            try:
                st = await self._call(session, "POST", "/device/state",
                                      {"requestId": uuid.uuid4().hex, "payload": {"sku": d["sku"], "device": d["device"]}})
                for c in st.get("payload", {}).get("capabilities", []):
                    val = (c.get("state") or {}).get("value")
                    if c.get("instance") == "powerSwitch":
                        on = val == 1
                    elif c.get("instance") == "brightness" and isinstance(val, (int, float)):
                        bri = int(val)
            except Exception as exc:  # noqa: BLE001
                log.info("Govee state %s: %r", d.get("deviceName"), exc)
            kind = "plug" if "socket" in (d.get("type") or "") else "light"
            if bri is None and "brightness" in caps:
                bri = 100
            tiles.append(self.tile(f"{d['sku']}|{d['device']}", d.get("deviceName") or d["sku"], kind, on,
                                   bri if "brightness" in caps else None))
        return tiles

    async def control(self, session, dev_id, on, brightness):
        sku, device = dev_id.split("|", 1)

        async def send(cap):
            await self._call(session, "POST", "/device/control",
                             {"requestId": uuid.uuid4().hex, "payload": {"sku": sku, "device": device, "capability": cap}})
        if brightness is not None:
            await send({"type": "devices.capabilities.range", "instance": "brightness", "value": max(1, min(100, int(brightness)))})
        if on is not None or brightness is not None:
            await send({"type": "devices.capabilities.on_off", "instance": "powerSwitch", "value": 1 if (on or on is None) else 0})


# --------------------------------------------------------------------------- LIFX (cloud token)
class LifxHub(Hub):
    id, brand, needs_setup, cache_seconds = "lifx", "LIFX", True, 20
    fields = [{"key": "token", "label": "LIFX personal access token", "type": "password",
               "help": "Sign in at cloud.lifx.com → your email (top right) → Personal access tokens → Generate new token."}]
    BASE = "https://api.lifx.com/v1"

    def _headers(self):
        return {"Authorization": f"Bearer {self.settings.get('token', '')}"}

    async def fetch(self, session):
        async with session.get(f"{self.BASE}/lights/all", headers=self._headers(), timeout=TIMEOUT) as r:
            if r.status == 401:
                raise RuntimeError("the token was refused")
            r.raise_for_status()
            lights = await r.json()
        return [self.tile(l["id"], l.get("label") or "LIFX light", "light", l.get("power") == "on",
                          round((l.get("brightness") or 0) * 100), bool(l.get("connected", True))) for l in lights]

    async def control(self, session, dev_id, on, brightness):
        body = {}
        if on is not None:
            body["power"] = "on" if on else "off"
        if brightness is not None:
            body.update(power="on", brightness=max(1, min(100, int(brightness))) / 100)
        async with session.put(f"{self.BASE}/lights/id:{dev_id}/state", headers=self._headers(), json=body, timeout=TIMEOUT) as r:
            if r.status >= 400:
                raise RuntimeError(f"LIFX said {r.status}")


# --------------------------------------------------------------------------- WiZ (local, found automatically)
class WizHub(Hub):
    id, brand, cache_seconds = "wiz", "WiZ", 10
    fields = [{"key": "names", "label": "Names (optional), e.g. 192.168.1.40=Kitchen, 192.168.1.41=Porch", "type": "text",
               "optional": True, "help": "WiZ bulbs on your Wi-Fi are found automatically. Name them here if you like."}]

    def __init__(self):
        super().__init__()
        self.bulbs = {}          # ip -> wizlight
        self.scanned_at = 0

    def _names(self):
        out = {}
        for part in (self.settings.get("names") or "").split(","):
            if "=" in part:
                ip, name = part.split("=", 1)
                out[ip.strip()] = name.strip()
        return out

    async def reset(self):
        self.scanned_at = 0

    async def _scan(self):
        from pywizlight import discovery, wizlight
        try:
            found = await discovery.discover_lights(wait_time=3)
        except OSError as exc:   # e.g. another program holds the discovery port; known bulbs still work
            log.info("WiZ discovery failed: %r", exc)
            found = []
        for b in found:
            self.bulbs.setdefault(b.ip, b)
        for ip in self.settings.get("known", []):   # bulbs seen before, in case a broadcast is missed
            if ip not in self.bulbs:
                self.bulbs[ip] = wizlight(ip)
        known = sorted(self.bulbs)
        if known != self.settings.get("known"):
            self.settings["known"] = known
            self._save()
        self.scanned_at = time.time()

    async def fetch(self, session):
        if time.time() - self.scanned_at > 600:
            await self._scan()
        names, tiles = self._names(), []
        for i, (ip, bulb) in enumerate(sorted(self.bulbs.items())):
            try:
                st = await asyncio.wait_for(bulb.updateState(), 4)
                if isinstance(st, list):   # newer pywizlight returns one state per light in the fixture
                    st = st[0]
                bri = st.get_brightness()
                tiles.append(self.tile(ip, names.get(ip) or f"WiZ light {i + 1}", "light", st.get_state(),
                                       round(bri / 255 * 100) if bri is not None else 100))
            except Exception:  # noqa: BLE001
                tiles.append(self.tile(ip, names.get(ip) or f"WiZ light {i + 1}", available=False))
        return tiles

    async def control(self, session, ip, on, brightness):
        from pywizlight import PilotBuilder, wizlight
        bulb = self.bulbs.get(ip) or wizlight(ip)
        if brightness is not None:
            await bulb.turn_on(PilotBuilder(brightness=max(10, min(255, round(int(brightness) * 255 / 100)))))
        elif on:
            await bulb.turn_on()
        else:
            await bulb.turn_off()


# --------------------------------------------------------------------------- Meross (cloud sign-in)
class MerossHub(Hub):
    id, brand, needs_setup, cache_seconds = "meross", "Meross", True, 15
    fields = [{"key": "email", "label": "Meross app email", "type": "email"},
              {"key": "password", "label": "Meross app password", "type": "password"},
              {"key": "region", "label": "Region (us, eu or ap)", "type": "text", "optional": True}]

    def __init__(self):
        super().__init__()
        self.client = self.manager = None

    async def reset(self):
        if self.manager:
            try:
                self.manager.close()
                await self.client.async_logout()
            except Exception:  # noqa: BLE001
                pass
        self.client = self.manager = None

    async def _connect(self):
        from meross_iot.http_api import MerossHttpClient
        from meross_iot.manager import MerossManager
        region = (self.settings.get("region") or "us").strip().lower()
        self.client = await MerossHttpClient.async_from_user_password(
            api_base_url=f"https://iotx-{region}.meross.com",
            email=self.settings["email"], password=self.settings["password"])
        self.manager = MerossManager(http_client=self.client)
        await self.manager.async_init()
        await self.manager.async_device_discovery()

    async def fetch(self, session):
        if not self.manager:
            await self._connect()
        tiles = []
        for dev in self.manager.find_devices():
            online = getattr(getattr(dev, "online_status", None), "name", "ONLINE") == "ONLINE"
            try:
                if online:
                    await dev.async_update()
            except Exception:  # noqa: BLE001
                online = False
            light = hasattr(dev, "get_luminance") and getattr(dev, "get_supports_luminance", lambda: False)()
            if light:
                tiles.append(self.tile(dev.uuid, dev.name, "light", dev.get_light_is_on(), dev.get_luminance(), online))
            elif hasattr(dev, "is_on"):
                tiles.append(self.tile(dev.uuid, dev.name, "plug", dev.is_on(channel=0), None, online))
        return tiles

    async def control(self, session, dev_uuid, on, brightness):
        if not self.manager:
            await self._connect()
        devs = self.manager.find_devices(device_uuids=[dev_uuid])
        if not devs:
            raise KeyError("That Meross device isn't on the account any more")
        dev = devs[0]
        if brightness is not None and hasattr(dev, "async_set_light_color"):
            await dev.async_set_light_color(onoff=True, luminance=max(1, min(100, int(brightness))))
        elif on:
            await dev.async_turn_on(channel=0)
        else:
            await dev.async_turn_off(channel=0)


# --------------------------------------------------------------------------- Wemo (local, found automatically)
class WemoHub(Hub):
    id, brand, cache_seconds = "wemo", "Wemo", 10

    def __init__(self):
        super().__init__()
        self.devices = {}
        self.scanned_at = 0

    async def reset(self):
        self.scanned_at = 0

    async def fetch(self, session):
        import pywemo
        loop = asyncio.get_running_loop()
        if time.time() - self.scanned_at > 600:
            for d in await loop.run_in_executor(None, pywemo.discover_devices):
                self.devices[d.serial_number] = d
            self.scanned_at = time.time()

        def read():
            out = []
            for serial, d in self.devices.items():
                dimmer = hasattr(d, "get_brightness")
                try:
                    on = bool(d.get_state(force_update=True))
                    bri = d.get_brightness(force_update=False) if dimmer else None
                    out.append(self.tile(serial, d.name, "light" if dimmer else "plug", on, bri))
                except Exception:  # noqa: BLE001
                    out.append(self.tile(serial, d.name, "light" if dimmer else "plug", available=False))
            return out
        return await loop.run_in_executor(None, read)

    async def control(self, session, serial, on, brightness):
        d = self.devices.get(serial)
        if d is None:
            raise KeyError("That Wemo device wasn't found")

        def do():
            if brightness is not None and hasattr(d, "set_brightness"):
                d.set_brightness(max(1, min(100, int(brightness))))
            elif on:
                d.on()
            else:
                d.off()
        await asyncio.get_running_loop().run_in_executor(None, do)


# --------------------------------------------------------------------------- Shelly (local, by IP address)
class ShellyHub(Hub):
    id, brand, needs_setup, cache_seconds = "shelly", "Shelly", True, 10
    fields = [{"key": "hosts", "label": "Shelly IP addresses, separated by commas", "type": "text",
               "help": "Find each one in the Shelly app: open the device → ⚙ Settings → Device information → IP address."}]

    def _hosts(self):
        return [h.strip() for h in (self.settings.get("hosts") or "").replace(";", ",").split(",") if h.strip()]

    async def _get(self, session, host, path):
        async with session.get(f"http://{host}{path}", timeout=aiohttp.ClientTimeout(total=5)) as r:
            r.raise_for_status()
            return await r.json(content_type=None)

    async def fetch(self, session):
        tiles = []
        for host in self._hosts():
            try:
                info = await self._get(session, host, "/shelly")
                base = info.get("name") or info.get("type") or info.get("model") or "Shelly"
                if info.get("gen", 1) >= 2:
                    st = await self._get(session, host, "/rpc/Shelly.GetStatus")
                    for key, val in sorted(st.items()):
                        if key.startswith(("switch:", "light:")):
                            kind, idx = key.split(":")
                            tiles.append(self.tile(f"{host}|2|{kind}|{idx}", base if idx == "0" else f"{base} {int(idx) + 1}",
                                                   "light" if kind == "light" else "plug", val.get("output"),
                                                   val.get("brightness") if kind == "light" else None))
                else:
                    st = await self._get(session, host, "/status")
                    for kind, key in (("relay", "relays"), ("light", "lights")):
                        for i, val in enumerate(st.get(key, [])):
                            tiles.append(self.tile(f"{host}|1|{kind}|{i}", base if i == 0 else f"{base} {i + 1}",
                                                   "light" if kind == "light" else "plug", val.get("ison"),
                                                   val.get("brightness") if kind == "light" else None))
            except Exception as exc:  # noqa: BLE001
                log.info("Shelly %s: %r", host, exc)
                tiles.append(self.tile(f"{host}|0|x|0", f"Shelly {host}", "plug", available=False))
        return tiles

    async def control(self, session, dev_id, on, brightness):
        host, gen, kind, idx = dev_id.split("|")
        if gen == "2":
            method = "Light.Set" if kind == "light" else "Switch.Set"
            q = f"id={idx}&on={'true' if (on or brightness is not None) else 'false'}"
            if brightness is not None and kind == "light":
                q += f"&brightness={max(1, min(100, int(brightness)))}"
            await self._get(session, host, f"/rpc/{method}?{q}")
        elif gen == "1":
            q = f"turn={'on' if (on or brightness is not None) else 'off'}"
            if brightness is not None and kind == "light":
                q += f"&brightness={max(1, min(100, int(brightness)))}"
            await self._get(session, host, f"/{kind}/{idx}?{q}")
        else:
            raise RuntimeError("That Shelly isn't responding")


HUBS = {cls.id: cls for cls in (WizHub, GoveeHub, LifxHub, MerossHub, WemoHub, ShellyHub)}
