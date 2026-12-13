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
  const row = h(`<div class="ev" style="--c:${esc(p.color)}"><div class="bar"></div><div class="when">${esc(when)}</div>
    <div><div class="what">${esc(ev.title)}</div><div class="who">${esc(p.name)}${ev.location ? " · " + esc(ev.location) : ""}</div></div></div>`);
  row.onclick = () => showEvent(ev);
  return row;
}

function renderToday() {
  if (!S.cfg) return;
  const box = $("#today-agenda"); box.innerHTML = "<h3>Coming up</h3>";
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
  const add = h(`<button class="btn primary" style="margin-top:12px">+ Add event</button>`);
  add.onclick = () => editEvent(null, new Date()); box.appendChild(add);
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
async function loadWeather() {
  try { S.weather = (await api("/api/weather")).data; } catch (_) { S.weather = null; }
  renderWeather();
}
function renderWeather() {
  const w = S.weather, now = $("#now-weather"), fc = $("#forecast");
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
const ICON = { room: "🏠", light: "💡", plug: "🔌", fan: "🌀" };
async function loadDevices() {
  try {
    const r = await api("/api/devices"); S.devices = r.data; S.deviceErrors = r.errors || {};
  } catch (e) { S.deviceErrors = { general: e.message }; }
  renderDevices();
}
function tile(d) {
  const t = h(`<div class="tile ${d.on ? "on" : ""} ${d.available ? "" : "off-line"}">
    <div class="top"><span class="ti">${ICON[d.kind] || "🔌"}</span><div><div class="nm">${esc(d.name)}</div>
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
  if (!S.cfg.hue.paired) notes.appendChild(h(`<div class="note">Hue isn't connected yet. Pair the Hue Bridge in Setup.</div>`));
  const box = $("#home-tiles"); box.innerHTML = "";
  const groups = [["Rooms", d => d.kind === "room"], ["Hue lights", d => d.brand === "Hue" && d.kind === "light"],
    ["Hubspace", d => d.brand === "Hubspace"], ["Kasa", d => d.brand === "Kasa"]];
  for (const [label, test] of groups) {
    const list = S.devices.filter(test); if (!list.length) continue;
    const g = h(`<div class="group"><h3>${label}</h3><div class="tiles"></div></div>`);
    list.forEach(d => $(".tiles", g).appendChild(tile(d))); box.appendChild(g);
  }
  if (!S.devices.length) box.appendChild(h(`<div class="empty">No devices found yet. Kasa plugs are found automatically on your Wi-Fi; Hue and Hubspace are connected in Setup.</div>`));
  const quick = $("#quick-devices .tiles"); quick.innerHTML = "";
  const q = S.devices.filter(d => d.kind === "room").concat(S.devices.filter(d => d.brand !== "Hue")).slice(0, 6);
  q.forEach(d => { const t = tile(d); $("input", t)?.remove(); quick.appendChild(t); });
  if (!q.length) quick.appendChild(h(`<div class="empty">Your rooms and plugs will show here.</div>`));
}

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
function requirePin() {
  if (!S.cfg.has_pin || (S.pin && Date.now() - S.pinAt < 5 * 60e3)) return Promise.resolve(true);
  return new Promise(resolve => {
    let entry = "";
    openModal(`<h2 style="text-align:center">Enter PIN</h2><div class="pindots" id="pindots"></div>
      <div class="pinpad">${[1, 2, 3, 4, 5, 6, 7, 8, 9, "⌫", 0, "✓"].map(k => `<button data-k="${k}">${k}</button>`).join("")}</div>
      <div class="modal-actions"><div class="grow"></div><button class="btn" data-act="close">Cancel</button></div>`, () => resolve(false));
    const dots = $("#pindots");
    $$(".pinpad button").forEach(b => b.onclick = async () => {
      const k = b.dataset.k;
      if (k === "⌫") entry = entry.slice(0, -1);
      else if (k === "✓") {
        S.pin = entry; S.pinAt = Date.now();
        try { await api("/api/pin/check", { method: "POST" }); closeModal(true); resolve(true); }
        catch (_) { S.pin = null; entry = ""; toast("Wrong PIN", true); }
      } else if (entry.length < 8) entry += k;
      dots.textContent = "•".repeat(entry.length);
    });
  });
}

// ------------------------------------------------------------------ setup
async function renderSetup() {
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
    <div class="row"><div class="field"><label>PIN for Setup and arming cameras (blank = no PIN)</label><input id="s-pin" type="password" inputmode="numeric" placeholder="${cfg.has_pin ? "•••• (unchanged)" : "No PIN"}"></div>
      ${cfg.has_pin ? `<button class="btn" id="s-nopin">Remove PIN</button>` : ""}</div>
  </div><div class="modal-actions"><button class="btn primary" id="s-save">Save</button></div></div>

  <div class="card setup-card"><h3>Philips Hue</h3>
    <div class="status ${cfg.hue.paired ? "good" : ""}">${cfg.hue.paired ? `Connected to the bridge at ${esc(cfg.hue.bridge_ip)}` : "Not connected"}</div>
    ${cfg.hue.paired ? `<button class="btn" id="hue-forget">Disconnect</button>` : `
      <p class="help">Press the round button on top of the Hue Bridge, then tap Pair within 30 seconds.</p>
      <div class="row"><div class="field"><label>Bridge IP address</label><input id="hue-ip" type="text" placeholder="Tap Find, or type e.g. 192.168.1.20"></div>
      <button class="btn" id="hue-find">Find</button><button class="btn primary" id="hue-pair">Pair</button></div>`}
  </div>

  <div class="card setup-card"><h3>Kasa</h3>
    <p class="help">Kasa plugs on your Wi-Fi are found automatically. Newer models also need your TP-Link / Kasa app sign-in.</p>
    <div class="row"><div class="field"><label>Kasa app email</label><input id="kasa-user" type="email" value="${esc(cfg.kasa.username)}"></div>
      <div class="field"><label>Kasa app password</label><input id="kasa-pass" type="password" placeholder="${cfg.kasa.has_password ? "•••• (saved)" : ""}"></div></div>
    <div class="modal-actions"><button class="btn primary" id="kasa-save">Save &amp; search again</button></div>
  </div>

  <div class="card setup-card"><h3>Hubspace</h3><div id="hubspace-setup"></div></div>

  <div class="card setup-card"><h3>Blink</h3><div id="blink-setup"></div></div>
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
    const pin = $("#s-pin").value.trim();
    if (pin && !("pin" in extra)) body.pin = pin;
    try {
      S.cfg = (await api("/api/config", { method: "PUT", body })).data;
      if (body.pin !== undefined) { S.pin = body.pin || null; S.pinAt = Date.now(); }
      toast("Saved"); renderPeopleFilter(); loadEvents(true); loadWeather(); renderSetup();
    } catch (e) { toast(e.message, true); }
  };
  $("#s-save").onclick = () => save();
  $("#add-person").insertAdjacentElement("afterend", h(`<button class="btn primary" style="margin-left:10px">Save people</button>`)).onclick = () => save();
  $("#s-nopin")?.addEventListener("click", () => save({ pin: "" }));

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
  renderBlinkSetup();
  renderHubspaceSetup();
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

// ------------------------------------------------------------------ modal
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
const useOsk = () => window.matchMedia("(any-pointer: coarse)").matches && localStorage.getItem("osk") !== "off";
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
  if (key === "Done") return hideOsk();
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
  $$("#nav button").forEach(b => b.classList.toggle("active", b.dataset.view === view));
  $$(".view").forEach(v => v.classList.toggle("active", v.id === "view-" + view));
  hideOsk();
  if (view === "home") loadDevices();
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
  if (Date.now() - S.lastTouch > 3 * 60e3 && (S.view !== "today" || !$("#modal").classList.contains("hidden") || !$("#viewer").classList.contains("hidden"))) {
    closeModal(); closeViewer(); show("today"); S.pin = null;
  }
}
document.addEventListener("pointerdown", () => { S.lastTouch = Date.now(); }, true);
$("#night").addEventListener("pointerdown", e => { e.stopPropagation(); e.preventDefault(); S.wakeUntil = Date.now() + 2 * 60e3; tick(); });

// ------------------------------------------------------------------ start
async function boot() {
  try { S.cfg = (await api("/api/config")).data; }
  catch (e) { document.body.innerHTML = `<div style="padding:40px;font-size:22px">Can't reach the display server. It may still be starting… (${esc(e.message)})</div>`; setTimeout(() => location.reload(), 5000); return; }
  document.title = S.cfg.home_name;
  renderPeopleFilter(); tick(); setInterval(tick, 1000);
  loadEvents(true); loadWeather(); loadDevices();
  setInterval(() => loadEvents(true), 5 * 60e3);
  setInterval(loadWeather, 15 * 60e3);
  setInterval(() => { if (S.view === "home" || S.view === "today") loadDevices(); }, 15e3);
  setInterval(() => { if (startOfDay(new Date()).getTime() !== boot.day) { boot.day = startOfDay(new Date()).getTime(); renderToday(); renderCalendar(); } }, 60e3);
  boot.day = startOfDay(new Date()).getTime();
  const start = location.hash.slice(1);
  if (["calendar", "home", "cameras", "setup"].includes(start)) show(start);
}
boot();
