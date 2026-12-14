"""One place that lists and controls every brand's devices (used by the screen and by voice)."""
import asyncio

from . import integrations
from .hue_hub import HueError


async def list_all(app):
    """Tiles for every brand that was added in Setup → Devices."""
    cfg = app["cfg"]
    on = lambda i: integrations.is_on(app, i)  # noqa: E731
    tiles, errors = [], {}
    kasa_task = asyncio.ensure_future(app["kasa"].list(cfg)) if on("kasa") else None
    if on("hue"):
        try:
            tiles += await app["hue"].list(app["http"], cfg)
        except Exception as exc:  # noqa: BLE001
            errors["hue"] = f"Can't reach the Hue Bridge ({exc})"
    if on("aidot"):
        tiles += await app["aidot"].list()
        errors["aidot"] = app["aidot"].error
    if on("hubspace"):
        hs = app["hubspace"]
        tiles += hs.list()
        errors["hubspace"] = hs.error if hs.state == "error" else None
    if kasa_task:
        tiles += await kasa_task
        errors["kasa"] = app["kasa"].error
    return tiles, errors


async def set_one(app, dev_id, on=None, brightness=None):
    """Raises KeyError / HueError with a message fit to show the user."""
    if dev_id.startswith("kasa:"):
        await app["kasa"].set(dev_id, on, brightness)
    elif dev_id.startswith("aidot:"):
        await app["aidot"].set(dev_id, on, brightness)
    elif dev_id.startswith("hubspace:"):
        await app["hubspace"].set(dev_id, on, brightness)
    elif dev_id.startswith("hue:"):
        await app["hue"].set(app["http"], app["cfg"], dev_id, on, brightness)
    else:
        raise KeyError("Unknown device")


__all__ = ["list_all", "set_one", "HueError"]
