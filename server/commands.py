"""Understands what was said after the wake word and does it.

Input is plain lowercase text from the speech recognizer (numbers come as words, e.g.
"fifty percent"). Output is {"say": text to speak, "show": view to open, "live": camera}.
"""
import difflib
import re
from datetime import date, datetime, timedelta

from . import calendars, store
from . import devices as device_hub

WORD_NUM = {
    "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
    "nine": 9, "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
    "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19, "twenty": 20, "thirty": 30,
    "forty": 40, "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90, "hundred": 100,
    "half": 50, "full": 100, "max": 100, "maximum": 100,
}
WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
FILLER = re.compile(r"^(?:please |can you |could you |would you |hey |okay |ok |um |uh )+")
WMO_WORDS = [(0, "clear"), (2, "partly cloudy"), (3, "cloudy"), (48, "foggy"), (57, "drizzly"),
             (67, "rainy"), (77, "snowy"), (82, "showery"), (86, "snowy"), (99, "stormy")]


def words_to_number(text):
    """'fifty five' -> 55, '20' -> 20, 'half' -> 50. None if there is no number."""
    m = re.search(r"\d+", text)
    if m:
        return int(m.group())
    total, found = 0, False
    for w in text.split():
        if w in WORD_NUM:
            found = True
            total = total * 100 if WORD_NUM[w] == 100 and total else total + WORD_NUM[w]
    return total if found else None


def split_items(text):
    parts = re.split(r",|\band\b|\bplus\b|\balso\b", text)
    out = []
    for p in parts:
        p = re.sub(r"^\s*(?:some|a|an|the|more)\s+", "", p.strip())
        if p:
            out.append(p)
    return out


def which_list(name):
    name = (name or "").strip()
    if re.search(r"to ?do|chore|task", name):
        return "todo"
    for lst in store.load_lists()["lists"]:
        if lst["name"].lower() in name or name in lst["name"].lower():
            return lst["id"]
    return "groceries"


def list_name(list_id):
    if list_id == "groceries":
        return "grocery"
    for lst in store.load_lists()["lists"]:
        if lst["id"] == list_id:
            return lst["name"].lower()
    return "list"


def say_list(words):
    words = list(words)
    if len(words) <= 1:
        return "".join(words)
    return ", ".join(words[:-1]) + " and " + words[-1]


def clock(dt, cfg):
    if cfg.get("clock_24h"):
        return dt.strftime("%H:%M")
    hour = dt.hour % 12 or 12
    suffix = "a m" if dt.hour < 12 else "p m"
    return f"{hour}:{dt.minute:02d} {suffix}" if dt.minute else f"{hour} {suffix}"


def best_match(phrase, candidates, key=lambda c: c["name"], cutoff=0.55):
    """Fuzzy-match a spoken name against device / camera / person names."""
    phrase = re.sub(r"\b(the|my|our|light|lights|lamp|plug|switch)\b", " ", phrase).strip() or phrase
    best, score = None, 0.0
    for c in candidates:
        name = key(c).lower()
        s = difflib.SequenceMatcher(None, phrase, name).ratio()
        if phrase in name or name in phrase:
            s = max(s, 0.9)
        if s > score:
            best, score = c, s
    return best if score >= cutoff else None


# --------------------------------------------------------------------------- handlers

async def handle(app, text, person_id=None):
    text = FILLER.sub("", text.lower().strip()).strip()
    if not text:
        return {"say": "Yes?"}
    cfg = app["cfg"]

    # ---- time and date
    if re.search(r"\bwhat(?:'s| is)? the time\b|\bwhat time is it\b|^time$", text):
        return {"say": f"It's {clock(datetime.now(), cfg)}."}
    if re.search(r"\bwhat(?:'s| is) (?:the |today's )?date\b|\bwhat day is (?:it|today)\b", text):
        return {"say": f"Today is {datetime.now():%A, %B} {datetime.now().day}."}

    # ---- timers, dinner and notes
    result = timer_command(app, text)
    if result:
        return result
    result = meal_command(text)
    if result:
        return result
    m = re.match(r"^(?:leave|write|post|add)\s+(?:a\s+)?note\s+(?:that\s+|saying\s+|to\s+say\s+)?(.+)$", text)
    if m:
        note = m.group(1).strip()
        store.add_note(note[:1].upper() + note[1:], person_id)
        return {"say": "Note posted.", "refresh": "notes", "show": "today"}

    # ---- lists
    m = re.match(r"^(?:add|put|write down)\s+(.+?)\s+(?:to|on|onto)\s+(?:the |my |our )?([\w\s-]*?)\s*list$", text)
    if m or re.match(r"^(?:add|put)\s+", text):
        items_text, list_word = (m.group(1), m.group(2)) if m else (re.sub(r"^(?:add|put)\s+", "", text), "grocery")
        list_id = which_list(list_word)
        items = split_items(items_text)
        if not items:
            return {"say": "What should I add?"}
        store.add_list_items(list_id, items, person_id)
        return {"say": f"Added {say_list(items)} to the {list_name(list_id)} list.", "refresh": "lists"}

    m = re.match(r"^(?:remove|take|delete|cross)\s+(.+?)\s+(?:off|from)\s+(?:of\s+)?(?:the |my |our )?([\w\s-]*?)\s*list$", text)
    if m:
        list_id = which_list(m.group(2))
        items = split_items(m.group(1))
        lst = next(l for l in store.load_lists()["lists"] if l["id"] == list_id)
        names = []
        for it in items:
            hit = best_match(it, lst["items"], cutoff=0.6)
            if hit:
                names.append(hit["name"])
        if not names:
            return {"say": f"I couldn't find {say_list(items)} on the {list_name(list_id)} list."}
        store.remove_list_items(list_id, names=names)
        return {"say": f"Removed {say_list(n.lower() for n in names)}.", "refresh": "lists"}

    m = re.search(r"(?:what's|what is|read|tell me)\s+(?:on\s+)?(?:the |my |our )?([\w\s-]*?)\s*list", text)
    if m:
        list_id = which_list(m.group(1))
        lst = next(l for l in store.load_lists()["lists"] if l["id"] == list_id)
        items = [i["name"].lower() for i in lst["items"] if not i["done"]]
        if not items:
            return {"say": f"The {list_name(list_id)} list is empty.", "show": "lists"}
        return {"say": f"{len(items)} thing{'s' if len(items) > 1 else ''} on the {list_name(list_id)} list: "
                       f"{say_list(items)}.", "show": "lists"}

    # ---- weather
    if "weather" in text or re.search(r"\b(rain|snow|cold|hot|temperature)\b", text):
        return await weather(app, text)

    # ---- calendar
    if re.search(r"\b(calendar|schedule|plans?|events?|happening|agenda|what do (?:i|we) have|what's next|what is next)\b", text):
        return await calendar(app, text)

    # ---- show a screen or a camera
    m = re.match(r"^(?:show|open|go to|display)\s+(?:me\s+)?(?:the\s+)?(.+)$", text)
    if m:
        target = m.group(1)
        if "camera" in target or "door" in target or "yard" in target:
            hub = app["blink"]
            if hub.state == "ready" and hub.blink:
                cams = [{"name": n} for n in hub.blink.cameras]
                cam = best_match(re.sub(r"\bcameras?\b", "", target).strip() or target, cams, cutoff=0.45)
                if cam:
                    return {"say": f"Here's the {cam['name']}.", "show": "cameras", "live": cam["name"]}
            return {"say": "Here are the cameras.", "show": "cameras"}
        for view, words in (("meals", ("meal", "dinner", "menu")), ("lists", ("list", "grocer", "shopping")), ("calendar", ("calendar", "week", "month")),
                            ("home", ("light", "home", "device", "plug")), ("today", ("today", "home screen"))):
            if any(w in target for w in words):
                return {"say": "", "show": view}

    # ---- security: never by voice
    if re.search(r"\b(arm|disarm|unlock)\b", text):
        return {"say": "For safety, arming and disarming has to be done on the screen."}

    # ---- devices
    result = await device_command(app, text)
    if result:
        return result

    return {"say": "Sorry, I didn't understand that. You can say things like: add milk to the grocery list, "
                   "turn off the kitchen lights, or what's on the calendar today."}


async def device_command(app, text):
    on = off = level = None
    target = None
    m = re.match(r"^(?:turn|switch|shut|power)\s+(on|off)\s+(?:the\s+)?(.+)$", text) \
        or re.match(r"^(?:turn|switch|shut|power)\s+(?:the\s+)?(.+?)\s+(on|off)$", text)
    if m:
        a, b = m.groups()
        state, target = (a, b) if a in ("on", "off") else (b, a)
        on = state == "on"
    else:
        m = re.match(r"^(?:set|dim|brighten|make)\s+(?:the\s+)?(.+?)\s+(?:to|at)\s+(.+?)(?:\s*percent|%)?$", text) \
            or re.match(r"^(?:dim|brighten)\s+(?:the\s+)?(.+)$", text)
        if m:
            target = m.group(1)
            level = words_to_number(m.group(2)) if m.lastindex and m.lastindex >= 2 else None
            if level is None:
                level = 30 if text.startswith("dim") else 100
            level = min(level, 100)
        else:
            m = re.match(r"^(?:the\s+)?(.+?)\s+(on|off)$", text)  # "kitchen lights off"
            if not m:
                return None
            target, state = m.groups()
            on = state == "on"

    tiles, _ = await device_hub.list_all(app)
    tiles = [t for t in tiles if t.get("available", True)]
    if not tiles:
        return {"say": "I don't see any lights or plugs yet. Set them up on the screen first."}

    everything = re.search(r"\b(all|every|everything)\b", target)
    if everything:
        if "light" in target:
            rooms = [t for t in tiles if t["kind"] == "room"]
            chosen = rooms + [t for t in tiles if t["kind"] == "light" and t["brand"] != "Hue"] if rooms \
                else [t for t in tiles if t["kind"] == "light"]
        else:
            rooms = [t for t in tiles if t["kind"] == "room"]
            chosen = rooms + [t for t in tiles if t["brand"] != "Hue"] if rooms else tiles
    else:
        hit = best_match(target, tiles)
        if hit is None:
            return {"say": f"I couldn't find {target}."}
        chosen = [hit]

    errors = 0
    for t in chosen:
        try:
            if level is not None and t.get("brightness") is not None:
                await device_hub.set_one(app, t["id"], None, level)
            elif level is not None:
                await device_hub.set_one(app, t["id"], level > 0, None)
            else:
                await device_hub.set_one(app, t["id"], on, None)
        except Exception:  # noqa: BLE001
            errors += 1
    label = "everything" if everything and "light" not in target else ("all the lights" if everything else chosen[0]["name"])
    if errors == len(chosen):
        return {"say": f"Sorry, {label} didn't respond."}
    if level is not None:
        return {"say": f"{label} set to {level} percent.", "refresh": "home"}
    return {"say": f"Turned {'on' if on else 'off'} {label}.", "refresh": "home"}


def _day_from_text(text):
    today = date.today()
    if "tomorrow" in text:
        return today + timedelta(days=1), 1, "tomorrow"
    if "this week" in text or "week" in text:
        return today, 7, "this week"
    if "weekend" in text:
        sat = today + timedelta(days=(5 - today.weekday()) % 7)
        return sat, 2, "this weekend"
    for i, wd in enumerate(WEEKDAYS):
        if wd in text:
            d = today + timedelta(days=(i - today.weekday()) % 7)
            return d, 1, f"on {wd.capitalize()}"
    return today, 1, "today"


async def calendar(app, text):
    cfg = app["cfg"]
    people = cfg["people"]
    who = None
    for p in people:
        if re.search(rf"\b{re.escape(p['name'].lower())}('s|s)?\b", text):
            who = p
    if re.search(r"what's next|what is next|next event", text):
        start, days, when = date.today(), 14, "next"
    else:
        start, days, when = _day_from_text(text)
    events, _ = await calendars.events_between(app["http"], cfg, start, start + timedelta(days=days))
    if who:
        events = [e for e in events if e["personId"] == who["id"]]
    now = datetime.now()
    if when == "today":
        events = [e for e in events if e["allDay"] or datetime.fromisoformat(e["end"]) > now]
    if when == "next":
        events = [e for e in events if not e["allDay"] and datetime.fromisoformat(e["start"]) > now][:1]
    whose = f"{who['name']} has" if who else "there's"
    if not events:
        return {"say": f"Nothing {('coming up' if when == 'next' else when)}{(' for ' + who['name']) if who else ''}.",
                "show": "calendar" if days > 1 else "today"}
    names = {p["id"]: p["name"] for p in people}
    parts = []
    for e in events[:6]:
        start_dt = datetime.fromisoformat(e["start"]) if not e["allDay"] else None
        bit = e["title"]
        if start_dt:
            bit += f" at {clock(start_dt, cfg)}"
            if days > 1 or when == "next":
                bit += f" {start_dt:%A}" if start_dt.date() != date.today() else " today"
        if not who and len(people) > 1 and e["personId"] in names and names[e["personId"]] != "Family":
            bit += f" for {names[e['personId']]}"
        parts.append(bit)
    extra = f", plus {len(events) - 6} more" if len(events) > 6 else ""
    if when == "next":
        return {"say": f"Next up: {parts[0]}."}
    count = f"{len(events)} thing{'s' if len(events) > 1 else ''}"
    return {"say": f"{when.capitalize() if when != 'today' else 'Today'} {whose.lower() if who else 'there are'} "
                   f"{count}: {say_list(parts)}{extra}.".replace("there are 1 thing", "there's 1 thing"),
            "show": "calendar" if days > 1 else "today"}


async def weather(app, text):
    from .app import get_weather  # late import: app imports this module
    data = await get_weather(app)
    if not data:
        return {"say": "I don't know where you are yet. Set your town in Setup to get the weather."}

    def words(code):
        return next(w for limit, w in WMO_WORDS if code <= limit)
    d = data["daily"]
    i = 1 if "tomorrow" in text else 0
    hi, lo = round(d["temperature_2m_max"][i]), round(d["temperature_2m_min"][i])
    rain = d["precipitation_probability_max"][i] or 0
    rain_txt = f", with a {rain} percent chance of rain" if rain >= 20 else ""
    if i == 0:
        now = round(data["current"]["temperature_2m"])
        return {"say": f"It's {now} degrees and {words(data['current']['weather_code'])}. "
                       f"Today's high is {hi} and the low is {lo}{rain_txt}."}
    return {"say": f"Tomorrow looks {words(d['weather_code'][1])}, with a high of {hi} and a low of {lo}{rain_txt}."}


# --------------------------------------------------------------------------- timers
UNITS = {"second": 1, "sec": 1, "minute": 60, "min": 60, "hour": 3600, "hr": 3600}


def parse_duration(text):
    """'ten minutes' -> 600, 'an hour and a half' -> 5400, '1 hour 20 minutes' -> 4800."""
    if re.fullmatch(r"(?:for\s+)?(?:a\s+)?half (?:an|a) hour", text.strip()) or re.search(r"\bhalf an hour\b", text):
        return 1800
    text = re.sub(r"\ban?\s+(hour|minute|second)", r"one \1", text)
    total, found = 0, False
    for m in re.finditer(r"((?:[\w-]+\s+){0,3}?)(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b", text):
        words = m.group(1).replace("-", " ").replace(" and ", " ")
        words = " ".join(w for w in words.split() if w in WORD_NUM or w.isdigit() or w == "a")
        n = words_to_number(words) if words.strip() not in ("", "a") else 1
        if words.strip() == "half":
            n = 0.5
        unit = UNITS[re.sub(r"s$", "", m.group(2))]
        total += (n or 1) * unit
        found = True
    if found and re.search(r"(hour|minute)s?\s+and\s+a\s+half", text):
        unit = 3600 if re.search(r"hours?\s+and\s+a\s+half", text) else 60
        total += unit // 2
    if not found and re.search(r"half (?:an|a) hour", text):
        return 1800
    return int(total) if found else None


def say_duration(seconds):
    seconds = int(round(seconds))
    h, rest = divmod(seconds, 3600)
    m, s = divmod(rest, 60)
    parts = []
    if h:
        parts.append(f"{h} hour{'s' if h != 1 else ''}")
    if m:
        parts.append(f"{m} minute{'s' if m != 1 else ''}")
    if s and not h:
        parts.append(f"{s} second{'s' if s != 1 else ''}")
    return say_list(parts) or "0 seconds"


def timer_command(app, text):
    timers = app["timers"]
    if "timer" not in text and "alarm" not in text and not re.search(r"time left|how much time", text):
        return None
    if re.search(r"\b(cancel|stop|delete|clear|remove)\b", text):
        m = re.search(r"(?:cancel|stop|delete|clear|remove)\s+(?:the\s+)?(?:all\s+)?(?:the\s+)?([\w\s]*?)\s*timers?", text)
        label = (m.group(1).strip() if m else "")
        if label in ("", "all", "my", "every"):
            n = timers.remove()
        else:
            n = timers.remove(label=label) or (timers.remove() if len(timers.running()) == 1 else 0)
        return {"say": "Timer cancelled." if n == 1 else (f"{n} timers cancelled." if n else "There's no timer running."),
                "refresh": "timers"}
    if re.search(r"how (much|long)|time left|left on", text):
        running = timers.running()
        if not running:
            return {"say": "There's no timer running."}
        import time as _t
        bits = [f"{say_duration(t['ends'] - _t.time())} left{(' on the ' + t['label'] + ' timer') if t['label'] else ''}"
                for t in running[:3]]
        return {"say": say_list(bits).capitalize() + "."}
    seconds = parse_duration(text)
    if not seconds:
        return {"say": "How long should the timer be?"} if re.search(r"\b(set|start)\b", text) else None
    m = re.search(r"(?:set|start)\s+(?:a|an|the)\s+(.+?)\s+timer", text)
    label = m.group(1) if m and not parse_duration(m.group(1)) else ""
    m2 = re.search(r"timer\s+for\s+(?:the\s+)?([a-z ]+?)\s+for\s+", text)
    if not label and m2 and not parse_duration(m2.group(1)):
        label = m2.group(1)
    timers.add(seconds, label)
    return {"say": f"{(label.capitalize() + ' timer') if label else 'Timer'} set for {say_duration(seconds)}.",
            "refresh": "timers"}


# --------------------------------------------------------------------------- dinner
def _meal_day(text):
    today = date.today()
    if "tomorrow" in text:
        return today + timedelta(days=1)
    for i, wd in enumerate(WEEKDAYS):
        if re.search(rf"\b{wd}\b", text):
            return today + timedelta(days=(i - today.weekday()) % 7)
    return today


def _day_words(d):
    delta = (d - date.today()).days
    return "tonight" if delta == 0 else "tomorrow" if delta == 1 else f"on {d:%A}"


def meal_command(text):
    if not re.search(r"\b(dinner|supper|for dinner|meal)\b", text):
        return None
    m = re.match(r"^(?:add|put|make|set|plan)\s+(.+?)\s+(?:for|as)\s+(?:dinner|supper)(.*)$", text) \
        or re.match(r"^(?:dinner|supper)\s+(?:tonight|tomorrow|on \w+day|\w+day)?\s*(?:is|will be)\s+(.+)$", text)
    if m:
        meal = m.group(1).strip()
        day = _meal_day(text)
        store.set_meal(day.isoformat(), meal)
        return {"say": f"{meal.capitalize()} for dinner {_day_words(day)}.", "refresh": "meals"}
    if re.search(r"what(?:'s| is| are we having)?\s+(?:for\s+)?(?:dinner|supper)|what's for (?:dinner|supper)", text):
        day = _meal_day(text)
        meal = store.load_meals().get(day.isoformat())
        if not meal:
            return {"say": f"Nothing's planned for dinner {_day_words(day)} yet.", "show": "meals"}
        return {"say": f"Dinner {_day_words(day)} is {meal.lower()}."}
    return None
