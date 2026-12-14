/* Smart Display touch UI. Plain JavaScript, no build step, so it stays light on an old laptop. */
"use strict";

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const h = (html) => { const t = document.createElement("template"); t.innerHTML = html.trim(); return t.content.firstElementChild; };

const S = {
  cfg: null, view: "today", hidden: new Set(JSON.parse(localStorage.getItem("hiddenPeople") || "[]")),
  calMode: "month", calAnchor: new Date(), events: [], eventsRange: null, eventErrors: [],
  weather: null, devices: [], deviceErrors: {}, pin: null, pinAt: 0, camMode: "live",
  lastTouch: Date.now(), wakeUntil: 0,
};
const PALETTE = ["#3b82f6", "#ef4444", "#22c55e", "#f59e0b", "#a855f7", "#ec4899", "#14b8a6", "#f97316"];

// ------------------------------------------------------------------ API
async function api(path, opts = {}) {
  const headers = { "Content-Type": "application/json" };
  if (S.pin && Date.now() - S.pinAt < 5 * 60e3) headers["X-PIN"] = S.pin;
  const res = await fetch(path, { method: opts.method || "GET", headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  let data = {};
  try { data = await res.json(); } catch (_) { /* not json */ }
  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Request failed (${res.status})`); err.status = res.status; throw err;
  }
  return data;
}

function toast(msg, bad = false) {
  const t = $("#toast"); t.textContent = msg; t.className = bad ? "bad" : "";
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add("hidden"), 3500);
}

// ------------------------------------------------------------------ dates
const pad = n => String(n).padStart(2, "0");
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const parse = s => s.length === 10 ? new Date(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) : new Date(s);
const addDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const sameDay = (a, b) => ymd(a) === ymd(b);
const WD = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function fmtTime(d) {
  if (S.cfg?.clock_24h) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  let hr = d.getHours() % 12 || 12;
  return d.getMinutes() ? `${hr}:${pad(d.getMinutes())} ${d.getHours() < 12 ? "am" : "pm"}` : `${hr} ${d.getHours() < 12 ? "am" : "pm"}`;
}
function fmtRange(s, e) {
  if (S.cfg?.clock_24h) return `${fmtTime(s)}–${fmtTime(e)}`;
  const a = fmtTime(s), b = fmtTime(e);
  const sameHalf = (s.getHours() < 12) === (e.getHours() < 12) && sameDay(s, e);
  return sameHalf ? `${a.replace(/ (am|pm)$/, "")}–${b}` : `${a}–${b}`;
}
function clockTime(d) {
  if (S.cfg?.clock_24h) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `${d.getHours() % 12 || 12}:${pad(d.getMinutes())}`;
}
function dayName(d) {
  const today = startOfDay(new Date());
  const diff = Math.round((startOfDay(d) - today) / 864e5);
  if (diff === 0) return "Today"; if (diff === 1) return "Tomorrow";
  return d.toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
}

// ------------------------------------------------------------------ people
const person = id => S.cfg.people.find(p => p.id === id) || { id, name: "Family", color: "#64748b" };
const visible = ev => !S.hidden.has(ev.personId);

function renderPeopleFilter() {
  const box = $("#people-filter"); box.innerHTML = "";
  if (S.cfg.people.length < 2) return;
  for (const p of S.cfg.people) {
    const b = h(`<button class="chip ${S.hidden.has(p.id) ? "off" : ""}" style="--c:${esc(p.color)}"><span class="dot"></span>${esc(p.name)}</button>`);
    b.onclick = () => {
      S.hidden.has(p.id) ? S.hidden.delete(p.id) : S.hidden.add(p.id);
      localStorage.setItem("hiddenPeople", JSON.stringify([...S.hidden]));
      renderPeopleFilter(); renderToday(); renderCalendar();
    };
    box.appendChild(b);
  }
}

// ------------------------------------------------------------------ events
function eventsOn(day) {
  const s = startOfDay(day), e = addDays(s, 1);
  return S.events.filter(ev => visible(ev) && parse(ev.start) < e && parse(ev.end) > s)
    .sort((a, b) => (b.allDay - a.allDay) || a.start.localeCompare(b.start));
}

async function loadEvents(force = false) {
  // Always hold a window covering the calendar view and the next two weeks.
  const a = S.calMode === "month" ? addDays(new Date(S.calAnchor.getFullYear(), S.calAnchor.getMonth(), 1), -7)
    : addDays(startOfDay(S.calAnchor), -7);
  const today = startOfDay(new Date());
  const start = a < today ? a : today;
  const endView = S.calMode === "month" ? addDays(new Date(S.calAnchor.getFullYear(), S.calAnchor.getMonth() + 1, 1), 14) : addDays(startOfDay(S.calAnchor), 14);
  const end = endView > addDays(today, 15) ? endView : addDays(today, 15);
  const key = ymd(start) + ymd(end);
  if (!force && S.eventsRange === key) return;
  try {
    const r = await api(`/api/events?start=${ymd(start)}&end=${ymd(end)}`);
    S.events = r.data; S.eventErrors = r.errors || []; S.eventsRange = key;
  } catch (e) { toast(e.message, true); }
  renderToday(); renderCalendar();
}

function evRow(ev, opts = {}) {
  const p = person(ev.personId), s = parse(ev.start), e = parse(ev.end);
  const when = ev.allDay ? "All day" : opts.showEnd ? fmtRange(s, e) : fmtTime(s);
  const now = new Date(), isNow = !ev.allDay && s <= now && e > now;
  const row = h(`<div class="ev ${isNow ? "now" : ""}" style="--c:${esc(p.color)}"><div class="bar"></div><div class="when">${esc(when)}</div>
    <div><div class="what">${esc(ev.title)}${isNow ? `<span class="badge">NOW</span>` : ""}</div><div class="who">${esc(p.name)}${ev.location ? " · " + esc(ev.location) : ""}</div></div></div>`);
  row.onclick = () => showEvent(ev);
  return row;
}

function renderToday() {
  if (!S.cfg) return;
  const box = $("#today-agenda"); box.innerHTML = `<h3>Coming up<button class="more" id="agenda-add">+ Add event</button></h3>`;
  $("#agenda-add").onclick = () => editEvent(null, new Date());
  const today = startOfDay(new Date()); let shown = 0;
  for (let i = 0; i < 7; i++) {
    const day = addDays(today, i);
    let evs = eventsOn(day);
    if (i === 0) evs = evs.filter(ev => ev.allDay || parse(ev.end) > new Date());
    if (!evs.length && i > 1) continue;
    box.appendChild(h(`<div class="day-head">${esc(dayName(day))}</div>`));
    if (!evs.length) box.appendChild(h(`<div class="empty">Nothing planned</div>`));
    evs.forEach(ev => box.appendChild(evRow(ev, { showEnd: true }))); shown += evs.length;
  }
  renderTonight();
}

function renderCalendar() {
  if (!S.cfg) return;
  const body = $("#cal-body"); body.innerHTML = "";
  const today = new Date();
  if (S.calMode === "month") {
    const first = new Date(S.calAnchor.getFullYear(), S.calAnchor.getMonth(), 1);
    $("#cal-title").textContent = `${MONTHS[first.getMonth()]} ${first.getFullYear()}`;
    const grid = h(`<div class="month"></div>`);
    WD.forEach(d => grid.appendChild(h(`<div class="wd">${d}</div>`)));
    const start = addDays(first, -first.getDay());
    const weeks = Math.ceil((first.getDay() + new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()) / 7);
    grid.style.gridTemplateRows = `auto repeat(${weeks}, 1fr)`;
    for (let i = 0; i < weeks * 7; i++) {
      const d = addDays(start, i), evs = eventsOn(d);
      const cell = h(`<div class="mday ${d.getMonth() !== first.getMonth() ? "other" : ""} ${sameDay(d, today) ? "today" : ""}"><div class="n">${d.getDate()}</div></div>`);
      evs.slice(0, 3).forEach(ev => cell.appendChild(h(`<div class="mev ${ev.allDay ? "allday" : ""}" style="--c:${esc(person(ev.personId).color)}">${ev.allDay ? "" : esc(fmtTime(parse(ev.start))) + " "}${esc(ev.title)}</div>`)));
      if (evs.length > 3) cell.appendChild(h(`<div class="more">+${evs.length - 3} more</div>`));
      cell.onclick = () => showDay(d);
      grid.appendChild(cell);
    }
    body.appendChild(grid);
  } else {
    const start = addDays(startOfDay(S.calAnchor), -S.calAnchor.getDay());
    const end = addDays(start, 6);
    $("#cal-title").textContent = `${start.toLocaleDateString(undefined, { month: "short", day: "numeric" })} – ${end.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}`;
    const grid = h(`<div class="week"></div>`);
    for (let i = 0; i < 7; i++) {
      const d = addDays(start, i);
      const col = h(`<div class="wcol ${sameDay(d, today) ? "today" : ""}"><h4>${WD[i]} ${d.getDate()}</h4></div>`);
      eventsOn(d).forEach(ev => col.appendChild(evRow(ev)));
      col.onclick = (e) => { if (e.target === col || e.target.tagName === "H4") editEvent(null, d); };
      grid.appendChild(col);
    }
    body.appendChild(grid);
  }
}

function showDay(d) {
  const evs = eventsOn(d);
  openModal(`<h2>${esc(d.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" }))}</h2><div id="day-list"></div>
    <div class="modal-actions"><button class="btn primary" data-act="add">+ Add event</button><div class="grow"></div><button class="btn" data-act="close">Close</button></div>`);
  const list = $("#day-list");
  if (!evs.length) list.appendChild(h(`<div class="empty">Nothing planned</div>`));
  evs.forEach(ev => list.appendChild(evRow(ev, { showEnd: true })));
  $('[data-act="add"]', $("#modal")).onclick = () => editEvent(null, d);
}

function showEvent(ev) {
  const p = person(ev.personId), s = parse(ev.start), e = parse(ev.end);
  const when = ev.allDay ? `${s.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })} · All day`
    : `${s.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" })} · ${fmtTime(s)} – ${fmtTime(e)}`;
  openModal(`<h2>${esc(ev.title)}</h2>
    <div class="chip sel" style="--c:${esc(p.color)}">${esc(p.name)}</div>
    <p style="font-size:20px">${esc(when)}</p>${ev.location ? `<p class="muted" style="font-size:18px">📍 ${esc(ev.location)}</p>` : ""}
    <p class="muted">From: ${esc(ev.calendar)}${ev.editable ? "" : " (change it in that calendar's own app)"}</p>
    <div class="modal-actions">${ev.editable ? `<button class="btn" data-act="edit">Edit</button><button class="btn danger" data-act="del">Delete</button>` : ""}
    <div class="grow"></div><button class="btn" data-act="close">Close</button></div>`);
  if (ev.editable) {
    $('[data-act="edit"]', $("#modal")).onclick = () => editEvent(ev);
    $('[data-act="del"]', $("#modal")).onclick = async () => {
      try { await api(`/api/events/${encodeURIComponent(ev.id)}`, { method: "DELETE" }); closeModal(); toast("Deleted"); loadEvents(true); }
      catch (err) { toast(err.message, true); }
    };
  }
}

function editEvent(ev, day) {
  const s = ev ? parse(ev.start) : null, e = ev ? parse(ev.end) : null;
  const base = day || new Date();
  let allDay = ev ? ev.allDay : false;
  let who = ev ? ev.personId : (S.cfg.people.find(p => !S.hidden.has(p.id)) || S.cfg.people[0]).id;
  const nextHour = new Date(); nextHour.setMinutes(0, 0, 0); nextHour.setHours(nextHour.getHours() + 1);
  const st = s || new Date(base.getFullYear(), base.getMonth(), base.getDate(), sameDay(base, new Date()) ? nextHour.getHours() : 9);
  const en = e || new Date(st.getTime() + 3600e3);
  const lastDay = ev && ev.allDay ? addDays(e, -1) : en;
  openModal(`<h2>${ev ? "Edit event" : "New event"}</h2>
    <div class="form">
      <div class="field"><label>What</label><input id="f-title" type="text" placeholder="e.g. Soccer practice" value="${esc(ev?.title || "")}"></div>
      <div class="field"><label>Who</label><div id="f-who" style="display:flex;gap:8px;flex-wrap:wrap"></div></div>
      <div class="row"><div class="field"><label>Date</label><input id="f-date" type="date" value="${ymd(st)}"></div>
        <div class="field"><label>&nbsp;</label><div class="seg" id="f-allday"><button data-v="0">Timed</button><button data-v="1">All day</button></div></div></div>
      <div class="row" id="f-times"><div class="field"><label>Starts</label><input id="f-start" type="time" value="${pad(st.getHours())}:${pad(st.getMinutes())}"></div>
        <div class="field"><label>Ends</label><input id="f-end" type="time" value="${pad(en.getHours())}:${pad(en.getMinutes())}"></div></div>
      <div class="row hidden" id="f-days"><div class="field"><label>Last day</label><input id="f-last" type="date" value="${ymd(lastDay)}"></div></div>
      <div class="field"><label>Where (optional)</label><input id="f-loc" type="text" value="${esc(ev?.location || "")}"></div>
    </div>
    <div class="modal-actions"><button class="btn primary" data-act="save">Save</button><div class="grow"></div><button class="btn" data-act="close">Cancel</button></div>`);
  const whoBox = $("#f-who");
  const paintWho = () => {
    whoBox.innerHTML = "";
    S.cfg.people.forEach(p => {
      const b = h(`<button class="chip ${p.id === who ? "sel" : ""}" style="--c:${esc(p.color)}"><span class="dot"></span>${esc(p.name)}</button>`);
      b.onclick = () => { who = p.id; paintWho(); }; whoBox.appendChild(b);
    });
  };
  const paintAllDay = () => {
    $$("#f-allday button").forEach(b => b.classList.toggle("on", (b.dataset.v === "1") === allDay));
    $("#f-times").classList.toggle("hidden", allDay); $("#f-days").classList.toggle("hidden", !allDay);
  };
  $$("#f-allday button").forEach(b => b.onclick = () => { allDay = b.dataset.v === "1"; paintAllDay(); });
  paintWho(); paintAllDay();
  $('[data-act="save"]', $("#modal")).onclick = async () => {
    const date = $("#f-date").value;
    let start, end;
    if (allDay) {
      const last = $("#f-last").value < date ? date : $("#f-last").value;
      start = date; end = ymd(addDays(parse(last), 1));
    } else {
      start = `${date}T${$("#f-start").value}`; end = `${date}T${$("#f-end").value}`;
      if (end <= start) end = `${ymd(addDays(parse(date), 1))}T${$("#f-end").value}`; // runs past midnight
    }
    const body = { title: $("#f-title").value, personId: who, allDay, start, end, location: $("#f-loc").value };
    try {
      await api(ev ? `/api/events/${encodeURIComponent(ev.id)}` : "/api/events", { method: ev ? "PUT" : "POST", body });
      closeModal(); toast("Saved"); loadEvents(true);
    } catch (err) { toast(err.message, true); }
  };
  if (!ev) setTimeout(() => $("#f-title").focus(), 50);
}

// ------------------------------------------------------------------ weather
const WMO = c => c === 0 ? "☀️" : c <= 2 ? "🌤️" : c === 3 ? "☁️" : c <= 48 ? "🌫️" : c <= 57 ? "🌦️" : c <= 67 ? "🌧️" : c <= 77 ? "🌨️" : c <= 82 ? "🌧️" : c <= 86 ? "🌨️" : "⛈️";
const wmoWords = c => c === 0 ? "clear" : c <= 2 ? "partly cloudy" : c === 3 ? "cloudy" : c <= 48 ? "foggy" : c <= 57 ? "drizzle" : c <= 67 ? "rain" : c <= 77 ? "snow" : c <= 82 ? "showers" : c <= 86 ? "snow showers" : "storms";
async function loadWeather() {
  try { S.weather = (await api("/api/weather")).data; } catch (_) { S.weather = null; }
  renderWeather();
}
function renderWeather() {
  const w = S.weather, now = $("#now-weather"), fc = $("#forecast");
  $("#hero-weather").textContent = w ? `${Math.round(w.current.temperature_2m)}° and ${wmoWords(w.current.weather_code)} · high ${Math.round(w.daily.temperature_2m_max[0])}°, low ${Math.round(w.daily.temperature_2m_min[0])}°` : "";
  $("#f-weather").textContent = w ? `${WMO(w.current.weather_code)} ${Math.round(w.current.temperature_2m)}° · ${wmoWords(w.current.weather_code)}` : "";
  if (!w) {
    now.innerHTML = ""; fc.innerHTML = `<h3>Weather</h3><div class="empty">${S.cfg.location.lat == null ? "Set your town in Setup to see the forecast." : "The forecast isn't available right now."}</div>`; return;
  }
  const u = "°";
  now.innerHTML = `<span class="big">${WMO(w.current.weather_code)}</span><span>${Math.round(w.current.temperature_2m)}${u}</span>`;
  const d = w.daily;
  fc.innerHTML = `<h3>${esc(S.cfg.location.name || "Weather")}</h3><div class="fc">${d.time.map((t, i) => `
    <div><div class="d">${i === 0 ? "Today" : WD[parse(t).getDay()]}</div><div class="i">${WMO(d.weather_code[i])}</div>
    <div class="t">${Math.round(d.temperature_2m_max[i])}${u} <span class="muted">${Math.round(d.temperature_2m_min[i])}${u}</span></div>
    <div class="p">${d.precipitation_probability_max[i] ? d.precipitation_probability_max[i] + "% 💧" : "&nbsp;"}</div></div>`).join("")}</div>`;
}

// ------------------------------------------------------------------ smart home
const ICON = { room: "home", light: "bulb", plug: "plug", fan: "fan" };
async function loadDevices() {
  try {
    const r = await api("/api/devices"); S.devices = r.data; S.deviceErrors = r.errors || {};
  } catch (e) { S.deviceErrors = { general: e.message }; }
  renderDevices();
}
function tile(d) {
  const t = h(`<div class="tile ${d.on ? "on" : ""} ${d.available ? "" : "off-line"}">
    <div class="top"><span class="ti">${svgIcon(ICON[d.kind] || "plug")}</span><div><div class="nm">${esc(d.name)}</div>
    <div class="st">${d.available ? (d.on ? (d.brightness != null ? `On · ${d.kind === "fan" ? "speed " : ""}${d.brightness}%` : "On") : "Off") : "Not responding"}</div></div></div></div>`);
  t.onclick = (e) => { if (e.target.tagName !== "INPUT") setDevice(d, { on: !d.on }); };
  if (d.brightness != null && d.available) {
    const r = h(`<input type="range" min="1" max="100" value="${d.brightness}">`);
    r.onchange = () => setDevice(d, { brightness: +r.value });
    t.appendChild(r);
  }
  return t;
}
async function setDevice(d, change) {
  Object.assign(d, change, change.brightness ? { on: true } : {}); renderDevices();
  try { await api(`/api/devices/${encodeURIComponent(d.id)}`, { method: "POST", body: change }); }
  catch (e) { toast(e.message, true); }
  setTimeout(loadDevices, 800);
}
function renderDevices() {
  const notes = $("#home-notes"); notes.innerHTML = "";
  const errs = S.deviceErrors || {};
  Object.values(errs).filter(Boolean).forEach(m => notes.appendChild(h(`<div class="note">${esc(m)}</div>`)));
  const box = $("#home-tiles"); box.innerHTML = "";
  const groups = [["Rooms", d => d.kind === "room"], ["AiDot lights", d => d.brand === "AiDot"], ["Hue lights", d => d.brand === "Hue" && d.kind === "light"],
    ["Hubspace", d => d.brand === "Hubspace"], ["Kasa", d => d.brand === "Kasa"],
    ...["WiZ", "Govee", "LIFX", "Meross", "Wemo", "Shelly"].map(b => [b, d => d.brand === b])];
  for (const [label, test] of groups) {
    const list = S.devices.filter(test); if (!list.length) continue;
    const g = h(`<div class="group"><h3>${label}</h3><div class="tiles"></div></div>`);
    list.forEach(d => $(".tiles", g).appendChild(tile(d))); box.appendChild(g);
  }
  if (!S.devices.length) box.appendChild(h(`<div class="empty">${S.integ.length ? "No devices found yet. Finish signing in to your brands in Setup → Devices." : "No device brands added yet. Go to Setup → Devices and search for your brand (AiDot, Kasa, Hue, WiZ, Govee, Shelly…)."}</div>`));
  const quick = $("#quick-devices .tiles"); quick.innerHTML = "";
  const q = S.devices.filter(d => d.kind === "room").concat(S.devices.filter(d => d.brand !== "Hue")).slice(0, 6);
  q.forEach(d => { const t = tile(d); $("input", t)?.remove(); quick.appendChild(t); });
  if (!q.length) quick.appendChild(h(`<div class="empty">${S.integ.length ? "Your rooms and plugs will show here." : "Add your device brands in Setup → Devices."}</div>`));
}

// ------------------------------------------------------------------ lists
S.lists = []; S.listId = "groceries";
async function loadLists() {
  try { S.lists = (await api("/api/lists")).data; } catch (e) { toast(e.message, true); }
  renderLists(); renderTonight();
}
function renderLists() {
  const tabs = $("#list-tabs"); tabs.innerHTML = "";
  if (!S.lists.find(l => l.id === S.listId) && S.lists.length) S.listId = S.lists[0].id;
  S.lists.forEach(l => {
    const open = l.items.filter(i => !i.done).length;
    const b = h(`<button class="${l.id === S.listId ? "on" : ""}">${esc(l.name)}${open ? ` (${open})` : ""}</button>`);
    b.onclick = () => { S.listId = l.id; renderLists(); }; tabs.appendChild(b);
  });
  const lst = S.lists.find(l => l.id === S.listId); const box = $("#list-items"); box.innerHTML = "";
  if (!lst) return;
  $("#list-input").placeholder = `Add to ${lst.name}…`;
  if (!lst.items.length) box.appendChild(h(`<div class="empty">Nothing on the list. Add something above${S.voice ? `, or say "${esc(S.voice.wake)}, add milk to the grocery list"` : ""}.</div>`));
  [...lst.items.filter(i => !i.done), ...lst.items.filter(i => i.done)].forEach(i => {
    const by = i.by && S.cfg.people.find(p => p.id === i.by);
    const row = h(`<div class="li ${i.done ? "done" : ""}"><span class="box">${i.done ? "✓" : ""}</span><span class="nm">${esc(i.name)}</span>
      ${by ? `<span class="by" style="--c:${esc(by.color)}" title="${esc(by.name)}"></span>` : ""}<button class="x">✕</button></div>`);
    row.onclick = async (e) => {
      if (e.target.classList.contains("x")) {
        lst.items = lst.items.filter(x => x !== i); renderLists();
        await api(`/api/lists/${lst.id}/items/${i.id}`, { method: "DELETE" }).catch(err => toast(err.message, true));
      } else {
        i.done = !i.done; renderLists();
        await api(`/api/lists/${lst.id}/items/${i.id}`, { method: "PATCH", body: { done: i.done } }).catch(err => toast(err.message, true));
      }
    };
    box.appendChild(row);
  });
}
async function addListItem() {
  const inp = $("#list-input"), names = inp.value.split(",").map(x => x.trim()).filter(Boolean);
  if (!names.length) return;
  inp.value = "";
  try { await api(`/api/lists/${S.listId}/items`, { method: "POST", body: { names } }); } catch (e) { toast(e.message, true); }
  loadLists(); inp.focus();
}
$("#list-add").onclick = addListItem;
$("#list-input").addEventListener("keydown", e => { if (e.key === "Enter") addListItem(); });
$("#list-clear").onclick = async () => { await api(`/api/lists/${S.listId}/clear-done`, { method: "POST" }).catch(e => toast(e.message, true)); loadLists(); };

// ------------------------------------------------------------------ cameras
async function loadCameras() {
  const body = $("#cam-body"), sys = $("#cam-systems"); sys.innerHTML = "";
  let st;
  try { st = (await api("/api/blink/status")).data; } catch (e) { body.innerHTML = `<div class="note">${esc(e.message)}</div>`; return; }
  if (st.state !== "ready") {
    body.innerHTML = `<div class="card"><div class="empty">${st.error ? esc(st.error) : "Blink isn't signed in yet."}</div><button class="btn primary" id="cam-setup">Go to Setup</button></div>`;
    $("#cam-setup").onclick = () => show("setup"); return;
  }
  if (S.camMode === "clips") return loadClips();
  body.innerHTML = `<div class="empty">Loading cameras…</div>`;
  let data;
  try { data = (await api("/api/blink/cameras")).data; } catch (e) { body.innerHTML = `<div class="note">${esc(e.message)}</div>`; return; }
  data.systems.forEach(s => {
    const b = h(`<button class="btn ${s.armed ? "danger" : ""}">${s.armed ? "🔒 Armed" : "🔓 Disarmed"}${data.systems.length > 1 ? " · " + esc(s.name) : ""}</button>`);
    b.onclick = async () => {
      if (!(await requirePin())) return;
      b.disabled = true; b.textContent = s.armed ? "Disarming…" : "Arming…";
      try { await api(`/api/blink/systems/${encodeURIComponent(s.name)}/arm`, { method: "POST", body: { armed: !s.armed } }); }
      catch (e) { toast(e.message, true); }
      loadCameras();
    };
    sys.appendChild(b);
  });
  const grid = h(`<div class="cams"></div>`);
  data.cameras.forEach(c => {
    const card = h(`<button class="cam"><div class="img" style="background-image:url('/api/blink/cameras/${encodeURIComponent(c.name)}/thumb?t=${Date.now()}')">${c.live ? '<span class="live">LIVE</span>' : ""}</div>
      <div class="meta"><b>${esc(c.name)}</b><span class="muted">${c.battery ? "🔋 " + esc(c.battery) : ""}</span></div></button>`);
    card.onclick = () => openLive(c.name);
    grid.appendChild(card);
  });
  body.innerHTML = ""; body.appendChild(grid);
}

function openViewer(html) { const v = $("#viewer"); v.innerHTML = html; v.classList.remove("hidden"); return v; }
function closeViewer() { const v = $("#viewer"); $$("img,video", v).forEach(m => { m.src = ""; m.removeAttribute("src"); }); v.innerHTML = ""; v.classList.add("hidden"); }

function openLive(name) {
  const v = openViewer(`<div class="stage"><div class="msg">Connecting to ${esc(name)}… this can take 10–20 seconds.</div></div>
    <div class="bar"><b style="font-size:20px">${esc(name)}</b><span class="muted" style="margin-left:8px">Live</span><div class="grow"></div>
    <button class="btn" data-act="snap">📷 New snapshot</button><button class="btn primary" data-act="close">Close</button></div>`);
  const img = new Image();
  img.onload = () => { const stg = $(".stage", v); if (!img.isConnected) { stg.innerHTML = ""; stg.appendChild(img); } };
  img.onerror = () => { const stg = $(".stage", v); if (stg) stg.innerHTML = `<div class="msg">The live view stopped or couldn't start. Blink ends live views after a while.<br><br><button class="btn primary" id="live-retry">Try again</button></div>`; $("#live-retry")?.addEventListener("click", () => openLive(name)); };
  img.src = `/api/blink/cameras/${encodeURIComponent(name)}/live?t=${Date.now()}`;
  $('[data-act="close"]', v).onclick = () => { closeViewer(); loadCameras(); };
  $('[data-act="snap"]', v).onclick = async (e) => {
    e.target.disabled = true; e.target.textContent = "Taking…";
    try { await api(`/api/blink/cameras/${encodeURIComponent(name)}/snap`, { method: "POST" }); toast("Snapshot saved"); } catch (err) { toast(err.message, true); }
    e.target.disabled = false; e.target.textContent = "📷 New snapshot";
  };
}

async function loadClips() {
  const body = $("#cam-body"); body.innerHTML = `<div class="empty">Loading clips…</div>`;
  let clips;
  try { clips = (await api("/api/blink/clips?days=7")).data; } catch (e) { body.innerHTML = `<div class="note">${esc(e.message)}</div>`; return; }
  body.innerHTML = "";
  if (!clips.length) { body.innerHTML = `<div class="empty">No clips in the last 7 days.</div>`; return; }
  const byDay = {};
  clips.forEach(c => { const d = new Date(c.created_at); (byDay[ymd(d)] ||= []).push(c); });
  Object.keys(byDay).sort().reverse().forEach(k => {
    const sec = h(`<div class="clipday"><h3>${esc(dayName(parse(k)))}</h3><div class="clips"></div></div>`);
    byDay[k].forEach(c => {
      const el = h(`<button class="clip"><div class="img" style="background-image:url('/api/blink/clips/${c.id}/thumb')"></div>
        <div class="meta"><b>${esc(c.camera)}</b> <span class="muted">${esc(fmtTime(new Date(c.created_at)))}</span></div></button>`);
      el.onclick = () => {
        const v = openViewer(`<div class="stage"><video controls autoplay playsinline src="/api/blink/clips/${c.id}/video"></video></div>
          <div class="bar"><b style="font-size:20px">${esc(c.camera)}</b><span class="muted" style="margin-left:8px">${esc(new Date(c.created_at).toLocaleString())}</span><div class="grow"></div><button class="btn primary" data-act="close">Close</button></div>`);
        $('[data-act="close"]', v).onclick = closeViewer;
      };
      $(".clips", sec).appendChild(el);
    });
    body.appendChild(sec);
  });
}

// ------------------------------------------------------------------ PIN
// The PIN lock was removed: Setup and camera arming are open to everyone at the display.
const requirePin = () => Promise.resolve(true);

// ------------------------------------------------------------------ setup
async function renderSetup() {
  renderIntegSetup.shown = [];
  const body = $("#setup-body");
  if (!(await requirePin())) { show("today"); return; }
  const cfg = JSON.parse(JSON.stringify(S.cfg));
  body.innerHTML = `
  <div class="section-head"><h2>Setup</h2></div>
  <div class="card setup-card"><h3>People &amp; calendars</h3>
    <p class="help">Add everyone who uses the display. Give each person a color, and paste the private calendar link for each calendar they want shown.</p>
    <details class="howto"><summary>How to get a Google Calendar link</summary><ol>
      <li>On a computer, open calendar.google.com, then the ⚙ gear → <b>Settings</b>.</li>
      <li>On the left, under "Settings for my calendars", click the calendar.</li>
      <li>Scroll to <b>Integrate calendar</b> and copy <b>Secret address in iCal format</b>.</li></ol></details>
    <details class="howto"><summary>How to get an Outlook calendar link</summary><ol>
      <li>Open outlook.com (or Outlook on the web), then ⚙ <b>Settings</b> → <b>Calendar</b> → <b>Shared calendars</b>.</li>
      <li>Under <b>Publish a calendar</b>, pick the calendar and "Can view all details", then <b>Publish</b>.</li>
      <li>Copy the <b>ICS</b> link.</li></ol></details>
    <div id="people"></div>
    <button class="btn" id="add-person">+ Add person</button>
    ${S.eventErrors.length ? `<div class="status bad">${S.eventErrors.map(e => `${esc(person(e.personId).name)} · ${esc(e.calendar)}: ${esc(e.error)}`).join("<br>")}</div>` : ""}
  </div>
  <div class="card setup-card"><h3>Display</h3><div class="form">
    <div class="row"><div class="field"><label>Home name</label><input id="s-home" type="text" value="${esc(cfg.home_name)}"></div>
      <div class="field"><label>Town (for weather)</label><input id="s-town" type="text" placeholder="Search…" value="${esc(cfg.location.name)}"></div>
      <button class="btn" id="s-find">Find</button></div>
    <div id="s-towns" style="display:flex;gap:8px;flex-wrap:wrap"></div>
    <div class="row"><div class="field"><label>Temperature</label><select id="s-units"><option value="fahrenheit">°F</option><option value="celsius">°C</option></select></div>
      <div class="field"><label>Clock</label><select id="s-clock"><option value="0">12-hour</option><option value="1">24-hour</option></select></div></div>
    <div class="row"><div class="field"><label>Dim screen from</label><input id="s-nstart" type="time" value="${esc(cfg.night.start)}"></div>
      <div class="field"><label>until</label><input id="s-nend" type="time" value="${esc(cfg.night.end)}"></div>
      <div class="field"><label>Night brightness</label><select id="s-nbri">${[0, .1, .25, .5, 1].map(v => `<option value="${v}">${v === 1 ? "Don't dim" : v === 0 ? "Screen off" : v * 100 + "%"}</option>`).join("")}</select></div></div>
  </div><div class="modal-actions"><button class="btn primary" id="s-save">Save</button></div></div>

  <div class="card setup-card"><h3>Phone app</h3><div id="phone-setup"></div></div>

  <div class="card setup-card"><h3>Devices</h3><div id="integ-setup"></div></div>

  <div class="card setup-card" data-integ="aidot"><h3>AiDot (Linkind)</h3><div id="aidot-setup"></div></div>
  <div class="card setup-card" data-integ="hubspace"><h3>Hubspace</h3><div id="hubspace-setup"></div></div>
  <div class="card setup-card" data-integ="blink"><h3>Blink</h3><div id="blink-setup"></div></div>
  <div class="card setup-card" data-integ="hue"><h3>Philips Hue</h3>
    <div class="status ${cfg.hue.paired ? "good" : ""}">${cfg.hue.paired ? `Connected to the bridge at ${esc(cfg.hue.bridge_ip)}` : "Not connected"}</div>
    ${cfg.hue.paired ? `<button class="btn" id="hue-forget">Disconnect</button>` : `
      <p class="help">Press the round button on top of the Hue Bridge, then tap Pair within 30 seconds.</p>
      <div class="row"><div class="field"><label>Bridge IP address</label><input id="hue-ip" type="text" placeholder="Tap Find, or type e.g. 192.168.1.20"></div>
      <button class="btn" id="hue-find">Find</button><button class="btn primary" id="hue-pair">Pair</button></div>`}
  </div>

  <div class="card setup-card" data-integ="kasa"><h3>Kasa / Tapo</h3>
    <p class="help">Kasa plugs on your Wi-Fi are found automatically. Newer models also need your TP-Link / Kasa app sign-in.</p>
    <div class="row"><div class="field"><label>Kasa app email</label><input id="kasa-user" type="email" value="${esc(cfg.kasa.username)}"></div>
      <div class="field"><label>Kasa app password</label><input id="kasa-pass" type="password" placeholder="${cfg.kasa.has_password ? "•••• (saved)" : ""}"></div></div>
    <div class="modal-actions"><button class="btn primary" id="kasa-save">Save &amp; search again</button></div>
  </div>

  <div id="extra-hubs"></div>

  <div class="card setup-card"><h3>Photo frame</h3><div id="frame-setup"></div></div>
  <div class="card setup-card"><h3>Updates</h3><div id="update-setup"></div></div>

  <div class="card setup-card"><h3>Voice</h3><div id="voice-setup"></div></div>


  <p class="muted">Data folder on this computer holds settings, events and Blink sign-in.</p>`;

  // people
  const peopleBox = $("#people");
  const paintPeople = () => {
    peopleBox.innerHTML = "";
    cfg.people.forEach((p, i) => {
      const el = h(`<div class="person"><div class="row"><div class="field"><label>Name</label><input type="text" data-f="name" value="${esc(p.name)}"></div>
        <div class="field" style="flex:2"><label>Color</label><div class="swatches">${PALETTE.map(c => `<button class="swatch ${c === p.color ? "sel" : ""}" style="background:${c}" data-c="${c}"></button>`).join("")}</div></div>
        <button class="btn ghost" data-act="rm">Remove</button></div><div data-cals></div><button class="btn sm" data-act="addcal">+ Add calendar link</button></div>`);
      $('[data-f="name"]', el).oninput = e => p.name = e.target.value;
      $$(".swatch", el).forEach(s => s.onclick = () => { p.color = s.dataset.c; paintPeople(); });
      $('[data-act="rm"]', el).onclick = () => { cfg.people.splice(i, 1); paintPeople(); };
      const cals = $("[data-cals]", el);
      (p.calendars ||= []).forEach((c, j) => {
        const r = h(`<div class="row"><div class="field" style="max-width:200px"><label>Label</label><input type="text" value="${esc(c.label)}" placeholder="Gmail"></div>
          <div class="field" style="flex:3"><label>Private iCal / ICS link</label><input type="url" value="${esc(c.url)}" placeholder="https://…ics"></div>
          <button class="btn ghost" data-act="rmcal">✕</button></div>`);
        const [lab, url] = $$("input", r);
        lab.oninput = () => c.label = lab.value; url.oninput = () => c.url = url.value;
        $('[data-act="rmcal"]', r).onclick = () => { p.calendars.splice(j, 1); paintPeople(); };
        cals.appendChild(r);
      });
      $('[data-act="addcal"]', el).onclick = () => { p.calendars.push({ label: "", url: "" }); paintPeople(); };
      peopleBox.appendChild(el);
    });
  };
  paintPeople();
  $("#add-person").onclick = () => { cfg.people.push({ id: "", name: "", color: PALETTE[cfg.people.length % PALETTE.length], calendars: [] }); paintPeople(); };

  $("#s-units").value = cfg.units; $("#s-clock").value = cfg.clock_24h ? "1" : "0"; $("#s-nbri").value = String(cfg.night.brightness);
  $("#s-find").onclick = async () => {
    const box = $("#s-towns"); box.innerHTML = "";
    try {
      const r = (await api(`/api/geocode?q=${encodeURIComponent($("#s-town").value)}`)).data;
      if (!r.length) box.innerHTML = `<span class="muted">No match. Try just the town name.</span>`;
      r.forEach(t => { const b = h(`<button class="chip">${esc(t.name)}</button>`); b.onclick = () => { cfg.location = t; $("#s-town").value = t.name; box.innerHTML = `<span class="status good">✓ ${esc(t.name)}</span>`; }; box.appendChild(b); });
    } catch (e) { toast(e.message, true); }
  };
  const save = async (extra = {}) => {
    const body = { people: cfg.people, home_name: $("#s-home").value, location: cfg.location, units: $("#s-units").value,
      clock_24h: $("#s-clock").value === "1", night: { start: $("#s-nstart").value, end: $("#s-nend").value, brightness: +$("#s-nbri").value }, ...extra };
    try {
      S.cfg = (await api("/api/config", { method: "PUT", body })).data;
      toast("Saved"); renderPeopleFilter(); loadEvents(true); loadWeather(); renderSetup();
    } catch (e) { toast(e.message, true); }
  };
  $("#s-save").onclick = () => save();
  $("#add-person").insertAdjacentElement("afterend", h(`<button class="btn primary" style="margin-left:10px">Save people</button>`)).onclick = () => save();

  // hue
  $("#hue-forget")?.addEventListener("click", async () => { await api("/api/hue/forget", { method: "POST" }); S.cfg = (await api("/api/config")).data; renderSetup(); });
  $("#hue-find")?.addEventListener("click", async () => {
    try { const ips = (await api("/api/hue/discover")).data; if (ips.length) $("#hue-ip").value = ips[0]; else toast("No bridge found. Find its IP in the Hue app: Settings → Bridges → ⓘ.", true); }
    catch (e) { toast(e.message, true); }
  });
  $("#hue-pair")?.addEventListener("click", async () => {
    try { await api("/api/hue/pair", { method: "POST", body: { ip: $("#hue-ip").value } }); toast("Hue connected"); S.cfg = (await api("/api/config")).data; renderSetup(); loadDevices(); }
    catch (e) { toast(e.message, true); }
  });
  // kasa
  $("#kasa-save").onclick = async () => {
    try {
      await api("/api/config", { method: "PUT", body: { kasa: { username: $("#kasa-user").value, password: $("#kasa-pass").value } } });
      toast("Searching for Kasa devices…");
      const n = (await api("/api/kasa/rediscover", { method: "POST" })).data;
      toast(`Found ${n} Kasa device${n === 1 ? "" : "s"}`); loadDevices();
    } catch (e) { toast(e.message, true); }
  };
  renderIntegSetup();
  renderPhoneSetup();
  renderUpdateSetup();
  renderFrameSetup();
  renderVoiceSetup($("#voice-setup"));
}

async function renderUpdateSetup(st) {
  const box = $("#update-setup"); if (!box) return;
  if (!st) { try { st = (await api("/api/update/status")).data; } catch (e) { box.innerHTML = `<div class="status bad">${esc(e.message)}</div>`; return; } }
  const auto = S.cfg.auto_update !== false;
  box.innerHTML = `<p class="help">The display checks for a new version every hour and installs it by itself. Your settings and sign-ins are kept.</p>
    <div class="status ${st.state === "error" ? "bad" : st.state === "up_to_date" ? "good" : ""}">Installed version: ${esc(st.installed || "unknown")}${st.latest ? ` · Newest: ${esc(st.latest)}` : ""}${st.message ? ` · ${esc(st.message)}` : ""}</div>
    <div class="row"><button class="btn" id="up-check">Check for updates</button>
      ${st.state === "available" ? `<button class="btn primary" id="up-install">Install update now</button>` : ""}
      <div class="field"><label>Automatic updates</label><select id="up-auto"><option value="1">On (hourly)</option><option value="0">Off</option></select></div></div>
    <details class="howto" ${st.state === "error" && /token|access/i.test(st.message) ? "open" : ""}><summary>Private repository? Add a read-only GitHub token</summary>
      <ol><li>On github.com: your picture → Settings → Developer settings → Personal access tokens → <b>Fine-grained tokens</b> → Generate new token.</li>
      <li>Repository access: <b>Only select repositories</b> → ${esc(st.repo || "smart-display")}. Permissions: <b>Contents: Read-only</b>. Generate, then copy it.</li></ol>
      <div class="row"><div class="field"><label>GitHub token ${st.has_token ? "(saved)" : ""}</label><input id="up-token" type="password" placeholder="github_pat_…"></div>
      <button class="btn" id="up-save-token">Save token</button></div></details>`;
  $("#up-auto").value = auto ? "1" : "0";
  $("#up-auto").onchange = async () => { S.cfg = (await api("/api/config", { method: "PUT", body: { auto_update: $("#up-auto").value === "1" } })).data; toast("Saved"); };
  $("#up-check").onclick = async (e) => { e.target.disabled = true; e.target.textContent = "Checking…"; renderUpdateSetup((await api("/api/update/check", { method: "POST" })).data); };
  $("#up-save-token").onclick = async () => { const d = (await api("/api/update/token", { method: "POST", body: { token: $("#up-token").value } })).data; toast("Token saved"); renderUpdateSetup((await api("/api/update/check", { method: "POST" })).data || d); };
  $("#up-install")?.addEventListener("click", async () => {
    await api("/api/update/install", { method: "POST" });
    box.innerHTML = `<div class="status">Updating… the screen reloads by itself when it's done.</div>`;
    waitForRestart();
  });
}
function waitForRestart() {
  let sawDown = false;
  const t = setInterval(async () => {
    try { await fetch("/api/config", { cache: "no-store" }); if (sawDown) { clearInterval(t); location.reload(); } }
    catch (_) { sawDown = true; }
  }, 2000);
}

async function renderAidotSetup() {
  const box = $("#aidot-setup"); if (!box) return;
  const st = (await api("/api/aidot/status")).data;
  if (st.state === "ready") {
    box.innerHTML = `<div class="status good">Signed in${st.username ? " as " + esc(st.username) : ""} · ${st.count} light${st.count === 1 ? "" : "s"} found</div>
      ${st.error ? `<div class="status bad">${esc(st.error)}</div>` : ""}<button class="btn" id="ad-out">Sign out</button>`;
    $("#ad-out").onclick = async () => { await api("/api/aidot/logout", { method: "POST" }); renderAidotSetup(); loadDevices(); };
  } else {
    box.innerHTML = `${st.error ? `<div class="status bad">${esc(st.error)}</div>` : ""}<p class="help">Use your AiDot app email and password. If you signed up in the AiDot app with Google or Apple, first set a password there (Me → Account). The lights are then switched directly on your Wi-Fi.</p>
      <div class="row"><div class="field"><label>AiDot email</label><input id="ad-email" type="email"></div><div class="field"><label>Password</label><input id="ad-pass" type="password"></div>
      <button class="btn primary" id="ad-in">Sign in</button></div>`;
    $("#ad-in").onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "Signing in…";
      try { await api("/api/aidot/login", { method: "POST", body: { email: $("#ad-email").value, password: $("#ad-pass").value } }); toast("AiDot connected"); }
      catch (err) { toast(err.message, true); }
      renderAidotSetup(); loadDevices();
    };
  }
}

async function renderHubspaceSetup() {
  const box = $("#hubspace-setup"); if (!box) return;
  const st = (await api("/api/hubspace/status")).data;
  if (st.state === "ready") {
    box.innerHTML = `<div class="status good">Signed in${st.username ? " as " + esc(st.username) : ""}</div><button class="btn" id="hs-out">Sign out</button>`;
    $("#hs-out").onclick = async () => { await api("/api/hubspace/logout", { method: "POST" }); renderHubspaceSetup(); loadDevices(); };
  } else if (st.state === "needs_code") {
    box.innerHTML = `<p class="help">Hubspace sent a code to your email.</p><div class="row"><div class="field"><label>Code</label><input id="hs-code" type="text" inputmode="numeric"></div><button class="btn primary" id="hs-verify">Verify</button></div>`;
    $("#hs-verify").onclick = async () => { try { await api("/api/hubspace/verify", { method: "POST", body: { code: $("#hs-code").value } }); toast("Hubspace connected"); renderHubspaceSetup(); loadDevices(); } catch (e) { toast(e.message, true); } };
  } else {
    box.innerHTML = `${st.error ? `<div class="status bad">${esc(st.error)}</div>` : ""}<p class="help">Use the same email and password as the Hubspace phone app. Hubspace devices are controlled through Hubspace's cloud, so they need internet.</p>
      <div class="row"><div class="field"><label>Hubspace email</label><input id="hs-email" type="email"></div><div class="field"><label>Password</label><input id="hs-pass" type="password"></div>
      <button class="btn primary" id="hs-in">Sign in</button></div>`;
    $("#hs-in").onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "Signing in…";
      try { await api("/api/hubspace/login", { method: "POST", body: { email: $("#hs-email").value, password: $("#hs-pass").value } }); }
      catch (err) { toast(err.message, true); }
      renderHubspaceSetup(); loadDevices();
    };
  }
}

async function renderBlinkSetup() {
  const box = $("#blink-setup"); if (!box) return;
  const st = (await api("/api/blink/status")).data;
  if (st.state === "ready") {
    box.innerHTML = `<div class="status good">Signed in</div><button class="btn" id="bl-out">Sign out</button>`;
    $("#bl-out").onclick = async () => { await api("/api/blink/logout", { method: "POST" }); renderBlinkSetup(); };
  } else if (st.state === "needs_code") {
    box.innerHTML = `<p class="help">Blink sent a code to your email or phone.</p><div class="row"><div class="field"><label>Code</label><input id="bl-code" type="text" inputmode="numeric"></div><button class="btn primary" id="bl-verify">Verify</button></div>`;
    $("#bl-verify").onclick = async () => { try { await api("/api/blink/verify", { method: "POST", body: { code: $("#bl-code").value } }); toast("Blink connected"); renderBlinkSetup(); } catch (e) { toast(e.message, true); } };
  } else {
    box.innerHTML = `${st.error ? `<div class="status bad">${esc(st.error)}</div>` : ""}<p class="help">Use the same email and password as the Blink phone app.</p>
      <div class="row"><div class="field"><label>Blink email</label><input id="bl-email" type="email"></div><div class="field"><label>Password</label><input id="bl-pass" type="password"></div>
      <button class="btn primary" id="bl-in">Sign in</button></div>`;
    $("#bl-in").onclick = async (e) => {
      e.target.disabled = true; e.target.textContent = "Signing in…";
      try { await api("/api/blink/login", { method: "POST", body: { email: $("#bl-email").value, password: $("#bl-pass").value } }); }
      catch (err) { toast(err.message, true); }
      renderBlinkSetup();
    };
  }
}

// ------------------------------------------------------------------ voice
// Audio is captured here (Chromium handles the microphone), sent as 16 kHz PCM to the server,
// and recognized there offline. Nothing is stored.
const V = { ws: null, ctx: null, node: null, stream: null, muted: false, hideTimer: null, retry: 2000 };
const WORKLET = `class Pcm extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Int16Array(1600); this.n = 0; }
  process(inputs) {
    const ch = inputs[0][0]; if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      const v = Math.max(-1, Math.min(1, ch[i])); this.buf[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
      if (this.n === this.buf.length) { this.port.postMessage(this.buf.buffer.slice(0)); this.n = 0; }
    }
    return true;
  }
}
registerProcessor("pcm", Pcm);`;

async function startVoice() {
  const vc = S.cfg.voice || {};
  $("#mic").classList.toggle("hidden", !vc.enabled);
  if (!vc.enabled) return stopVoice();
  if (V.ws) return;
  V.noRetry = false;
  try {
    if (!V.stream) {
      V.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      V.ctx = new AudioContext({ sampleRate: 16000 });
      await V.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: "text/javascript" })));
      const src = V.ctx.createMediaStreamSource(V.stream);
      V.analyser = V.ctx.createAnalyser(); V.analyser.fftSize = 512; src.connect(V.analyser);
      V.node = new AudioWorkletNode(V.ctx, "pcm");
      V.node.port.onmessage = e => { if (V.ws?.readyState === 1 && !V.muted) V.ws.send(e.data); };
      src.connect(V.node);
    }
  } catch (e) {
    $("#mic").classList.add("off"); S.voice = null;
    toast("Voice is on, but the microphone couldn't be opened: " + e.message, true); return;
  }
  const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/voice/ws`);
  ws.binaryType = "arraybuffer"; V.ws = ws;
  ws.onopen = () => { V.retry = 2000; S.voice = { wake: vc.wake || "computer" }; if (V.ctx.state === "suspended") V.ctx.resume().finally(paintMic); paintMic(); };
  ws.onmessage = e => onVoice(JSON.parse(e.data));
  ws.onclose = () => {
    V.ws = null; $("#mic").classList.add("off");
    if ((S.cfg.voice || {}).enabled && !V.noRetry) { setTimeout(startVoice, V.retry); V.retry = Math.min(V.retry * 2, 60000); }
  };
}
// Browsers keep audio paused until the page is touched once; resume on the first touch.
document.addEventListener("pointerdown", () => { if (V.ctx && V.ctx.state === "suspended") V.ctx.resume().then(paintMic); }, true);
function paintMic() {
  const m = $("#mic");
  const asleep = V.ctx && V.ctx.state === "suspended";
  m.classList.toggle("off", !V.ws || asleep);
  m.title = asleep ? "Tap anywhere to turn on the microphone" : "Talk";
}
function micLevel() {
  if (!V.analyser) return 0;
  const a = new Uint8Array(V.analyser.fftSize); V.analyser.getByteTimeDomainData(a);
  let peak = 0; for (const v of a) peak = Math.max(peak, Math.abs(v - 128));
  return Math.min(100, Math.round(peak / 128 * 140));
}
function stopVoice() {
  if (V.ws) { const w = V.ws; V.ws = null; w.onclose = null; w.close(); }
  if (V.stream) { V.stream.getTracks().forEach(t => t.stop()); V.stream = null; V.ctx?.close(); V.ctx = null; }
  S.voice = null;
}
function bubble(heard, reply, linger) {
  const b = $("#voice-bubble"); b.classList.remove("hidden");
  if (heard !== undefined) $(".vb-heard", b).textContent = heard;
  if (reply !== undefined) $(".vb-reply", b).textContent = reply;
  clearTimeout(V.hideTimer);
  if (linger) V.hideTimer = setTimeout(() => { b.classList.add("hidden"); $("#mic").classList.remove("listening"); }, linger);
}
async function onVoice(m) {
  S.lastTouch = Date.now(); S.wakeUntil = Date.now() + 60e3; tick();
  if (m.type === "unavailable") { V.noRetry = true; $("#mic").classList.add("off"); toast(m.message, true); return; }
  if (m.type === "wake") { $("#mic").classList.add("listening"); bubble("", S.cfg.voice?.wake === "jarvis" ? `At your service${S.cfg.voice.title === "" ? "" : ", " + (S.cfg.voice.title || "sir")}.` : "", 9000); chime(); }
  if (m.type === "partial") bubble(m.text, undefined, 9000);
  if (m.type === "sleep") bubble(undefined, undefined, 10);
  if (m.type === "heard") bubble(m.text, "…", 15000);
  if (m.type === "reply") {
    $("#mic").classList.remove("listening");
    if (m.show) show(m.show);
    if (m.live) setTimeout(() => openLive(m.live), 300);
    if (m.refresh === "lists" && S.view === "lists") loadLists();
    if (m.refresh === "home") setTimeout(loadDevices, 800);
    if (m.refresh === "timers") loadTimers();
    if (m.refresh === "meals") loadMeals();
    if (m.refresh === "notes") loadNotes();
    bubble(undefined, m.say || "", m.say ? 8000 : 2000);
    if (m.say && S.cfg.voice?.speak !== false) await speak(m.say);
  }
}
function chime() {
  if (!V.ctx) return;
  const o = V.ctx.createOscillator(), g = V.ctx.createGain();
  o.frequency.value = 880; g.gain.setValueAtTime(0.15, V.ctx.currentTime); g.gain.exponentialRampToValueAtTime(0.001, V.ctx.currentTime + 0.25);
  o.connect(g).connect(V.ctx.destination); o.start(); o.stop(V.ctx.currentTime + 0.25);
}
async function speak(text) {
  V.muted = true;  // don't listen to ourselves
  try {
    const audio = new Audio(`/api/voice/say?text=${encodeURIComponent(text)}`);
    await new Promise((res, rej) => { audio.onended = res; audio.onerror = rej; audio.play().catch(rej); });
  } catch (_) {
    if ("speechSynthesis" in window) {
      await new Promise(res => { const u = new SpeechSynthesisUtterance(text); u.onend = res; u.onerror = res; speechSynthesis.speak(u); setTimeout(res, 15000); });
    }
  }
  setTimeout(() => { V.muted = false; }, 300);
}
$("#mic").onclick = () => {
  if (V.ctx?.state === "suspended") V.ctx.resume();
  if (V.ws?.readyState === 1) V.ws.send(JSON.stringify({ type: "listen" }));
  else startVoice();
};

async function renderVoiceSetup(box) {
  const vc = Object.assign({ enabled: false, wake: "computer", speak: true, accuracy: "better", title: "sir" }, S.cfg.voice || {});
  let st;
  try { st = (await api("/api/voice/status")).data; } catch (e) { box.innerHTML = `<div class="status bad">${esc(e.message)}</div>`; return; }
  const ready = st.models.speech_to_text;
  box.innerHTML = `<p class="help">Talk to the display like an Echo: say the wake word, then a command, e.g.
    "${esc(vc.wake)}, add milk to the grocery list", "${esc(vc.wake)}, turn off the kitchen lights",
    "${esc(vc.wake)}, what's on the calendar tomorrow", "${esc(vc.wake)}, what's the weather". Speech is understood on this computer; nothing is sent online or recorded.</p>
    <div class="status ${ready ? "good" : ""}">${ready ? "Speech models installed" + (st.models.voice ? "" : " (spoken replies use the browser's voice)") : st.status === "downloading" ? esc(st.message) : "Speech models not downloaded yet (about 100 MB)"}${st.status === "error" ? `<br><span class="bad">${esc(st.message)}</span>` : ""}</div>
    ${ready ? "" : `<button class="btn" id="v-dl" ${st.status === "downloading" ? "disabled" : ""}>Download speech models</button>`}
    <div class="row" style="margin-top:12px"><div class="field"><label>Voice commands</label><select id="v-on"><option value="1">On</option><option value="0">Off</option></select></div>
      <div class="field"><label>Wake word</label><select id="v-wake">${st.wakes.map(w => `<option>${esc(w)}</option>`).join("")}</select></div>
      <div class="field"><label>Spoken replies</label><select id="v-speak"><option value="1">On</option><option value="0">Off (text only)</option></select></div>
      </div>
    <div class="row" style="margin-top:12px"><div class="field"><label>Speech recognition</label><select id="v-acc">
        <option value="basic">Standard (fastest)</option><option value="better">Better: Whisper (recommended)</option><option value="best">Best: bigger Whisper model (slower on old laptops)</option></select></div>
      <div class="field" id="v-title-f"><label>Jarvis calls you</label><select id="v-title"><option value="sir">Sir</option><option value="ma'am">Ma'am</option><option value="">Nothing</option></select></div>
      <button class="btn primary" id="v-save">Save</button></div>
    <div class="status" id="v-extra"></div>
    <div class="field" style="margin-top:12px"><label>Microphone test: talk and watch the bar</label><div style="height:16px;background:var(--card2);border-radius:8px;overflow:hidden"><div id="v-level" style="height:100%;width:0;background:var(--ok);transition:width .1s"></div></div>
      <div class="muted" id="v-state" style="margin-top:6px"></div></div>
    ${vc.wake === "alexa" ? `<p class="help">Tip: if you also have an Echo nearby, pick a different wake word so both don't answer.</p>` : ""}`;
  clearInterval(V.meter);
  V.meter = setInterval(() => {
    const bar = $("#v-level"); if (!bar) return clearInterval(V.meter);
    bar.style.width = micLevel() + "%";
    $("#v-state").textContent = !vc.enabled ? "Voice is off." : !V.stream ? "Microphone not open (check the browser's microphone permission)."
      : V.ctx?.state === "suspended" ? "Microphone paused: tap anywhere on the screen." : !V.ws ? (V.noRetry ? "Speech models missing: download them above." : "Connecting to the speech engine…")
      : `Listening for "${vc.wake}".`;
  }, 150);
  $("#v-on").value = vc.enabled ? "1" : "0"; $("#v-wake").value = vc.wake; $("#v-speak").value = vc.speak === false ? "0" : "1";
  $("#v-acc").value = vc.accuracy; $("#v-title").value = vc.title ?? "sir";
  const showTitle = () => $("#v-title-f").classList.toggle("hidden", $("#v-wake").value !== "jarvis");
  $("#v-wake").onchange = showTitle; showTitle();
  const needs = (acc, wake) => [...(acc !== "basic" && !st.models.whisper[acc] ? [acc] : []), ...(wake === "jarvis" && !st.models.jarvis_voice ? ["jarvis"] : [])];
  const missing = needs(vc.accuracy, vc.wake);
  $("#v-extra").innerHTML = st.status === "downloading" ? esc(st.message)
    : !ready ? "" : missing.length ? `Still to download: ${missing.map(m => m === "jarvis" ? "the Jarvis voice" : "Whisper").join(" and ")}. <button class="btn sm" id="v-dl2">Download now</button>`
    : `<span style="color:var(--ok)">✓ ${vc.accuracy === "basic" ? "Standard recognition" : "Whisper recognition"}${vc.wake === "jarvis" ? " · Jarvis voice" : ""} ready</span>`;
  const fetchModels = async (what) => {
    await api("/api/voice/download", { method: "POST", body: { what } }); toast("Downloading in the background… this can take a few minutes");
    const poll = setInterval(async () => { const s2 = (await api("/api/voice/status")).data; if (s2.status !== "downloading") { clearInterval(poll); renderVoiceSetup(box); stopVoice(); startVoice(); if (s2.status === "error") toast(s2.message, true); } else if ($("#v-extra")) $("#v-extra").textContent = s2.message; }, 3000);
  };
  $("#v-dl2")?.addEventListener("click", () => fetchModels(missing));
  $("#v-dl")?.addEventListener("click", async () => {
    await api("/api/voice/download", { method: "POST", body: { what: ["base", ...needs(vc.accuracy, vc.wake)] } }); toast("Downloading… this takes a few minutes");
    const poll = setInterval(async () => { const s2 = (await api("/api/voice/status")).data; if (s2.status !== "downloading") { clearInterval(poll); renderVoiceSetup(box); stopVoice(); startVoice(); } else $(".status", box).textContent = s2.message; }, 3000);
  });
  $("#v-save").onclick = async () => {
    const voiceCfg = { enabled: $("#v-on").value === "1", wake: $("#v-wake").value, speak: $("#v-speak").value === "1",
      accuracy: $("#v-acc").value, title: $("#v-title").value };
    try {
      S.cfg = (await api("/api/config", { method: "PUT", body: { voice: voiceCfg } })).data; toast("Saved");
      const want = ready ? needs(voiceCfg.accuracy, voiceCfg.wake) : [];
      if (want.length) return fetchModels(want);
      stopVoice(); startVoice(); renderVoiceSetup(box);
    } catch (e) { toast(e.message, true); }
  };
}

// ------------------------------------------------------------------ modal
// ------------------------------------------------------------------ icons (drawn, so they look the same on every machine)
const ICONS = {
  sun: '<circle cx="12" cy="12" r="4.2"/><path d="M12 2.5v2.2M12 19.3v2.2M4.6 4.6l1.6 1.6M17.8 17.8l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.6 19.4l1.6-1.6M17.8 6.2l1.6-1.6"/>',
  calendar: '<rect x="3.5" y="5" width="17" height="15.5" rx="3"/><path d="M3.5 10h17M8 3v4M16 3v4"/><circle cx="8.5" cy="14.5" r=".9" fill="currentColor"/><circle cx="12" cy="14.5" r=".9" fill="currentColor"/>',
  list: '<path d="M9 6.5h11M9 12h11M9 17.5h11"/><path d="M3.8 6.5l1.2 1.2 2-2.4M3.8 12l1.2 1.2 2-2.4"/><circle cx="5" cy="17.5" r="1.1"/>',
  meal: '<path d="M4 3v7a3 3 0 0 0 3 3v8M7 3v6M10 3v7a3 3 0 0 1-3 3"/><path d="M17 21V3c-2.5 1.5-3.5 4.5-3.5 8h3.5"/>',
  bulb: '<path d="M9 17.5h6M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.6.5 1 1.2 1 2v.2h5.2v-.2c0-.8.4-1.5 1-2A6 6 0 0 0 12 3z"/>',
  camera: '<rect x="2.5" y="6.5" width="13" height="11" rx="2.5"/><path d="M15.5 10.5l6-3.5v10l-6-3.5"/>',
  gear: '<circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  timer: '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 2M9.5 2.5h5M19 6l1.5-1.5"/>',
  home: '<path d="M3.5 11L12 4l8.5 7"/><path d="M5.5 9.5V20h13V9.5"/><path d="M10 20v-5.5h4V20"/>',
  plug: '<path d="M9 3v5M15 3v5M6.5 8h11v3a5.5 5.5 0 0 1-11 0V8zM12 16.5V21"/>',
  fan: '<circle cx="12" cy="12" r="1.8"/><path d="M12 10.2C11 6 12.5 3 15 3.5c2.3.5 1.5 4.5-3 6.7zM13.8 12.6c4 1.3 6 4 4.4 5.9-1.5 1.8-4.7-.9-4.4-5.9zM10.3 12.8c-3 3-6.4 3.4-7.1 1-.7-2.3 3.3-3.6 7.1-1z"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7"/>',
  note: '<path d="M5 3.5h14v11l-5 5H5z"/><path d="M14 19.5v-5h5M8.5 8h7M8.5 11.5h5"/>',
  cart: '<path d="M3 4h2.5l2.2 11h10.6l2-7.5H6.6"/><circle cx="9.5" cy="19" r="1.4"/><circle cx="17" cy="19" r="1.4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
};
const svgIcon = name => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ""}</svg>`;
function applyIcons(root = document) {
  $$("[data-icon]", root).forEach(el => { el.innerHTML = svgIcon(el.dataset.icon); });
  $("#mic").innerHTML = svgIcon("mic");
}

// ------------------------------------------------------------------ sky: the background follows the time of day
const SKIES = [  // [from hour, top color, glow color]
  [0, "#070a1c", "#1a1240"], [5, "#1b1838", "#5a3a6e"], [7, "#16294f", "#3e5c9a"], [10, "#0f2c55", "#2d6aa8"],
  [16, "#22204a", "#8a4a6a"], [18.5, "#1a1438", "#5b2f63"], [20.5, "#0b1026", "#1b1440"],
];
function paintSky(now) {
  const hr = now.getHours() + now.getMinutes() / 60;
  let sky = SKIES[0]; for (const s of SKIES) if (hr >= s[0]) sky = s;
  if (paintSky.last === sky) return; paintSky.last = sky;
  document.documentElement.style.setProperty("--sky1", sky[1]);
  document.documentElement.style.setProperty("--sky2", sky[2]);
}

// ------------------------------------------------------------------ "tonight" cards on Today
function renderTonight() {
  const box = $("#tonight"); if (!box) return;
  const meal = (S.meals || {})[ymd(new Date())];
  const groc = (S.lists || []).find(l => l.id === "groceries");
  const left = groc ? groc.items.filter(i => !i.done).length : 0;
  box.innerHTML = `
    <button class="mini" data-go="meals"><span class="mi">${svgIcon("meal")}</span><div><div class="ml">Dinner tonight</div>
      <div class="mv">${meal ? esc(meal) : `<span class="muted">Tap to plan</span>`}</div></div></button>
    <button class="mini g" data-go="lists"><span class="mi">${svgIcon("cart")}</span><div><div class="ml">Groceries</div>
      <div class="mv">${left ? `${left} item${left === 1 ? "" : "s"}` : `<span class="muted">All done</span>`}</div></div></button>`;
  $$("[data-go]", box).forEach(b => b.onclick = () => { if (b.dataset.go === "lists") S.listId = "groceries"; show(b.dataset.go); });
}

// ------------------------------------------------------------------ timers
S.timers = []; S.skew = 0; S.ringing = null;
async function loadTimers() {
  try { const r = await api("/api/timers"); S.timers = r.data; S.skew = r.now * 1000 - Date.now(); } catch (_) { /* offline */ }
  tickTimers();
}
const timeLeft = t => t.ends * 1000 - (Date.now() + S.skew);
function fmtLeft(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000)), hh = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
  return hh ? `${hh}:${pad(mm)}:${pad(ss)}` : `${mm}:${pad(ss)}`;
}
function tickTimers() {
  const box = $("#timer-pills"); if (!box) return;
  const list = S.timers.slice(0, 3);
  box.innerHTML = list.map(t => `<button class="tpill ${timeLeft(t) <= 0 ? "done" : ""}">${svgIcon("timer")}${t.label ? esc(t.label) + " " : ""}${fmtLeft(timeLeft(t))}</button>`).join("");
  $$(".tpill", box).forEach(b => b.onclick = openTimers);
  const done = S.timers.find(t => timeLeft(t) <= 0);
  if (done && !S.ringing) ringAlarm(done);
  if ($("#timer-list")) paintTimerList();
}
function openTimers() {
  const presets = [1, 3, 5, 10, 15, 20, 30, 60];
  openModal(`<h2>Timers</h2><div id="timer-list"></div>
    <div class="field" style="margin:14px 0 12px"><label>Name (optional)</label><input id="t-label" type="text" placeholder="Pizza, laundry, homework…"></div>
    <div class="presets">${presets.map(m => `<button class="btn" data-min="${m}">${m < 60 ? m + " min" : "1 hour"}</button>`).join("")}</div>
    <div class="row" style="margin-top:12px"><div class="field"><label>Or minutes</label><input id="t-min" type="number" min="1" max="1440" inputmode="numeric"></div>
      <button class="btn primary" id="t-start">Start</button></div>
    <div class="modal-actions"><div class="grow"></div><button class="btn" data-act="close">Close</button></div>`);
  const start = async (min) => {
    if (!(min > 0)) return toast("Pick how many minutes", true);
    try { await api("/api/timers", { method: "POST", body: { seconds: Math.round(min * 60), label: $("#t-label").value } }); }
    catch (e) { return toast(e.message, true); }
    closeModal(); loadTimers();
  };
  $$("[data-min]", $("#modal")).forEach(b => b.onclick = () => start(+b.dataset.min));
  $("#t-start").onclick = () => start(+$("#t-min").value);
  $('[data-act="close"]', $("#modal")).onclick = () => closeModal();
  paintTimerList();
}
function paintTimerList() {
  const box = $("#timer-list"); if (!box) return;
  if (!S.timers.length) { box.innerHTML = `<div class="empty">No timers running. Tip: say "set a pizza timer for 12 minutes".</div>`; return; }
  const ids = S.timers.map(t => t.id).join();
  if (box.dataset.ids !== ids) {
    box.dataset.ids = ids;
    box.innerHTML = S.timers.map(t => `<div class="timer-row" data-id="${t.id}"><div class="left"></div><div class="lb">${esc(t.label || "Timer")}</div>
      <button class="btn sm" data-cancel="${t.id}">Cancel</button></div>`).join("");
    $$("[data-cancel]", box).forEach(b => b.onclick = async () => {
      await api(`/api/timers/${b.dataset.cancel}`, { method: "DELETE" }).catch(() => {}); loadTimers();
    });
  }
  S.timers.forEach(t => { const el = $(`[data-id="${t.id}"] .left`, box); if (el) el.textContent = timeLeft(t) <= 0 ? "Done" : fmtLeft(timeLeft(t)); });
}
function ringAlarm(t) {
  S.ringing = t.id; closeFrame();
  $("#a-title").textContent = `${t.label ? t.label[0].toUpperCase() + t.label.slice(1) + " timer" : "Timer"} done`;
  $("#alarm").classList.remove("hidden");
  S.wakeUntil = Date.now() + 2 * 60e3;
  let ctx = null;
  try { ctx = new AudioContext(); } catch (_) { /* no audio */ }
  const beep = () => {
    if (!ctx) return;
    if (ctx.state === "suspended") ctx.resume();
    [0, .18, .36].forEach(off => {
      const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "sine"; o.frequency.value = 880;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + off); g.gain.exponentialRampToValueAtTime(0.4, ctx.currentTime + off + .02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + off + .15);
      o.connect(g).connect(ctx.destination); o.start(ctx.currentTime + off); o.stop(ctx.currentTime + off + .16);
    });
  };
  beep(); const loop = setInterval(beep, 1200);
  const stop = async () => {
    clearInterval(loop); clearTimeout(auto); ctx?.close();
    $("#alarm").classList.add("hidden"); $("#alarm").onpointerdown = null;
    await api(`/api/timers/${t.id}`, { method: "DELETE" }).catch(() => {});
    S.timers = S.timers.filter(x => x.id !== t.id); S.ringing = null; tickTimers();
  };
  const auto = setTimeout(stop, 5 * 60e3);
  $("#alarm").onpointerdown = e => { e.stopPropagation(); stop(); };
}
$("#timer-btn").onclick = openTimers;

// ------------------------------------------------------------------ meal planner
S.meals = {}; S.mealWeek = 0;
async function loadMeals() {
  try { S.meals = (await api("/api/meals")).data || {}; } catch (_) { /* offline */ }
  renderMeals(); renderTonight();
}
function renderMeals() {
  const box = $("#meal-week"); if (!box) return;
  const today = startOfDay(new Date());
  const sunday = addDays(today, -today.getDay() + 7 * S.mealWeek);
  box.innerHTML = "";
  for (let i = 0; i < 7; i++) {
    const d = addDays(sunday, i), meal = S.meals[ymd(d)];
    const b = h(`<button class="mealday ${sameDay(d, today) ? "today" : ""}"><div class="wd">${sameDay(d, today) ? "Tonight" : WD[d.getDay()]}</div>
      <div class="dn">${MONTHS[d.getMonth()].slice(0, 3)} ${d.getDate()}</div><div class="mi">${svgIcon("meal")}</div>
      <div class="meal ${meal ? "" : "none"}">${meal ? esc(meal) : "+ Add dinner"}</div></button>`);
    b.onclick = () => editMeal(d);
    box.appendChild(b);
  }
}
function editMeal(d) {
  const key = ymd(d), current = S.meals[key] || "";
  const recent = [...new Set(Object.entries(S.meals).sort((a, b) => b[0].localeCompare(a[0])).map(e => e[1]))].filter(m => m !== current).slice(0, 12);
  openModal(`<h2>Dinner · ${esc(dayName(d))}</h2>
    <div class="field"><label>What's for dinner?</label><input id="m-meal" type="text" value="${esc(current)}" placeholder="Tacos, spaghetti, leftovers…"></div>
    ${recent.length ? `<div class="muted" style="margin-top:14px">Recent</div><div class="recent">${recent.map(m => `<button class="chip" data-meal="${esc(m)}">${esc(m)}</button>`).join("")}</div>` : ""}
    <div class="modal-actions"><button class="btn primary" data-act="save">Save</button>${current ? `<button class="btn" data-act="clear">Clear</button>` : ""}
      <div class="grow"></div><button class="btn" data-act="close">Cancel</button></div>`);
  const save = async (meal) => {
    try { await api(`/api/meals/${key}`, { method: "PUT", body: { meal } }); } catch (e) { return toast(e.message, true); }
    closeModal(); loadMeals();
  };
  $$("[data-meal]", $("#modal")).forEach(b => b.onclick = () => save(b.dataset.meal));
  $('[data-act="save"]', $("#modal")).onclick = () => save($("#m-meal").value);
  $('[data-act="clear"]', $("#modal"))?.addEventListener("click", () => save(""));
  $('[data-act="close"]', $("#modal")).onclick = () => closeModal();
}
$("#meal-prev").onclick = () => { S.mealWeek--; renderMeals(); };
$("#meal-next").onclick = () => { S.mealWeek++; renderMeals(); };
$("#meal-this").onclick = () => { S.mealWeek = 0; renderMeals(); };

// ------------------------------------------------------------------ family notes
S.notes = [];
async function loadNotes() {
  try { S.notes = (await api("/api/notes")).data || []; } catch (_) { /* offline */ }
  renderNotes();
}
function renderNotes() {
  const box = $("#today-notes"); if (!box) return;
  box.innerHTML = `<h3>Family notes<button class="more" id="note-add">+ Note</button></h3><div class="notes-grid"></div>`;
  const grid = $(".notes-grid", box);
  if (!S.notes.length) grid.appendChild(h(`<div class="empty">Leave a note for the family.</div>`));
  S.notes.slice(0, 4).forEach(n => grid.appendChild(noteCard(n)));
  $("#note-add").onclick = newNote;
}
function noteCard(n) {
  const p = n.personId && S.cfg.people.find(x => x.id === n.personId);
  const hrs = Math.round((Date.now() / 1000 - n.created) / 3600);
  const ago = hrs < 1 ? "just now" : hrs < 24 ? `${hrs}h ago` : `${Math.round(hrs / 24)}d ago`;
  const el = h(`<div class="sticky"><div>${esc(n.text)}</div><div class="by">${p ? esc(p.name) + " · " : ""}${ago}</div><button class="x" title="Remove">✕</button></div>`);
  $(".x", el).onclick = async () => {
    await api(`/api/notes/${n.id}`, { method: "DELETE" }).catch(e => toast(e.message, true)); loadNotes();
  };
  return el;
}
function newNote() {
  let who = null;
  openModal(`<h2>New note</h2>
    <div class="field"><label>Note</label><input id="n-text" type="text" maxlength="240" placeholder="Dog has been fed, back at 6…"></div>
    ${S.cfg.people.length > 1 ? `<div class="muted" style="margin-top:14px">From</div><div class="recent" id="n-who">${S.cfg.people.map(p => `<button class="chip" style="--c:${esc(p.color)}" data-p="${esc(p.id)}"><span class="dot"></span>${esc(p.name)}</button>`).join("")}</div>` : ""}
    <div class="modal-actions"><button class="btn primary" data-act="save">Post note</button><div class="grow"></div><button class="btn" data-act="close">Cancel</button></div>`);
  $$("[data-p]", $("#modal")).forEach(b => b.onclick = () => {
    who = who === b.dataset.p ? null : b.dataset.p;
    $$("[data-p]", $("#modal")).forEach(x => x.classList.toggle("sel", x.dataset.p === who));
  });
  $('[data-act="save"]', $("#modal")).onclick = async () => {
    try { await api("/api/notes", { method: "POST", body: { text: $("#n-text").value, personId: who } }); }
    catch (e) { return toast(e.message, true); }
    closeModal(); loadNotes();
  };
  $('[data-act="close"]', $("#modal")).onclick = () => closeModal();
  setTimeout(() => $("#n-text")?.focus(), 50);
}

// ------------------------------------------------------------------ photo frame (screensaver)
S.photos = []; S.frameAt = 0; S.frameIdx = -1;
const frameCfg = () => Object.assign({ enabled: true, idle_minutes: 5, seconds: 15 }, S.cfg?.frame || {});
async function loadPhotos() {
  try { S.photos = (await api("/api/photos")).data || []; } catch (_) { /* offline */ }
}
function tickFrame() {
  const f = $("#frame"), c = frameCfg(), now = new Date();
  if (f.classList.contains("hidden")) {
    const busy = !$("#modal").classList.contains("hidden") || !$("#viewer").classList.contains("hidden")
      || !$("#alarm").classList.contains("hidden") || !$("#voice-bubble").classList.contains("hidden") || S.view === "setup";
    if (c.enabled && !busy && Date.now() - S.lastTouch > c.idle_minutes * 60e3) openFrame();
    return;
  }
  $("#f-time").innerHTML = clockTime(now) + (S.cfg?.clock_24h ? "" : `<small style="font-size:40px;margin-left:10px">${now.getHours() < 12 ? "AM" : "PM"}</small>`);
  $("#f-date").textContent = now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  if (Date.now() - S.frameAt > c.seconds * 1000) nextPhoto();
}
function openFrame() {
  closeModal(true); hideOsk();
  const f = $("#frame"); f.classList.remove("hidden");
  f.classList.toggle("no-photos", !S.photos.length);
  const now = new Date();
  const next = S.events.filter(ev => visible(ev) && !ev.allDay && parse(ev.start) > now).sort((a, b) => a.start.localeCompare(b.start))[0];
  $("#f-next").textContent = next ? `Next: ${next.title} · ${dayName(parse(next.start))} ${fmtTime(parse(next.start))}` : "";
  S.frameAt = 0; tickFrame();
}
function closeFrame() {
  const f = $("#frame"); if (f.classList.contains("hidden")) return;
  f.classList.add("hidden"); $$(".ph", f).forEach(p => p.classList.remove("show"));
}
function nextPhoto() {
  S.frameAt = Date.now();
  if (!S.photos.length) return;
  let i = Math.floor(Math.random() * S.photos.length);
  if (S.photos.length > 1 && i === S.frameIdx) i = (i + 1) % S.photos.length;
  S.frameIdx = i;
  const url = `/api/photos/${encodeURIComponent(S.photos[i])}`;
  const img = new Image();
  img.onload = () => {
    const f = $("#frame"), cur = $(".ph.show", f), nxt = cur && cur.classList.contains("a") ? $(".ph.b", f) : $(".ph.a", f);
    nxt.style.backgroundImage = `url("${url}")`;
    nxt.classList.remove("show"); void nxt.offsetWidth; nxt.classList.add("show");
    cur?.classList.remove("show");
  };
  img.src = url;
}
$("#frame").addEventListener("pointerdown", e => { e.stopPropagation(); S.lastTouch = Date.now(); closeFrame(); });
function renderFrameSetup() {
  const box = $("#frame-setup"); if (!box) return;
  const c = frameCfg();
  const opt = (vals, cur, label) => vals.map(v => `<option value="${v}" ${v === cur ? "selected" : ""}>${label(v)}</option>`).join("");
  box.innerHTML = `<p class="help">When nobody has touched the screen for a while, it turns into a photo frame with a big clock, the weather and what's next on the calendar. Tap anywhere to go back.</p>
    <div class="row"><div class="field"><label>Photo frame</label><select id="f-on"><option value="1">On</option><option value="0" ${c.enabled ? "" : "selected"}>Off</option></select></div>
      <div class="field"><label>Start after</label><select id="f-idle">${opt([2, 5, 10, 15, 30], c.idle_minutes, v => `${v} minutes idle`)}</select></div>
      <div class="field"><label>Change photo every</label><select id="f-sec">${opt([10, 15, 30, 60], c.seconds, v => `${v} seconds`)}</select></div></div>
    <div class="modal-actions"><button class="btn primary" id="f-save">Save</button><button class="btn" id="f-prev">Preview</button>
      <button class="btn" id="f-add">+ Add photos</button><input id="f-file" type="file" accept="image/*" multiple class="hidden"></div>
    <div class="photo-grid" id="f-photos"></div>`;
  const grid = $("#f-photos");
  grid.innerHTML = S.photos.length ? "" : `<div class="empty">No photos yet: the frame shows a night-sky clock until you add some. You can also copy photos into the "photos" folder inside the data folder.</div>`;
  S.photos.forEach(name => {
    const t = h(`<div class="ph-t" style="background-image:url('/api/photos/${encodeURIComponent(name)}')"><button title="Remove">✕</button></div>`);
    $("button", t).onclick = async () => {
      await api(`/api/photos/${encodeURIComponent(name)}`, { method: "DELETE" }).catch(e => toast(e.message, true));
      await loadPhotos(); renderFrameSetup();
    };
    grid.appendChild(t);
  });
  $("#f-save").onclick = async () => {
    const frame = { enabled: $("#f-on").value === "1", idle_minutes: +$("#f-idle").value, seconds: +$("#f-sec").value };
    try { await api("/api/config", { method: "PUT", body: { frame } }); S.cfg.frame = frame; toast("Saved"); } catch (e) { toast(e.message, true); }
  };
  $("#f-prev").onclick = () => openFrame();
  $("#f-add").onclick = () => $("#f-file").click();
  $("#f-file").onchange = async () => {
    const files = [...$("#f-file").files]; if (!files.length) return;
    const fd = new FormData(); files.forEach(f => fd.append("file", f, f.name));
    toast(`Uploading ${files.length} photo${files.length === 1 ? "" : "s"}…`);
    try {
      const r = await (await fetch("/api/photos", { method: "POST", body: fd })).json();
      if (!r.ok) throw new Error(r.error || "Upload failed");
      toast(`Added ${r.data.length} photo${r.data.length === 1 ? "" : "s"}`);
    } catch (e) { toast(e.message, true); }
    await loadPhotos(); renderFrameSetup();
  };
}


// ------------------------------------------------------------------ device brands (add-ons)
S.integ = [];
async function loadInteg() {
  try { S.integ = (await api("/api/integrations")).enabled || []; } catch (_) { /* offline */ }
  $('#nav [data-view="cameras"]').classList.toggle("hidden", !S.integ.includes("blink"));
}
async function renderIntegSetup(query) {
  const box = $("#integ-setup"); if (!box) return;
  if (query === undefined) {
    box.innerHTML = `<p class="help">Search for the brand of your lights, plugs or cameras and tap <b>Add</b>. The display downloads what it needs in the background; then sign in below.</p>
      <div class="list-add"><input id="integ-q" type="text" placeholder="Search brands: AiDot, Kasa, Hue, WiZ, Govee, Meross, Wemo, Shelly…"></div>
      <div id="integ-results"></div>`;
    $("#integ-q").oninput = () => renderIntegSetup($("#integ-q").value);
    query = "";
  }
  let r;
  try { r = await api(`/api/integrations?q=${encodeURIComponent(query)}`); } catch (e) { return toast(e.message, true); }
  if ($("#integ-q") && $("#integ-q").value !== query) return;   // a newer search is running
  S.integ = r.enabled; loadInteg();
  const res = $("#integ-results"); res.innerHTML = "";
  if (!r.data.length) res.appendChild(h(`<div class="empty">"${esc(query)}" isn't supported yet. Ask Claude to add it, and it will arrive with the next update.</div>`));
  for (const it of r.data) {
    const btn = it.state === "added" ? `<button class="btn sm" data-rm="${it.id}">Remove</button>`
      : it.state === "installing" ? `<button class="btn sm" disabled>Installing…</button>`
      : `<button class="btn sm primary" data-add="${it.id}">${it.state === "error" ? "Try again" : "Add"}</button>`;
    res.appendChild(h(`<div class="li"><div class="nm">${esc(it.name)}<div class="muted" style="font-size:15px">${esc(it.what)}${it.state === "added" ? " · <span style='color:var(--ok)'>Added</span>" : ""}${it.message ? ` · <span style="color:${it.state === "error" ? "#ff8a8a" : "var(--muted)"}">${esc(it.message)}</span>` : ""}</div></div>${btn}</div>`));
  }
  $$("[data-add]", res).forEach(b => b.onclick = async () => {
    try { await api(`/api/integrations/${b.dataset.add}`, { method: "POST" }); } catch (e) { return toast(e.message, true); }
    renderIntegSetup($("#integ-q")?.value || "");
  });
  $$("[data-rm]", res).forEach(b => b.onclick = async () => {
    await api(`/api/integrations/${b.dataset.rm}`, { method: "DELETE" }).catch(e => toast(e.message, true));
    renderIntegSetup($("#integ-q")?.value || ""); loadDevices();
  });
  // show the sign-in cards of the brands that were added
  $$("[data-integ]").forEach(c => c.classList.toggle("hidden", !S.integ.includes(c.dataset.integ)));
  const was = renderIntegSetup.shown || [];
  if (S.integ.includes("blink") && !was.includes("blink")) renderBlinkSetup();
  if (S.integ.includes("hubspace") && !was.includes("hubspace")) renderHubspaceSetup();
  if (S.integ.includes("aidot") && !was.includes("aidot")) renderAidotSetup();
  if (S.integ.some(i => !was.includes(i))) loadDevices();
  renderIntegSetup.shown = S.integ.slice();
  renderExtraHubs();
  clearTimeout(renderIntegSetup.poll);
  if (r.data.some(it => it.state === "installing") && S.view === "setup")
    renderIntegSetup.poll = setTimeout(() => renderIntegSetup($("#integ-q")?.value || ""), 2000);
}

// simpler brands share one setup card (fields come from the server)
const EXTRA_HUBS = ["wiz", "govee", "lifx", "meross", "wemo", "shelly"];
function renderExtraHubs() {
  const box = $("#extra-hubs"); if (!box) return;
  const want = EXTRA_HUBS.filter(i => S.integ.includes(i));
  $$("[data-hub]", box).forEach(c => { if (!want.includes(c.dataset.hub)) c.remove(); });
  for (const id of want) {
    if ($(`[data-hub="${id}"]`, box)) continue;
    const card = h(`<div class="card setup-card" data-hub="${id}"><h3></h3><div class="hub-body"><div class="status">Loading…</div></div></div>`);
    box.appendChild(card); renderHub(id);
  }
}
async function renderHub(id) {
  const card = $(`#extra-hubs [data-hub="${id}"]`); if (!card) return;
  let st;
  try { st = (await api(`/api/hub/${id}`)).data; } catch (e) { $(".hub-body", card).innerHTML = `<div class="status bad">${esc(e.message)}</div>`; return; }
  $("h3", card).textContent = st.brand;
  const statusLine = st.error ? `<div class="status bad">${esc(st.error)}</div>`
    : st.needs_setup && !st.configured ? `<div class="status">Not connected yet</div>`
    : `<div class="status good">✓ ${st.count} device${st.count === 1 ? "" : "s"} found</div>`;
  const fields = st.fields.map(f => `<div class="field"><label>${esc(f.label)}</label>
      <input data-key="${esc(f.key)}" type="${f.type === "password" ? "password" : f.type === "email" ? "email" : "text"}" value="${esc(f.value)}" placeholder="${f.type === "password" && f.set ? "•••• (saved)" : ""}">
      ${f.help ? `<p class="help" style="margin:6px 0 0">${esc(f.help)}</p>` : ""}</div>`).join("");
  $(".hub-body", card).innerHTML = `${statusLine}<div class="form">${fields}</div>
    <div class="modal-actions">${st.fields.length ? `<button class="btn primary" data-a="save">${st.needs_setup ? "Save & connect" : "Save"}</button>` : ""}
      <button class="btn" data-a="scan">Search again</button>${st.needs_setup && st.configured ? `<button class="btn" data-a="forget">Disconnect</button>` : ""}</div>`;
  const act = async (b, fn) => { b.disabled = true; try { await fn(); } catch (e) { toast(e.message, true); } b.disabled = false; renderHub(id); loadDevices(); };
  $('[data-a="save"]', card)?.addEventListener("click", e => act(e.target, async () => {
    const body = {}; $$("[data-key]", card).forEach(i => body[i.dataset.key] = i.value);
    toast(`Connecting to ${st.brand}…`);
    const n = (await api(`/api/hub/${id}`, { method: "POST", body })).data;
    toast(`${st.brand}: found ${n} device${n === 1 ? "" : "s"}`);
  }));
  $('[data-a="scan"]', card).onclick = e => act(e.target, async () => {
    toast(`Looking for ${st.brand} devices…`);
    const n = (await api(`/api/hub/${id}/scan`, { method: "POST" })).data;
    toast(`${st.brand}: found ${n} device${n === 1 ? "" : "s"}`);
  });
  $('[data-a="forget"]', card)?.addEventListener("click", e => act(e.target, () => api(`/api/hub/${id}`, { method: "DELETE" })));
}

// ------------------------------------------------------------------ phone app (same app, opened from phones on the Wi-Fi)
async function renderPhoneSetup() {
  const box = $("#phone-setup"); if (!box) return;
  let st;
  try { st = (await api("/api/phone")).data; } catch (e) { box.innerHTML = `<div class="status bad">${esc(e.message)}</div>`; return; }
  const restarting = st.wanted !== st.open && !st.env_override;
  box.innerHTML = `<p class="help">Use the display from your phone: the same screens and controls, as an app on your home screen.
      It works on your home Wi-Fi. Anyone on your Wi-Fi can then open it, so keep your Wi-Fi password private.</p>
    <div class="row"><div class="field"><label>Phones on the Wi-Fi</label><select id="ph-on"><option value="0">Off</option><option value="1" ${st.wanted ? "selected" : ""}>On</option></select></div>
      <button class="btn primary" id="ph-save">Save</button></div>
    ${st.open && st.urls.length ? `<div style="display:flex;gap:20px;align-items:center;flex-wrap:wrap;margin-top:16px">
        <div style="background:#fff;padding:10px;border-radius:14px;width:180px;height:180px" class="qr">${st.qr}</div>
        <div><div class="status good">✓ On. Scan the code with your phone's camera, or open:</div>
          ${st.urls.map(u => `<div style="font-size:22px;margin:4px 0">${esc(u)}</div>`).join("")}
          <p class="help" style="margin-top:10px">Then add it to your home screen: on iPhone tap Share → <b>Add to Home Screen</b>; on Android tap ⋮ → <b>Add to Home screen</b> (or Install app).</p></div></div>`
      : st.open ? `<div class="status bad">Phone access is on, but this computer's Wi-Fi address couldn't be found.</div>`
      : restarting ? `<div class="status">Restart needed to apply. <button class="btn sm" id="ph-restart">Restart now</button></div>` : ""}`;
  const svg = $(".qr svg", box); if (svg) { svg.setAttribute("width", "160"); svg.setAttribute("height", "160"); }
  const restart = async () => {
    toast("Restarting…");
    await api("/api/phone/restart", { method: "POST" }).catch(() => {});
    waitForRestart();
  };
  $("#ph-save").onclick = async () => {
    const on = $("#ph-on").value === "1";
    try { await api("/api/config", { method: "PUT", body: { phone_access: on } }); S.cfg.phone_access = on; } catch (e) { return toast(e.message, true); }
    if (on !== st.open && !st.env_override) return restart();
    renderPhoneSetup();
  };
  $("#ph-restart")?.addEventListener("click", restart);
}

let onModalClose = null;
function openModal(html, onClose) {
  if (onModalClose) { const f = onModalClose; onModalClose = null; f(); }
  $("#modal-box").innerHTML = html; $("#modal").classList.remove("hidden"); onModalClose = onClose || null;
  $$('[data-act="close"]', $("#modal")).forEach(b => b.onclick = () => closeModal());
}
function closeModal(silent) {
  $("#modal").classList.add("hidden"); $("#modal-box").innerHTML = ""; hideOsk();
  const f = onModalClose; onModalClose = null; if (f && !silent) f();
}
$("#modal").addEventListener("click", e => { if (e.target.id === "modal") closeModal(); });

// ------------------------------------------------------------------ on-screen keyboard
const OSK_ROWS = [["1", "2", "3", "4", "5", "6", "7", "8", "9", "0", "⌫"], ["q", "w", "e", "r", "t", "y", "u", "i", "o", "p"], ["a", "s", "d", "f", "g", "h", "j", "k", "l", "'"],
  ["⇧", "z", "x", "c", "v", "b", "n", "m", ",", ".", "?"], ["@", "/", ":", "-", " ", "_", ".com", "Done"]];
let oskShift = false, oskTarget = null;
const useOsk = () => window.matchMedia("(any-pointer: coarse) and (min-width: 900px)").matches && localStorage.getItem("osk") !== "off";  // phones use their own keyboard
function buildOsk() {
  const k = $("#osk"); k.innerHTML = "";
  OSK_ROWS.forEach(row => {
    const r = h(`<div class="krow"></div>`);
    row.forEach(key => {
      const label = key === " " ? "space" : (oskShift && key.length === 1 ? key.toUpperCase() : key);
      const b = h(`<button class="${key === " " ? "space" : ["⌫", "⇧", "Done", ".com"].includes(key) ? "wide" : ""} ${key === "⇧" && oskShift ? "on" : ""}">${esc(label)}</button>`);
      b.addEventListener("pointerdown", e => { e.preventDefault(); oskPress(key); });
      r.appendChild(b);
    });
    k.appendChild(r);
  });
}
function oskPress(key) {
  const el = oskTarget; if (!el) return;
  if (key === "Done") { el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); return hideOsk(); }
  if (key === "⇧") { oskShift = !oskShift; return buildOsk(); }
  const canSel = ["text", "search", "url", "password", "tel"].includes(el.type);
  if (key === "⌫") {
    if (canSel && el.selectionStart !== el.selectionEnd) el.setRangeText("", el.selectionStart, el.selectionEnd, "end");
    else if (canSel && el.selectionStart > 0) el.setRangeText("", el.selectionStart - 1, el.selectionStart, "end");
    else if (!canSel) el.value = el.value.slice(0, -1);
  } else {
    const ch = oskShift && key.length === 1 ? key.toUpperCase() : key;
    if (canSel) el.setRangeText(ch, el.selectionStart, el.selectionEnd, "end"); else el.value += ch;
    if (oskShift) { oskShift = false; buildOsk(); }
  }
  el.dispatchEvent(new Event("input", { bubbles: true }));
}
function hideOsk() { $("#osk").classList.add("hidden"); document.body.classList.remove("osk-open"); oskTarget = null; }
document.addEventListener("focusin", e => {
  const el = e.target;
  if (el.tagName === "INPUT" && ["text", "email", "password", "url", "search", "tel"].includes(el.type) && useOsk()) {
    oskTarget = el; oskShift = el.type === "text" && !el.value; buildOsk();
    $("#osk").classList.remove("hidden"); document.body.classList.add("osk-open");
    setTimeout(() => el.scrollIntoView({ block: "center", behavior: "smooth" }), 50);
  }
});
document.addEventListener("pointerdown", e => {
  if (oskTarget && !e.target.closest("#osk") && e.target !== oskTarget && !(e.target.tagName === "INPUT")) hideOsk();
});

// ------------------------------------------------------------------ navigation, clock, night mode
function show(view) {
  if (S.view === "cameras" && view !== "cameras") closeViewer();
  S.view = view;
  document.body.className = document.body.className.replace(/\bv-\w+/g, "").trim() + " v-" + view;
  $$("#nav button").forEach(b => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach(v => v.classList.toggle("active", v.id === "view-" + view));
  hideOsk();
  if (view === "home") loadDevices();
  if (view === "lists") loadLists();
  if (view === "meals") loadMeals();
  if (view === "today") { loadNotes(); loadMeals(); }
  if (view === "cameras") loadCameras();
  if (view === "calendar") { loadEvents(); renderCalendar(); }
  if (view === "setup") renderSetup();
}
$$("#nav button").forEach(b => b.onclick = () => show(b.dataset.view));
$("#cal-prev").onclick = () => { S.calAnchor = S.calMode === "month" ? new Date(S.calAnchor.getFullYear(), S.calAnchor.getMonth() - 1, 1) : addDays(S.calAnchor, -7); renderCalendar(); loadEvents(); };
$("#cal-next").onclick = () => { S.calAnchor = S.calMode === "month" ? new Date(S.calAnchor.getFullYear(), S.calAnchor.getMonth() + 1, 1) : addDays(S.calAnchor, 7); renderCalendar(); loadEvents(); };
$("#cal-today").onclick = () => { S.calAnchor = new Date(); renderCalendar(); loadEvents(); };
$("#cal-add").onclick = () => editEvent(null, S.calMode === "week" || S.calAnchor.getMonth() === new Date().getMonth() ? new Date() : S.calAnchor);
$$("#cal-mode button").forEach(b => b.onclick = () => { S.calMode = b.dataset.mode; $$("#cal-mode button").forEach(x => x.classList.toggle("on", x === b)); renderCalendar(); loadEvents(); });
$$("#cam-mode button").forEach(b => b.onclick = () => { S.camMode = b.dataset.mode; $$("#cam-mode button").forEach(x => x.classList.toggle("on", x === b)); $("#cam-systems").innerHTML = ""; loadCameras(); });
$("#home-refresh").onclick = loadDevices;

// swipe left/right on the calendar
(() => {
  let x0 = null;
  $("#cal-body").addEventListener("pointerdown", e => x0 = e.clientX);
  $("#cal-body").addEventListener("pointerup", e => { if (x0 !== null && Math.abs(e.clientX - x0) > 90) $(e.clientX < x0 ? "#cal-next" : "#cal-prev").click(); x0 = null; });
})();

function tick() {
  const now = new Date();
  $("#time").textContent = clockTime(now);
  $("#date").textContent = now.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
  const ampm = S.cfg?.clock_24h ? "" : `<small>${now.getHours() < 12 ? "AM" : "PM"}</small>`;
  $("#big-time").innerHTML = clockTime(now) + ampm;
  $("#big-date").textContent = $("#date").textContent;
  const hr = now.getHours();
  $("#greet").textContent = hr < 5 ? "Good night" : hr < 12 ? "Good morning" : hr < 17 ? "Good afternoon" : "Good evening";
  paintSky(now); tickTimers(); tickFrame();
  // night dimming
  const n = S.cfg?.night;
  const night = $("#night");
  if (n && n.brightness < 1 && n.start && n.end) {
    const mins = now.getHours() * 60 + now.getMinutes();
    const toM = t => +t.slice(0, 2) * 60 + +t.slice(3, 5);
    const a = toM(n.start), b = toM(n.end);
    const inNight = a < b ? mins >= a && mins < b : mins >= a || mins < b;
    const dim = inNight && Date.now() > S.wakeUntil;
    night.classList.toggle("hidden", !dim);
    night.style.opacity = String(1 - n.brightness);
    night.style.pointerEvents = dim ? "auto" : "none";
  } else night.classList.add("hidden");
  // go back to Today after 3 idle minutes
  if (Date.now() - S.lastTouch > 3 * 60e3 && $("#frame").classList.contains("hidden") && (S.view !== "today" || !$("#modal").classList.contains("hidden") || !$("#viewer").classList.contains("hidden"))) {
    closeModal(); closeViewer(); show("today"); S.pin = null;
  }
}
document.addEventListener("pointerdown", () => { S.lastTouch = Date.now(); }, true);
$("#night").addEventListener("pointerdown", e => { e.stopPropagation(); e.preventDefault(); S.wakeUntil = Date.now() + 2 * 60e3; tick(); });

// ------------------------------------------------------------------ start
// If the server updated itself overnight, reload so the screen runs the new version too.
async function watchVersion() {
  let first = null;
  setInterval(async () => {
    try {
      const v = (await (await fetch("/api/update/status", { cache: "no-store" })).json()).data.installed;
      if (first === null) first = v; else if (v && v !== first) location.reload();
    } catch (_) { /* server restarting */ }
  }, 60e3);
}

async function boot() {
  try { S.cfg = (await api("/api/config")).data; }
  catch (e) { document.body.innerHTML = `<div style="padding:40px;font-size:22px">Can't reach the display server. It may still be starting… (${esc(e.message)})</div>`; setTimeout(() => location.reload(), 5000); return; }
  document.title = S.cfg.home_name;
  applyIcons(); document.body.classList.add("v-today"); loadInteg();
  renderPeopleFilter(); tick(); setInterval(tick, 1000);
  loadTimers(); setInterval(loadTimers, 10e3);
  loadMeals(); loadNotes(); loadPhotos(); loadLists();
  setInterval(() => { loadNotes(); loadMeals(); if (S.view !== "lists") loadLists(); }, 60e3);
  loadEvents(true); loadWeather(); loadDevices();
  setInterval(() => loadEvents(true), 5 * 60e3);
  setInterval(loadWeather, 15 * 60e3);
  setInterval(() => { if (S.view === "home" || S.view === "today") loadDevices(); }, 15e3);
  setInterval(() => { if (startOfDay(new Date()).getTime() !== boot.day) { boot.day = startOfDay(new Date()).getTime(); renderToday(); renderCalendar(); } }, 60e3);
  boot.day = startOfDay(new Date()).getTime();
  startVoice();
  watchVersion();
  const start = location.hash.slice(1);
  if (["calendar", "lists", "meals", "home", "cameras", "setup"].includes(start)) show(start);
}
boot();
