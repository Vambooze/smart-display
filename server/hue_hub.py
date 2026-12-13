"""Philips Hue lights and rooms, through the Hue Bridge's local API (v1)."""
import logging
import ssl

import aiohttp

log = logging.getLogger("hue")

# The Hue Bridge serves HTTPS with a certificate signed by Signify's own CA, which
# no operating system trusts. This context is used only for the bridge on the home network.
_BRIDGE_SSL = ssl.create_default_context()
_BRIDGE_SSL.check_hostname = False
_BRIDGE_SSL.verify_mode = ssl.CERT_NONE

TIMEOUT = aiohttp.ClientTimeout(total=6)


class HueError(Exception):
    pass


class HueHub:
    async def discover(self, session):
        """Find bridges on the network via Philips' discovery service."""
        try:
            async with session.get("https://discovery.meethue.com/", timeout=TIMEOUT) as resp:
                data = await resp.json(content_type=None)
            return [b.get("internalipaddress") for b in data if b.get("internalipaddress")]
        except Exception as exc:  # noqa: BLE001
            log.warning("Hue discovery failed: %r", exc)
            return []

    async def _call(self, session, method, ip, path, body=None):
        url = f"https://{ip}/api{path}"
        async with session.request(method, url, json=body, ssl=_BRIDGE_SSL, timeout=TIMEOUT) as resp:
            data = await resp.json(content_type=None)
        if isinstance(data, list) and data and isinstance(data[0], dict) and "error" in data[0]:
            raise HueError(data[0]["error"].get("description", "Hue bridge error"))
        return data

    async def pair(self, session, ip):
        """Needs the round button on the bridge pressed in the last 30 seconds."""
        try:
            data = await self._call(session, "POST", ip, "", {"devicetype": "smartdisplay#kiosk"})
        except HueError as exc:
            if "link button" in str(exc):
                raise HueError("Press the round button on top of the Hue Bridge, then tap Pair again "
                               "within 30 seconds.") from exc
            raise
        return data[0]["success"]["username"]

    async def list(self, session, cfg):
        ip, user = cfg["hue"].get("bridge_ip"), cfg["hue"].get("username")
        if not ip or not user:
            return []
        lights = await self._call(session, "GET", ip, f"/{user}/lights")
        groups = await self._call(session, "GET", ip, f"/{user}/groups")
        tiles = []
        for gid, g in groups.items():
            if g.get("type") not in ("Room", "Zone"):
                continue
            state = g.get("state", {})
            bri = g.get("action", {}).get("bri")
            tiles.append({
                "id": f"hue:group:{gid}", "brand": "Hue", "kind": "room",
                "name": g.get("name", "Room"), "on": bool(state.get("any_on")),
                "brightness": round(bri / 254 * 100) if bri is not None else None,
                "available": True, "lights": len(g.get("lights", [])),
            })
        for lid, l in lights.items():
            st = l.get("state", {})
            bri = st.get("bri")
            tiles.append({
                "id": f"hue:light:{lid}", "brand": "Hue", "kind": "light",
                "name": l.get("name", "Light"), "on": bool(st.get("on")),
                "brightness": round(bri / 254 * 100) if bri is not None else None,
                "available": bool(st.get("reachable", True)),
            })
        return tiles

    async def set(self, session, cfg, dev_id, on=None, brightness=None):
        ip, user = cfg["hue"].get("bridge_ip"), cfg["hue"].get("username")
        _, kind, num = dev_id.split(":")
        body = {}
        if on is not None:
            body["on"] = bool(on)
        if brightness is not None:
            body["bri"] = max(1, min(254, round(int(brightness) / 100 * 254)))
            body.setdefault("on", True)
        path = f"/{user}/groups/{num}/action" if kind == "group" else f"/{user}/lights/{num}/state"
        await self._call(session, "PUT", ip, path, body)
