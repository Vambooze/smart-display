"""TP-Link Kasa plugs, switches, strips and bulbs on the local network (python-kasa)."""
import asyncio
import logging
import time

# The brand's library is an add-on, installed from Setup → Devices when the brand is added.
try:
    from kasa import Credentials, Discover, Module
    AVAILABLE = True
except ImportError:
    AVAILABLE = False

log = logging.getLogger("kasa")

REDISCOVER_SECONDS = 600


class KasaHub:
    def __init__(self):
        self.devices = {}      # host -> kasa.Device
        self.last_discovery = 0
        self.error = None
        self._lock = asyncio.Lock()

    async def discover(self, cfg, force=False):
        async with self._lock:
            if not force and time.time() - self.last_discovery < REDISCOVER_SECONDS and self.devices:
                return
            creds = None
            if cfg["kasa"].get("username") and cfg["kasa"].get("password"):
                creds = Credentials(cfg["kasa"]["username"], cfg["kasa"]["password"])
            try:
                found = await Discover.discover(credentials=creds, discovery_timeout=4)
                for host, dev in found.items():
                    try:
                        await dev.update()
                    except Exception as exc:  # noqa: BLE001  (newer models need the TP-Link sign-in)
                        log.warning("Kasa %s: %r", host, exc)
                        continue
                    old = self.devices.get(host)
                    if old is not None and old is not dev:
                        try:
                            await old.disconnect()
                        except Exception:  # noqa: BLE001
                            pass
                    self.devices[host] = dev
                self.error = None
            except Exception as exc:  # noqa: BLE001
                log.warning("Kasa discovery failed: %r", exc)
                self.error = str(exc)
            self.last_discovery = time.time()

    @staticmethod
    def _tile(dev, host, index=None):
        light = dev.modules.get(Module.Light) if hasattr(dev, "modules") else None
        brightness = None
        if light is not None and getattr(light, "has_feature", lambda *_: True)("brightness"):
            try:
                brightness = light.brightness
            except Exception:  # noqa: BLE001
                brightness = None
        dev_id = f"kasa:{host}" + (f":{index}" if index is not None else "")
        return {
            "id": dev_id,
            "brand": "Kasa",
            "name": dev.alias or dev.model,
            "kind": "light" if brightness is not None else "plug",
            "on": bool(dev.is_on),
            "brightness": brightness,
            "available": True,
        }

    async def list(self, cfg):
        await self.discover(cfg)
        tiles = []
        for host, dev in list(self.devices.items()):
            try:
                await dev.update()
            except Exception as exc:  # noqa: BLE001
                log.info("Kasa %s unreachable: %r", host, exc)
                tiles.append({"id": f"kasa:{host}", "brand": "Kasa", "name": dev.alias or host,
                              "kind": "plug", "on": False, "available": False})
                continue
            if dev.children:
                for i, child in enumerate(dev.children):
                    tiles.append(self._tile(child, host, i))
            else:
                tiles.append(self._tile(dev, host))
        return tiles

    def _resolve(self, dev_id):
        parts = dev_id.split(":")
        dev = self.devices.get(parts[1])
        if dev is None:
            raise KeyError("That Kasa device isn't on the network right now.")
        if len(parts) > 2:
            return dev.children[int(parts[2])]
        return dev

    async def set(self, dev_id, on=None, brightness=None):
        dev = self._resolve(dev_id)
        if brightness is not None:
            light = dev.modules.get(Module.Light)
            if light is not None:
                await light.set_brightness(int(brightness))
        if on is not None:
            await (dev.turn_on() if on else dev.turn_off())
        await (dev.parent or dev).update()
