"""Reads each person's Google / Outlook / iCloud calendars from their private iCal (.ics) links
and merges them with the events added on the display itself."""
import asyncio
import logging
import time
from datetime import date, datetime, timedelta

import aiohttp
import icalendar
import recurring_ical_events

from . import store

log = logging.getLogger("calendars")

CACHE_SECONDS = 300
_cache = {}            # url -> (fetched_at, icalendar.Calendar or None, error)
_locks = {}


def _normalize_url(url):
    url = url.strip()
    if url.startswith("webcal://"):
        url = "https://" + url[len("webcal://"):]
    return url


async def _fetch(session, url):
    url = _normalize_url(url)
    hit = _cache.get(url)
    if hit and time.time() - hit[0] < CACHE_SECONDS:
        return hit[1], hit[2]
    lock = _locks.setdefault(url, asyncio.Lock())
    async with lock:
        hit = _cache.get(url)
        if hit and time.time() - hit[0] < CACHE_SECONDS:
            return hit[1], hit[2]
        try:
            async with session.get(url, timeout=aiohttp.ClientTimeout(total=20)) as resp:
                resp.raise_for_status()
                text = await resp.read()
            cal = icalendar.Calendar.from_ical(text)
            _cache[url] = (time.time(), cal, None)
        except Exception as exc:  # noqa: BLE001
            log.warning("Calendar %s failed: %r", url[:60], exc)
            # keep showing the last good copy if there is one
            old = hit[1] if hit else None
            _cache[url] = (time.time() - CACHE_SECONDS + 60, old, str(exc))  # retry in a minute
        return _cache[url][1], _cache[url][2]


def _iso(value):
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            value = value.astimezone()  # display in the device's local time
            value = value.replace(tzinfo=None)
        return value.isoformat(timespec="minutes")
    return value.isoformat()


def _event_dict(comp, person, cal_label):
    start = comp.get("DTSTART").dt
    end_prop = comp.get("DTEND")
    if end_prop is not None:
        end = end_prop.dt
    elif comp.get("DURATION") is not None:
        end = start + comp.get("DURATION").dt
    else:
        end = start + (timedelta(days=1) if not isinstance(start, datetime) else timedelta(hours=1))
    all_day = not isinstance(start, datetime)
    uid = str(comp.get("UID", ""))
    return {
        "id": f"{person['id']}:{uid}:{_iso(start)}",
        "title": str(comp.get("SUMMARY", "(No title)")),
        "start": _iso(start),
        "end": _iso(end),
        "allDay": all_day,
        "location": str(comp.get("LOCATION", "") or ""),
        "personId": person["id"],
        "calendar": cal_label,
        "editable": False,
    }


async def events_between(session, cfg, start: date, end: date):
    """All events overlapping [start, end) for everyone, plus feed errors to show in Setup."""
    jobs = []
    for person in cfg["people"]:
        for cal in person.get("calendars", []):
            if cal.get("url"):
                jobs.append((person, cal, _fetch(session, cal["url"])))
    results = await asyncio.gather(*(j[2] for j in jobs))
    events, errors = [], []
    for (person, cal, _), (ical, err) in zip(jobs, results):
        label = cal.get("label") or "Calendar"
        if err:
            errors.append({"personId": person["id"], "calendar": label, "error": err})
        if ical is None:
            continue
        try:
            for comp in recurring_ical_events.of(ical).between(start, end):
                if str(comp.get("STATUS", "")).upper() == "CANCELLED":
                    continue
                events.append(_event_dict(comp, person, label))
        except Exception as exc:  # noqa: BLE001
            log.warning("Could not read events from %s: %r", label, exc)
            errors.append({"personId": person["id"], "calendar": label, "error": str(exc)})

    s_iso, e_iso = start.isoformat(), end.isoformat()
    for ev in store.load_events():
        if ev["start"] < e_iso and ev["end"] > s_iso:
            events.append(dict(ev, calendar="On this display", editable=True))
    events.sort(key=lambda e: (e["start"], not e["allDay"]))
    return events, errors


def forget_cache():
    _cache.clear()
