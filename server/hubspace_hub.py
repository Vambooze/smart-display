"""Hubspace (Home Depot / Commercial Electric, Defiant, Hampton Bay...) lights, plugs, switches
and fans, through the Afero cloud that the Hubspace app uses (aioafero library)."""
import json
import logging
import os

# The brand's library is an add-on, installed from Setup → Devices when the brand is added.
try:
    from aioafero.errors import InvalidAuth, OTPRequired
    from aioafero.v1.auth import AferoAuth
    from aioafero.v1 import AferoBridgeV1
    AVAILABLE = True
except ImportError:
    AVAILABLE = False

from . import store

log = logging.getLogger("hubspace")
TOKEN_FILE = os.path.join(store.DATA_DIR, "hubspace_token.json")


def _name(res):
    info = getattr(res, "device_information", None)
    return (getattr(info, "name", None) or getattr(info, "default_name", None)
            or getattr(info, "model", None) or "Hubspace device")


class HubspaceHub:
    def __init__(self):
        self.bridge = None
        self.auth = None           # pending login waiting for the emailed code
        self.username = None
        self.state = "signed_out"  # signed_out | needs_code | ready | error
        self.error = None
        self._saved_token = None

    # ---- sign-in
    def _save(self):
        token = self.bridge.refresh_token if self.bridge else None
        if token and token != self._saved_token:
            with open(TOKEN_FILE, "w", encoding="utf-8") as f:
                json.dump({"username": self.username, "refresh_token": token}, f)
            os.chmod(TOKEN_FILE, 0o600)
            self._saved_token = token

    async def _open(self, session, username, refresh_token, token=None, expiration=None):
        self.username = username
        self.bridge = await AferoBridgeV1.open(username, refresh_token, session, token=token,
                                               token_expiration=expiration, polling_interval=30)
        self.state, self.error = "ready", None
        self._save()

    async def resume(self, session):
        try:
            with open(TOKEN_FILE, encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, ValueError):
            return
        try:
            self._saved_token = data["refresh_token"]
            await self._open(session, data["username"], data["refresh_token"])
        except Exception as exc:  # noqa: BLE001
            log.warning("Hubspace resume failed: %r", exc)
            self.state, self.error = "error", "The saved Hubspace sign-in stopped working. Sign in again in Setup."

    async def login(self, session, username, password):
        await self.logout(forget=False)
        self.auth = AferoAuth.for_login(session, username, password)
        self.username = username
        try:
            tokens = await self.auth.login()
        except OTPRequired:
            self.state = "needs_code"
            return self.state
        except InvalidAuth as exc:
            self.auth, self.state = None, "signed_out"
            raise RuntimeError("Hubspace didn't accept that email and password.") from exc
        await self._open(session, username, tokens.refresh_token, tokens.token, tokens.expiration)
        self.auth = None
        return self.state

    async def verify(self, session, code):
        if self.auth is None:
            raise RuntimeError("Start the sign-in again.")
        tokens = await self.auth.submit_otp(code)
        await self._open(session, self.username, tokens.refresh_token, tokens.token, tokens.expiration)
        self.auth = None
        return self.state

    async def logout(self, forget=True):
        if self.bridge is not None:
            try:
                await self.bridge.close()
            except Exception:  # noqa: BLE001
                pass
        self.bridge = None
        if forget:
            try:
                os.remove(TOKEN_FILE)
            except OSError:
                pass
            self._saved_token = None
            self.state, self.error = "signed_out", None

    # ---- devices
    def list(self):
        if self.state != "ready" or self.bridge is None:
            return []
        self._save()  # the refresh token can rotate; keep the newest
        tiles = []
        for light in self.bridge.lights:
            dim = getattr(light, "dimming", None)
            tiles.append({"id": f"hubspace:light:{light.id}", "brand": "Hubspace", "kind": "light",
                          "name": _name(light), "on": bool(light.on and light.on.on),
                          "brightness": dim.brightness if dim else None, "available": bool(light.available)})
        for sw in self.bridge.switches:
            instances = sw.on or {}
            for inst, feat in instances.items():
                label = _name(sw) + (f" · {inst}" if len(instances) > 1 and inst else "")
                tiles.append({"id": f"hubspace:switch:{sw.id}:{inst or ''}", "brand": "Hubspace", "kind": "plug",
                              "name": label, "on": bool(feat.on), "brightness": None,
                              "available": bool(sw.available)})
        for fan in self.bridge.fans:
            speed = getattr(fan, "speed", None)
            tiles.append({"id": f"hubspace:fan:{fan.id}", "brand": "Hubspace", "kind": "fan",
                          "name": _name(fan), "on": bool(fan.on and fan.on.on),
                          "brightness": speed.speed if speed else None, "available": bool(fan.available)})
        return tiles

    def debug(self):
        """What the Hubspace cloud returned, without secrets (for troubleshooting)."""
        if self.bridge is None:
            return {"state": self.state, "error": self.error}
        out = {"state": self.state, "controllers": {}, "raw_devices": []}
        for name, ctl in getattr(self.bridge, "_controllers", {}).items():
            out["controllers"][name] = [{"id": getattr(i, "id", None), "name": _name(i),
                                         "type": type(i).__name__} for i in ctl]
        for dev in getattr(self.bridge, "_known_afero_devices", {}).values():
            out["raw_devices"].append({"class": getattr(dev, "device_class", None),
                                       "name": getattr(dev, "friendly_name", None),
                                       "model": getattr(dev, "model", None)})
        return out

    async def set(self, dev_id, on=None, brightness=None):
        if self.bridge is None:
            raise KeyError("Hubspace isn't signed in.")
        _, kind, rest = dev_id.split(":", 2)
        if kind == "light":
            ctl = self.bridge.lights
            if brightness is not None:
                await ctl.set_brightness(rest, int(brightness))
            elif on is not None:
                await (ctl.turn_on(rest) if on else ctl.turn_off(rest))
        elif kind == "fan":
            ctl = self.bridge.fans
            if brightness is not None:
                await ctl.set_speed(rest, int(brightness))
            elif on is not None:
                await (ctl.turn_on(rest) if on else ctl.turn_off(rest))
        elif kind == "switch":
            device_id, inst = rest.rsplit(":", 1)
            ctl = self.bridge.switches
            await (ctl.turn_on(device_id, instance=inst or None) if on else ctl.turn_off(device_id, instance=inst or None))
        else:
            raise KeyError("Unknown Hubspace device")
