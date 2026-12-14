// Phone demo: answers the display's /api calls inside the browser with sample data, so the
// real screens can be tried anywhere (no server, no real devices). Built into one page by build.py.
(() => {
  const KEY = "sd-demo-v1";
  const pad = n => String(n).padStart(2, "0");
  const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const at = (dayOffset, h, m = 0) => { const d = new Date(); d.setDate(d.getDate() + dayOffset); d.setHours(h, m, 0, 0); return d; };
  const iso = d => `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:00`;
  const uid = () => Math.random().toString(36).slice(2, 10);

  function seed() {
    const ev = (o, h, m, len, title, personId, location = "") =>
      ({ id: "local-" + uid(), title, start: iso(at(o, h, m)), end: iso(new Date(at(o, h, m).getTime() + len * 60e3)), allDay: false, personId, location, editable: true });
    const events = [];
    for (let w = -2; w <= 4; w++) {
      events.push(ev(w * 7 + 1, 17, 30, 90, "Soccer practice", "kids", "Riverside Park"));
      events.push(ev(w * 7 + 3, 19, 0, 60, "Book club", "mom", "Library"));
      events.push(ev(w * 7 + 5, 18, 0, 120, "Pizza & movie night", "family"));
    }
    events.push(ev(0, 15, 30, 60, "Dentist", "brandon", "Main St Dental"));
    events.push(ev(2, 8, 0, 30, "Trash day", "family"));
    events.push({ id: "local-" + uid(), title: "Grandma visiting", start: ymd(at(4, 0)), end: ymd(at(6, 0)), allDay: true, personId: "family", location: "", editable: true });
    const meals = {};
    ["Chicken tacos", "Spaghetti", "Leftovers", "Chili", "Pizza", "Stir fry"].forEach((m, i) => { meals[ymd(at(i - 1, 12))] = m; });
    return {
      cfg: {
        home_name: "Our Home", units: "fahrenheit", clock_24h: false, has_pin: false,
        people: [{ id: "brandon", name: "Brandon", color: "#3b82f6", calendars: [] }, { id: "mom", name: "Mom", color: "#ec4899", calendars: [] },
          { id: "kids", name: "Kids", color: "#f59e0b", calendars: [] }, { id: "family", name: "Family", color: "#22c55e", calendars: [] }],
        location: { name: "Chicago, Illinois, US", lat: 41.85, lon: -87.65 },
        night: { start: "22:00", end: "06:30", brightness: 1 }, kasa: { username: "", has_password: false },
        hue: { bridge_ip: "", paired: false }, voice: { enabled: false, wake: "computer", speak: true },
        frame: { enabled: true, idle_minutes: 5, seconds: 15 }, integrations: ["aidot", "kasa"],
      },
      events,
      lists: [{ id: "groceries", name: "Groceries", items: ["Milk", "Eggs", "Bananas", "Coffee", "Tortillas"].map(n => ({ id: uid(), name: n, done: false, by: null })) },
        { id: "todo", name: "To-do", items: [{ id: uid(), name: "Change furnace filter", done: false, by: "brandon" }] }],
      meals,
      notes: [{ id: uid(), text: "Dog has been fed", personId: "mom", created: Date.now() / 1000 - 3600 },
        { id: uid(), text: "Soccer moved to 5:30 this week", personId: "brandon", created: Date.now() / 1000 - 7200 }],
      devices: [
        { id: "aidot:1", brand: "AiDot", name: "Living room lamp", kind: "light", on: true, brightness: 70, available: true },
        { id: "aidot:2", brand: "AiDot", name: "Kitchen", kind: "light", on: false, brightness: 100, available: true },
        { id: "aidot:3", brand: "AiDot", name: "Bedroom", kind: "light", on: false, brightness: 40, available: true },
        { id: "aidot:4", brand: "AiDot", name: "Porch", kind: "light", on: true, brightness: 100, available: true },
        { id: "kasa:1", brand: "Kasa", name: "Christmas tree", kind: "plug", on: true, brightness: null, available: true },
        { id: "kasa:2", brand: "Kasa", name: "Coffee maker", kind: "plug", on: false, brightness: null, available: true },
      ],
      timers: [],
    };
  }
  let D;
  try { D = JSON.parse(localStorage.getItem(KEY)); } catch (_) { D = null; }
  if (!D) D = seed();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(D)); } catch (_) { /* private mode */ } };
  save();

  const CATALOG = [["aidot", "AiDot / Linkind", "Lights and plugs"], ["hue", "Philips Hue", "Lights (needs a Hue Bridge)"],
    ["kasa", "TP-Link Kasa / Tapo", "Plugs, power strips, switches and bulbs"], ["hubspace", "Hubspace", "Home Depot lights, plugs and fans"],
    ["blink", "Blink", "Cameras: live view, clips, arm and disarm"], ["wiz", "WiZ (Philips WiZ, Trio, many store brands)", "Wi-Fi bulbs, found automatically"],
    ["govee", "Govee", "Lights, light strips and plugs"], ["lifx", "LIFX", "Lights"], ["meross", "Meross", "Plugs, power strips, switches and bulbs"],
    ["wemo", "Belkin Wemo", "Plugs, light switches and dimmers"], ["shelly", "Shelly", "Relays, plugs, switches and dimmers"]];
  const DEMO_ONLY = "This works on the real display. This page is a demo with sample data.";

  function weather() {
    const time = [0, 1, 2, 3, 4].map(i => ymd(at(i, 12)));
    return { current: { temperature_2m: 31, weather_code: 2, is_day: 1 },
      daily: { time, weather_code: [2, 3, 71, 0, 61], temperature_2m_max: [36, 33, 29, 34, 40], temperature_2m_min: [24, 22, 18, 20, 31], precipitation_probability_max: [5, 20, 65, 0, 55] } };
  }

  function route(method, path, q, body) {
    let m;
    const ok = (data, extra = {}) => ({ ok: true, data, ...extra });
    if (path === "/api/config" && method === "GET") return ok(D.cfg);
    if (path === "/api/config" && method === "PUT") { Object.assign(D.cfg, body); delete D.cfg.pin; return ok(D.cfg); }
    if (path === "/api/events" && method === "GET") {
      const s = q.get("start"), e = q.get("end") + "T99";
      return ok(D.events.filter(x => x.end >= s && x.start <= e).sort((a, b) => a.start.localeCompare(b.start)), { errors: [] });
    }
    if (path === "/api/events" && method === "POST") { const ev = { ...body, id: "local-" + uid(), editable: true, personId: body.personId || "family" }; D.events.push(ev); return ok(ev); }
    if ((m = path.match(/^\/api\/events\/(.+)$/))) {
      const i = D.events.findIndex(x => x.id === decodeURIComponent(m[1]));
      if (method === "DELETE") { D.events.splice(i, 1); return ok(); }
      Object.assign(D.events[i], body); return ok(D.events[i]);
    }
    if (path === "/api/calendars/refresh") return ok();
    if (path === "/api/lists") return ok(D.lists);
    if ((m = path.match(/^\/api\/lists\/([^/]+)\/items$/))) {
      const l = D.lists.find(x => x.id === m[1]);
      const added = (body.names || [body.name]).filter(Boolean).map(n => n.trim()).filter(n => !l.items.some(i => i.name.toLowerCase() === n.toLowerCase()))
        .map(n => ({ id: uid(), name: n[0].toUpperCase() + n.slice(1), done: false, by: body.by || null }));
      l.items.push(...added); return ok(added);
    }
    if ((m = path.match(/^\/api\/lists\/([^/]+)\/items\/([^/]+)$/))) {
      const l = D.lists.find(x => x.id === m[1]);
      if (method === "DELETE") { l.items = l.items.filter(i => i.id !== m[2]); return ok(); }
      const it = l.items.find(i => i.id === m[2]); Object.assign(it, body); return ok(it);
    }
    if ((m = path.match(/^\/api\/lists\/([^/]+)\/clear-done$/))) { const l = D.lists.find(x => x.id === m[1]); const n = l.items.length; l.items = l.items.filter(i => !i.done); return ok(n - l.items.length); }
    if (path === "/api/weather") return ok(weather());
    if (path === "/api/geocode") return ok([{ name: "Chicago, Illinois, US", lat: 41.85, lon: -87.65 }]);
    if (path === "/api/devices") return ok(D.devices.filter(d => D.cfg.integrations.includes(d.id.split(":")[0])), { errors: {} });
    if ((m = path.match(/^\/api\/devices\/(.+)$/))) {
      const d = D.devices.find(x => x.id === decodeURIComponent(m[1]));
      if (body.on != null) d.on = body.on;
      if (body.brightness != null) { d.brightness = body.brightness; d.on = true; }
      return ok();
    }
    if (path === "/api/timers" && method === "GET") { const now = Date.now() / 1000; D.timers = D.timers.filter(t => t.ends > now - 600); return { ok: true, data: D.timers, now }; }
    if (path === "/api/timers" && method === "POST") { const t = { id: uid(), label: body.label || "", seconds: body.seconds, ends: Date.now() / 1000 + body.seconds }; D.timers.push(t); return ok(t); }
    if ((m = path.match(/^\/api\/timers\/(.+)$/))) { D.timers = D.timers.filter(t => t.id !== m[1]); return ok(); }
    if (path === "/api/meals") return ok(D.meals);
    if ((m = path.match(/^\/api\/meals\/(.+)$/))) { const v = (body.meal || "").trim(); if (v) D.meals[m[1]] = v[0].toUpperCase() + v.slice(1); else delete D.meals[m[1]]; return ok(D.meals[m[1]] || ""); }
    if (path === "/api/notes" && method === "GET") return ok(D.notes);
    if (path === "/api/notes" && method === "POST") {
      if (!(body.text || "").trim()) return { ok: false, error: "Write something first.", status: 400 };
      const n = { id: uid(), text: body.text.trim(), personId: body.personId, created: Date.now() / 1000 }; D.notes.unshift(n); return ok(n);
    }
    if ((m = path.match(/^\/api\/notes\/(.+)$/))) { D.notes = D.notes.filter(n => n.id !== m[1]); return ok(); }
    if (path === "/api/photos") return method === "GET" ? ok([]) : { ok: false, error: DEMO_ONLY, status: 400 };
    if (path === "/api/integrations" && method === "GET") {
      const qq = (q.get("q") || "").toLowerCase();
      const data = CATALOG.filter(c => !qq || (c[1] + " " + c[2] + " " + c[0]).toLowerCase().includes(qq))
        .map(([id, name, what]) => ({ id, name, what, state: D.cfg.integrations.includes(id) ? "added" : "available", message: "" }));
      return { ok: true, data, enabled: D.cfg.integrations };
    }
    if ((m = path.match(/^\/api\/integrations\/(.+)$/))) {
      D.cfg.integrations = method === "DELETE" ? D.cfg.integrations.filter(i => i !== m[1]) : [...new Set([...D.cfg.integrations, m[1]])];
      return ok();
    }
    if (path === "/api/update/status") return ok({ state: "up_to_date", message: "This is the phone demo.", repo: "Vambooze/smart-display", branch: "main", installed: "demo", latest: "demo", has_token: false });
    if (/^\/api\/(aidot|hubspace|blink)\/status$/.test(path)) return ok({ state: "signed_out", error: DEMO_ONLY });
    if ((m = path.match(/^\/api\/hub\/([^/]+)$/)) && method === "GET")
      return ok({ brand: CATALOG.find(c => c[0] === m[1])[1], error: DEMO_ONLY, count: 0, configured: false, needs_setup: true, fields: [] });
    return { ok: false, error: DEMO_ONLY, status: 400 };
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, opts = {}) => {
    const u = new URL(url, location.href);
    if (!u.pathname.startsWith("/api/")) return realFetch(url, opts);
    let body = {};
    try { body = opts.body && typeof opts.body === "string" ? JSON.parse(opts.body) : {}; } catch (_) { /* not json */ }
    let res;
    try { res = route((opts.method || "GET").toUpperCase(), u.pathname, u.searchParams, body); }
    catch (e) { res = { ok: false, error: "Demo: " + e.message, status: 500 }; }
    save();
    const status = res.status || 200; delete res.status;
    await new Promise(r => setTimeout(r, 60));
    return new Response(JSON.stringify(res), { status, headers: { "Content-Type": "application/json" } });
  };
  window.SD_DEMO = { reset() { try { localStorage.removeItem(KEY); } catch (_) { /* ignore */ } location.reload(); } };
})();
