"""One place that lists and controls every brand's devices (used by the screen and by voice)."""
import asyncio

from .hue_hub import HueError


async def list_all(app):
    cfg = app["cfg"]
    kasa_task = asyncio.ensure_future(app["kasa"].list(cfg))
    hue_tiles, hue_err = [], None
    try:
        hue_tiles = await app["hue"].list(app["http"], cfg)
    except Exception as exc:  # noqa: BLE001
        hue_err = f"Can't reach the Hue Bridge ({exc})"
    kasa_tiles = await kasa_task
    hs, ad = app["hubspace"], app["aidot"]
    aidot_tiles = await ad.list()
    errors = {"hue": hue_err, "kasa": app["kasa"].error,
              "hubspace": hs.error if hs.state == "error" else None,
              "aidot": ad.error}
    return hue_tiles + aidot_tiles + hs.list() + kasa_tiles, errors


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
