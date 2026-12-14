"""AiDot / Linkind lights. Sign-in and the device list come from AiDot's cloud (python-aidot,
the library Home Assistant uses); switching and dimming then go straight to each bulb on the
home network."""
import json
import logging
import os
import time

# The brand's library is an add-on, installed from Setup → Devices when the brand is added.
try:
    from aidot.client import AidotClient
    from aidot.exceptions import AidotUserOrPassIncorrect
    AVAILABLE = True
except ImportError:
    AVAILABLE = False

from . import store

log = logging.getLogger("aidot")
LOGIN_FILE = os.path.join(store.DATA_DIR, "aidot_login.json")
REFRESH_SECONDS = 600


class AidotHub:
    def __init__(self):
        self.client = None
        self.devices = {}        # device id -> (device dict, DeviceClient)
        self.state = "signed_out"
        self.error = None
        self.username = None
        self._listed_at = 0

    def _save(self, login_info):
        with open(LOGIN_FILE, "w", encoding="utf-8") as f:
            json.dump(login_info, f)
        try:
            os.chmod(LOGIN_FILE, 0o600)
        except OSError:
            pass

    async def resume(self, session):
        try:
            with open(LOGIN_FILE, encoding="utf-8") as f:
                info = json.load(f)
        except (OSError, ValueError):
            return
        try:
            self.client = AidotClient(session, token=info)
            self.username = self.client.username
            self.state = "ready"
            await self.refresh_devices(force=True)
        except Exception as exc:  # noqa: BLE001
            log.warning("AiDot resume failed: %r", exc)
            self.state, self.error = "error", "The saved AiDot sign-in stopped working. Sign in again in Setup."

    async def login(self, session, username, password, country="US"):
        await self.logout(forget=False)
        client = AidotClient(session, country_code=country, username=username, password=password)
        try:
            info = await client.async_post_login()
        except AidotUserOrPassIncorrect as exc:
            await client.async_close()
            raise RuntimeError("AiDot didn't accept that email and password. If you signed up with "
                               "Google or Apple, set a password in the AiDot app first.") from exc
        self._save(info)
        self.client, self.username, self.state, self.error = client, username, "ready", None
        await self.refresh_devices(force=True)
        return self.state

    async def logout(self, forget=True):
        if self.client is not None:
            try:
                await self.client.async_close()
            except Exception:  # noqa: BLE001
                pass
        self.client, self.devices = None, {}
        if forget:
            try:
                os.remove(LOGIN_FILE)
            except OSError:
                pass
            self.state, self.error, self.username = "signed_out", None, None

    async def refresh_devices(self, force=False):
        if self.client is None or (not force and time.time() - self._listed_at < REFRESH_SECONDS):
            return
        self._listed_at = time.time()
        try:
            data = await self.client.async_get_all_device()
        except Exception as exc:  # noqa: BLE001  (token expired: refresh, then try once more)
            log.info("AiDot device list failed (%r); refreshing sign-in", exc)
            try:
                info = await self.client.async_refresh_token()
            except Exception:  # noqa: BLE001
                info = await self.client.async_post_login()
            self._save(info)
            data = await self.client.async_get_all_device()
        for dev in data.get("device_list", []):
            if dev.get("type") != "light" and dev.get("type") != "socket":
                continue
            dc = self.client.get_device_client(dev)
            self.devices[dev["id"]] = (dev, dc)
        self.error = None

    async def list(self):
        if self.state != "ready":
            return []
        try:
            await self.refresh_devices()
        except Exception as exc:  # noqa: BLE001
            log.warning("AiDot refresh failed: %r", exc)
            self.error = f"Can't reach AiDot ({exc})"
        tiles = []
        for dev_id, (dev, dc) in self.devices.items():
            st = dc.status
            is_light = dev.get("type") == "light"
            tiles.append({
                "id": f"aidot:{dev_id}", "brand": "AiDot", "kind": "light" if is_light else "plug",
                "name": dev.get("name") or "AiDot light", "on": bool(st.on),
                "brightness": round(st.dimming * 100 / 255) if is_light and dc.info.enable_dimming else None,
                "available": bool(st.online),
            })
        tiles.sort(key=lambda t: t["name"].lower())
        return tiles

    async def set(self, dev_id, on=None, brightness=None):
        entry = self.devices.get(dev_id.split(":", 1)[1])
        if entry is None:
            raise KeyError("That AiDot light isn't known. Try Refresh.")
        dc = entry[1]
        try:
            if brightness is not None:
                await dc.async_set_brightness(max(1, round(int(brightness) * 255 / 100)))
            elif on is not None:
                await (dc.async_turn_on() if on else dc.async_turn_off())
        except ConnectionError as exc:
            raise KeyError("That light isn't responding on the network right now.") from exc
