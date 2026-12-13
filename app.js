// Qo'qonim — Qo'qon GAI xaritasi (Leaflet + OpenStreetMap, bepul, API keysiz)
const KOKAND = [40.5286, 70.9428];
const STORAGE_KEY = "qoqonim_reports_v1";
const SETTINGS_KEY = "qoqonim_settings_v1";
let appSettings = {};
try { appSettings = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}"); } catch (_) {}
function saveSettings(patch) {
  Object.assign(appSettings, patch);
  try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(appSettings)); } catch (_) {}
}

const TYPES = {
  post:   { label:"GAI post",        cls:"blue"  },
  patrol: { label:"Patrul",          cls:"amber" },
  radar:  { label:"Radar / kamera",  cls:"red"   },
  check:  { label:"Tekshiruv",       cls:"violet"},
};

// ---------- Ma'lumotlar ----------
function loadReports() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) {
      const loaded = JSON.parse(saved);
      // Boshlang'ich (seed) xabarlar 6 soatdan eski bo'lsa vaqtini yangilaymiz (demo jonli bo'lsin)
      const bootNow = Date.now();
      const seedById = {};
      (window.SEED_REPORTS || []).forEach(s => { seedById[s.id] = s; });
      loaded.forEach(r => {
        const s = seedById[r.id];
        if (s && bootNow - r.time > 6 * 3600 * 1000) r.time = bootNow - (bootNow - s.time);
      });
      return loaded;
    }
  } catch (_) {}
  return JSON.parse(JSON.stringify(window.SEED_REPORTS || []));
}
function saveReports() {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(reports)); } catch (_) {}
}
let reports = loadReports();
let activeFilter = "all";
let listQuery = "";
let pendingLatLng = null;
let adding = false;
// Realtime (Rust backend) holati
let serverOnline = false, ws = null, wsAttempts = 0, lastWsMsg = 0, wsHeartbeatTimer = null, healthRetryTimer = null, syncingOutbox = false;
function genId(prefix) {
  try { return prefix + crypto.randomUUID(); } catch (_) { return prefix + Date.now() + "-" + Math.random().toString(36).slice(2, 10); }
}
let deviceToken = null, clientId = null, outbox = [];
try {
  deviceToken = localStorage.getItem("qoqonim_device_token");
  if (!deviceToken) { deviceToken = genId("tok-"); localStorage.setItem("qoqonim_device_token", deviceToken); }
  clientId = localStorage.getItem("qoqonim_client_id");
  if (!clientId) { clientId = genId("c-"); localStorage.setItem("qoqonim_client_id", clientId); }
  outbox = JSON.parse(localStorage.getItem("qoqonim_outbox_v1") || "[]");
} catch (_) {}
function saveOutbox() { try { localStorage.setItem("qoqonim_outbox_v1", JSON.stringify(outbox)); } catch (_) {} }
const API_BASE = (typeof window !== "undefined" && window.QOQONIM_API_BASE) || "";
function apiUrl(p) { return API_BASE + p; }
function wsUrl() {
  const base = API_BASE ? new URL(API_BASE) : null;
  const proto = base ? (base.protocol === "https:" ? "wss:" : "ws:") : (location.protocol === "https:" ? "wss:" : "ws:");
  const host = base ? base.host : location.host;
  return `${proto}//${host}/ws?clientId=${encodeURIComponent(clientId)}&ownerToken=${encodeURIComponent(deviceToken)}`;
}
function queueOp(op) { outbox.push(op); saveOutbox(); }

// ---------- Xarita ----------
const _sp = new URLSearchParams(location.search);
const _lat = parseFloat(_sp.get("lat")), _lng = parseFloat(_sp.get("lng")), _z = parseInt(_sp.get("z"), 10);
const INIT_CENTER = (Number.isFinite(_lat) && Number.isFinite(_lng) && Math.abs(_lat) <= 85 && Math.abs(_lng) <= 180) ? [_lat, _lng] : KOKAND;
const INIT_ZOOM = Number.isFinite(_z) ? Math.min(19, Math.max(3, _z)) : 13;
const map = L.map("map", { zoomControl: true, attributionControl: false }).setView(INIT_CENTER, INIT_ZOOM);

// Faqat API kalit talab qilmaydigan bepul plitkalar ishlatiladi.
// DIQQAT: CARTO (basemaps.cartocdn.com) kalit so'ragani uchun ishlatilmaydi.
const lightMap = L.tileLayer("https://maps.wikimedia.org/osm-intl/{z}/{x}/{y}.png", {
  maxZoom: 18, detectRetina: true,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> · <a href="https://maps.wikimedia.org/">Wikimedia</a>',
});
const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
  maxZoom: 19, detectRetina: true, attribution: "&copy; OpenStreetMap contributors",
});
const satellite = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
  maxZoom: 19, detectRetina: true, attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
});
const satelliteLabels = L.layerGroup([
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, attribution: "&copy; Esri" }),
  L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, attribution: "&copy; Esri" }),
]);
const topo = L.tileLayer("https://a.tile.opentopomap.org/{z}/{x}/{y}.png", {
  maxZoom: 17, detectRetina: true, attribution: "&copy; OpenStreetMap contributors, SRTM / OpenTopoMap",
});
lightMap.addTo(map);
L.control.layers(
  { "Yorug‘ xarita": lightMap, "Ko‘cha (OSM)": osm, "Sun’iy yo‘ldosh": satellite, "Topografik": topo },
  null, { position: "topleft" }
).addTo(map);
map.on("baselayerchange", e => {
  saveSettings({ basemap: e.name });
  syncNightTiles();
  if (e.name === "Sun’iy yo‘ldosh") satelliteLabels.addTo(map);
  else if (map.hasLayer(satelliteLabels)) map.removeLayer(satelliteLabels);
});
{ // Saqlangan basemapni tiklash
  const byName = { "Yorug‘ xarita": lightMap, "Ko‘cha (OSM)": osm, "Sun’iy yo‘ldosh": satellite, "Topografik": topo };
  const savedLayer = byName[appSettings.basemap];
  if (savedLayer && savedLayer !== lightMap) {
    map.removeLayer(lightMap); savedLayer.addTo(map);
    if (savedLayer === satellite) satelliteLabels.addTo(map);
  }
}

// Qo'qon hududi (taxminiy) va shahar nomi
L.rectangle([[40.47, 70.86], [40.59, 71.04]],
  { color:"#1e4ed8", weight:2, opacity:.35, dashArray:"8 8", fillColor:"#1e4ed8", fillOpacity:.03 }).addTo(map);

// Markerlar klasteri: yaqin belgilar bitta doira bo'lib ko'rinadi (plugin yuklanmasa — oddiy qatlam)
// 3D xarita holati (MapLibre)
let map3d = null, mode3d = false, map3dMarkers = {}, map3dUserMarker = null, map3dUserEl = null;
const markerLayer = (L.markerClusterGroup
  ? L.markerClusterGroup({ maxClusterRadius: 52, showCoverageOnHover: false, zoomToBoundsOnClick: true, spiderfyOnMaxZoom: true, spiderLegPolylineOptions: { weight: 2, color: "#1e4ed8" } })
  : L.layerGroup()).addTo(map);
let markersById = {};

const GLYPHS = {
  // GAI post: oltin qalqon, yulduz, "GAI" lentasi, rivetlar
  post: `
    <path d="M22 7 L32 10.6 V18.2 C32 25.2 28 29.6 22 31.8 C16 29.6 12 25.2 12 18.2 V10.6 Z" fill="#1d4ed8" stroke="#f59e0b" stroke-width="2"/>
    <path d="M22 10.4 L29.4 13 V18.2 C29.4 23 26.8 26.4 22 28.4 C17.2 26.4 14.6 23 14.6 18.2 V13 Z" fill="none" stroke="#ffffff" stroke-opacity=".6" stroke-width="1"/>
    <polygon points="22,14.2 23.4,16.9 26.4,17.3 24.2,19.3 24.7,22.3 22,20.8 19.3,22.3 19.8,19.3 17.6,17.3 20.6,16.9" fill="#fde68a"/>
    <rect x="16.4" y="23.6" width="11.2" height="4.4" rx="2.2" fill="#fbbf24"/>
    <text x="22" y="27.1" text-anchor="middle" font-family="Arial, sans-serif" font-size="4.4" font-weight="700" fill="#451a03" letter-spacing="0.6">GAI</text>
    <circle cx="15.2" cy="12.2" r="0.9" fill="#fde68a"/><circle cx="28.8" cy="12.2" r="0.9" fill="#fde68a"/>`,
  // Patrul mashinasi: old ko'rinish, miltillovchi chiroq nuri, faralar, g'ildirak disklari
  patrol: `
    <circle cx="18.5" cy="10.5" r="4.5" fill="#ef4444" opacity=".35"/>
    <circle cx="25.5" cy="10.5" r="4.5" fill="#3b82f6" opacity=".35"/>
    <rect x="6.5" y="25" width="5" height="6.5" rx="1.8" fill="#111827"/>
    <rect x="32.5" y="25" width="5" height="6.5" rx="1.8" fill="#111827"/>
    <circle cx="9" cy="28.3" r="1.7" fill="#9ca3af"/><circle cx="9" cy="28.3" r=".8" fill="#374151"/>
    <circle cx="35" cy="28.3" r="1.7" fill="#9ca3af"/><circle cx="35" cy="28.3" r=".8" fill="#374151"/>
    <path d="M10.5 21 L14.2 12.8 Q15 11 17 11 H27 Q29 11 29.8 12.8 L33.5 21 Z" fill="#0f2a52"/>
    <path d="M13 19.8 L15.8 14 H28.2 L31 19.8 Z" fill="#7dd3fc"/>
    <path d="M22 14 V19.8" stroke="#0f2a52" stroke-width="1.6"/>
    <path d="M24.8 19.4 L27.2 16.2" stroke="#0f2a52" stroke-width=".9" stroke-linecap="round"/>
    <rect x="9.6" y="16.4" width="2.4" height="3" rx="1" fill="#0f2a52"/>
    <rect x="32" y="16.4" width="2.4" height="3" rx="1" fill="#0f2a52"/>
    <rect x="15.8" y="8.6" width="12.4" height="3.8" rx="1.9" fill="#111827"/>
    <rect x="16.5" y="9.3" width="5.2" height="2.4" rx="1.2" fill="#ef4444"/>
    <rect x="22.3" y="9.3" width="5.2" height="2.4" rx="1.2" fill="#3b82f6"/>
    <rect x="4.8" y="20.5" width="34.4" height="10" rx="3.2" fill="#f8fafc" stroke="#334155" stroke-width="1"/>
    <path d="M4.8 24.8 H39.2" stroke="#2563eb" stroke-width="1.6"/>
    <circle cx="9.8" cy="26.9" r="2" fill="#fde68a" stroke="#b45309" stroke-width=".6"/><circle cx="9.8" cy="26.9" r=".9" fill="#fff7ed"/>
    <circle cx="34.2" cy="26.9" r="2" fill="#fde68a" stroke="#b45309" stroke-width=".6"/><circle cx="34.2" cy="26.9" r=".9" fill="#fff7ed"/>
    <rect x="18.8" y="25.9" width="6.4" height="2.6" rx="1.2" fill="#334155"/>
    <rect x="20.2" y="28.9" width="3.6" height="1.9" rx=".5" fill="#ffffff" stroke="#94a3b8" stroke-width=".5"/>
    <rect x="5.5" y="29.9" width="33" height="1.8" rx=".9" fill="#cbd5e1"/>`,
  // Radar/kamera: katta korpus, linza akslari, sensor, LED, to'lqinlar
  radar: `
    <rect x="17.5" y="31" width="9" height="2" rx="1" fill="#475569"/>
    <rect x="20.6" y="22" width="2.8" height="10" fill="#64748b"/>
    <path d="M8.5 13.8 L13.2 9.6 H27.4 L32 13.8 Z" fill="#94a3b8"/>
    <rect x="9.8" y="13" width="21.5" height="12.5" rx="2.8" fill="#e2e8f0" stroke="#334155" stroke-width="1.1"/>
    <rect x="11" y="14.2" width="19" height="1.6" rx=".8" fill="#ffffff" opacity=".7"/>
    <circle cx="17.5" cy="19.3" r="5.4" fill="#0f172a"/>
    <circle cx="17.5" cy="19.3" r="4.1" fill="#1e3a8a"/>
    <circle cx="17.5" cy="19.3" r="2.6" fill="#0284c7"/>
    <circle cx="17.5" cy="19.3" r="1.4" fill="#7dd3fc"/>
    <circle cx="15.8" cy="17.4" r="1.1" fill="#ffffff" opacity=".95"/>
    <circle cx="19.4" cy="20.9" r=".6" fill="#ffffff" opacity=".7"/>
    <rect x="24.8" y="16" width="3.8" height="3.4" rx="1" fill="#f59e0b" stroke="#92400e" stroke-width=".6"/>
    <rect x="24.5" y="21.6" width="4" height=".9" rx=".45" fill="#94a3b8"/>
    <circle cx="29.4" cy="23.1" r="1.2" fill="#ef4444"/>
    <path d="M34 13.5 Q38 19.3 34 25.1" fill="none" stroke="#ffffff" stroke-width="2.6" stroke-linecap="round"/>
    <path d="M36.8 10.8 Q42 19.3 36.8 27.8" fill="none" stroke="#ffffff" stroke-opacity=".75" stroke-width="2.4" stroke-linecap="round"/>`,
  // Tekshiruv: jodugar tayoqchali xodim — kaska, pogonlar, hi-vis jilet, yuz
  check: `
    <polygon points="34,17.5 40.5,9.5 42.3,11.2 35.8,19.1" fill="#f8fafc" stroke="#64748b" stroke-width=".6"/>
    <polygon points="36.2,15.2 37.9,13.4 39.2,14.7 37.5,16.5" fill="#ef4444"/>
    <polygon points="38,13.1 39.7,11.3 41,12.6 39.3,14.4" fill="#ef4444"/>
    <path d="M27.6 20 L33 13.8 L35 15.6 L29.9 22.4 Z" fill="#1d4ed8"/>
    <circle cx="34.2" cy="15" r="1.9" fill="#f2c79b" stroke="#b07a45" stroke-width=".5"/>
    <path d="M16.4 20.4 L12.8 26.6 L15 28.2 L18 22.4 Z" fill="#1d4ed8"/>
    <circle cx="22" cy="13.6" r="5.3" fill="#f2c79b" stroke="#b07a45" stroke-width=".6"/>
    <circle cx="20.4" cy="14.2" r=".5" fill="#1f2937"/>
    <circle cx="23.6" cy="14.2" r=".5" fill="#1f2937"/>
    <path d="M20.8 16.2 Q22 17.2 23.2 16.2" fill="none" stroke="#92400e" stroke-width=".7" stroke-linecap="round"/>
    <path d="M16.6 12.8 Q22 7.6 27.4 12.8 L27.4 14.6 H16.6 Z" fill="#0f2a52"/>
    <circle cx="22" cy="11.4" r="1.25" fill="#fbbf24" stroke="#92400e" stroke-width=".4"/>
    <path d="M16.4 15.8 H27.6 L29.2 17.6 H18 Z" fill="#0b1e3a"/>
    <path d="M16.8 19.2 L19.8 18.4 L20.2 20 L17.2 20.8 Z" fill="#f59e0b" stroke="#92400e" stroke-width=".4"/>
    <path d="M27.2 19.2 L24.2 18.4 L23.8 20 L26.8 20.8 Z" fill="#f59e0b" stroke="#92400e" stroke-width=".4"/>
    <path d="M15 30.5 L16.4 19.8 Q22 17.8 27.6 19.8 L29 30.5 Z" fill="#a3e635" stroke="#3f6212" stroke-width=".8"/>
    <path d="M20 18.6 H24 L22 21 Z" fill="#1d4ed8"/>
    <path d="M16.1 23.4 H27.9" stroke="#f8fafc" stroke-width="2"/>
    <path d="M15.8 27.2 H28.2" stroke="#f8fafc" stroke-width="2"/>
    <path d="M22 20.8 V30.5" stroke="#3f6212" stroke-width=".9"/>`,
};
const PIN_COLORS = {
  post: ["#60a5fa", "#1e3a8a"],
  patrol: ["#fbbf24", "#d97706"],
  radar: ["#f87171", "#b91c1c"],
  check: ["#a78bfa", "#6d28d9"],
};
function pinSVG(type) {
  const c = PIN_COLORS[type] || PIN_COLORS.post;
  const gid = "pin-" + type, sid = "shine-" + type;
  return `<svg viewBox="0 0 44 52" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <defs>
      <linearGradient id="${gid}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${c[0]}"/><stop offset="1" stop-color="${c[1]}"/></linearGradient>
      <radialGradient id="${sid}" cx="0.35" cy="0.22" r="0.85"><stop offset="0" stop-color="#ffffff" stop-opacity=".5"/><stop offset=".55" stop-color="#ffffff" stop-opacity="0"/></radialGradient>
      <filter id="sh-${type}" x="-40%" y="-40%" width="180%" height="180%"><feDropShadow dx="0" dy="1" stdDeviation="0.8" flood-opacity="0.35"/></filter>
    </defs>
    <path d="M22 2C11 2 4 10 4 19.5 4 32 22 51 22 51S40 32 40 19.5C40 10 33 2 22 2Z" fill="url(#${gid})" stroke="#ffffff" stroke-width="2"/>
    <path d="M22 2C11 2 4 10 4 19.5 4 32 22 51 22 51S40 32 40 19.5C40 10 33 2 22 2Z" fill="url(#${sid})"/>
    <circle cx="22" cy="19" r="13" fill="#ffffff" fill-opacity=".96" stroke="#00000022" stroke-width="1"/>
    <g filter="url(#sh-${type})">${GLYPHS[type] || GLYPHS.post}</g>
  </svg>`;
}

function makeIcon(r) {
  const type = r.type, active = isActive(r);
  return L.divIcon({
    className: "", iconSize: [44, 52], iconAnchor: [22, 51], popupAnchor: [0, -48],
    html: `<div class="gai-pin-wrap${active ? " is-active" : " is-old"}"><div class="gai-marker">${pinSVG(type)}</div></div>`,
  });
}

function timeAgo(ts) {
  const d = Date.now() - ts;
  const min = Math.floor(d / 60000);
  if (min < 1) return "hozir";
  if (min < 60) return min + " daqiqa oldin";
  const h = Math.floor(min / 60);
  if (h < 24) return h + " soat oldin";
  return Math.floor(h / 24) + " kun oldin";
}
const isActive = r => (Date.now() - r.time) < 3 * 3600 * 1000;
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[c]));

function popupHtml(r) {
  const t = TYPES[r.type];
  return `<div>
    <div class="popup-type" style="color:${r.type==="patrol"?"#b45309":"#1e4ed8"}">${t.label}${isActive(r) ? ' · <span style="color:#15803d">HOZIR FAOL</span>' : ''}</div>
    <strong style="font-size:15px">${esc(r.title)}</strong>
    ${r.note ? `<p class="popup-note">${esc(r.note)}</p>` : ""}
    <p class="popup-note">${timeAgo(r.time)} · ${r.confirms} kishi tasdiqlagan</p>
    <div class="popup-actions">
      <button class="btn-bypass-popup" data-bypass="${r.id}">Aylanib o‘tish</button>
      <button class="btn-confirm" data-confirm="${r.id}">Hozir ham shu yerda</button>
      <a class="btn-route" target="_blank" rel="noopener" href="https://www.openstreetmap.org/directions?to=${r.lat}%2C${r.lng}">Yo‘l olish</a>
      ${r.mine ? `<button class="btn-delete" data-delete="${r.id}">O‘chirish</button>` : ""}
    </div>
  </div>`;
}

function visibleReports() {
  return reports
    .filter(r => activeFilter === "all" || r.type === activeFilter)
    .filter(r => !listQuery || (r.title + " " + (r.note || "")).toLowerCase().includes(listQuery))
    .sort((a, b) => b.time - a.time);
}

function renderMarkers() {
  markerLayer.clearLayers();
  markersById = {};
  visibleReports().forEach(r => {
    const m = L.marker([r.lat, r.lng], { icon: makeIcon(r) }).bindPopup(popupHtml(r));
    markersById[r.id] = m;
    m.addTo(markerLayer);
  });
  if (map3d) renderMarkers3D();
}

function renderList() {
  const list = document.getElementById("placeList");
  const items = visibleReports();
  list.innerHTML = items.map(r => {
    const t = TYPES[r.type];
    return `<li class="place-item" data-id="${r.id}">
      <div class="row"><h3>${esc(r.title)}</h3><span class="badge ${t.cls}">${t.label}</span></div>
      ${r.note ? `<p>${esc(r.note)}</p>` : ""}
      <div class="meta">
        <span class="${isActive(r) ? "active-now" : ""}">${isActive(r) ? "● " : ""}${timeAgo(r.time)}</span>
        <span>${r.confirms} tasdiq</span>
        <span>Qo‘qon</span>
      </div>
    </li>`;
  }).join("");
  document.getElementById("emptyList").classList.toggle("hidden", items.length > 0);
  document.getElementById("listTitle").textContent = `Xaritadagi joylar (${items.length})`;

  document.getElementById("statTotal").textContent = reports.length;
  document.getElementById("statActive").textContent = reports.filter(isActive).length;
  document.getElementById("statRadar").textContent = reports.filter(r => r.type === "radar").length;
}

// ---------- Realtime: Rust backend bilan sinxronlash (WebSocket + REST) ----------
function updateConnStatus(clients) {
  const el = document.getElementById("connPill");
  if (!el) return;
  if (serverOnline) {
    el.textContent = `● Jonli aloqa ulangan${clients != null ? ` (${clients} kishi)` : ""}`;
    el.classList.add("on");
  } else {
    el.textContent = `● Aloqa yo‘q — qayta ulanmoqda${wsAttempts ? ` (urinish ${wsAttempts})` : ""}…`;
    el.classList.remove("on");
  }
}
function serverReportToLocal(r) {
  return {
    id: r.id, clientId: r.clientId || null, type: r.type, title: r.title, note: r.note || "",
    lat: r.lat, lng: r.lng, time: r.updatedAt, createdAt: r.createdAt,
    confirms: r.confirms, mine: !!r.mine,
  };
}
let renderScheduled = false;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => { renderScheduled = false; renderMarkers(); renderList(); });
}
function upsertServerReport(sr, replaceTempId) {
  const local = serverReportToLocal(sr);
  let idx = replaceTempId ? reports.findIndex(r => r.id === replaceTempId) : -1;
  if (idx < 0) idx = reports.findIndex(r => r.id === local.id);
  if (idx < 0 && local.clientId) idx = reports.findIndex(r => r.clientId === local.clientId);
  if (idx >= 0) {
    const wasMine = reports[idx].mine;
    reports[idx] = { ...local, mine: local.mine || wasMine };
  } else reports.unshift(local);
}
async function apiFetch(path, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  if (deviceToken) headers["X-Owner-Token"] = deviceToken;
  return fetch(path, { ...opts, headers });
}
async function syncOutbox() {
  if (syncingOutbox || !serverOnline) return;
  syncingOutbox = true;
  try {
    reports.filter(r => r.mine && String(r.id).startsWith("u")).forEach(r => {
      if (!outbox.some(o => o.op === "create" && o.clientId === r.id)) outbox.push({ op: "create", clientId: r.id });
    });
    saveOutbox();
    while (outbox.length) {
      const op = outbox[0];
      let res;
      if (op.op === "create") {
        const local = reports.find(r => r.id === op.clientId);
        if (!local) { outbox.shift(); saveOutbox(); continue; }
        res = await apiFetch(apiUrl("/api/reports"), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: local.id, type: local.type, title: local.title, note: local.note || "", lat: local.lat, lng: local.lng, confirms: local.confirms, ownerToken: deviceToken }),
        });
        if (!res.ok) break;
        const sr = await res.json();
        const oldId = local.id;
        upsertServerReport(sr, oldId);
        outbox.forEach(o => { if (o.id === oldId) o.id = sr.id; });
      } else if (op.op === "poi_create") {
        const localPoi = userPois.find(x => x.id === op.clientId);
        if (!localPoi) { outbox.shift(); saveOutbox(); continue; }
        res = await apiFetch(apiUrl("/api/pois"), {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: localPoi.id, cat: localPoi.cat, name: localPoi.name, note: localPoi.note || "", sub: localPoi.sub || "", addr: localPoi.addr || "", opening: localPoi.opening || "", phone: localPoi.phone || "", lat: localPoi.lat, lng: localPoi.lng, ownerToken: deviceToken }),
        });
        if (!res.ok) break;
        const sp = await res.json();
        const oldId = localPoi.id;
        userPois = userPois.filter(x => x.id !== oldId); saveUserPois();
        if (!serverPois.some(x => x.id === sp.id)) serverPois.unshift({ ...sp, source: "user" });
        outbox.forEach(o => { if (o.id === oldId) o.id = sp.id; });
      } else if (op.op === "poi_delete") {
        res = await apiFetch(apiUrl(`/api/pois/${op.id}`), { method: "DELETE" });
        if (!res.ok && res.status !== 404) break;
      } else if (op.op === "confirm") {
        res = await apiFetch(apiUrl(`/api/reports/${op.id}/confirm`), { method: "POST" });
        if (!res.ok && res.status !== 404) break;
      } else if (op.op === "delete") {
        res = await apiFetch(apiUrl(`/api/reports/${op.id}`), { method: "DELETE" });
        if (!res.ok && res.status !== 404) break;
      } else { outbox.shift(); saveOutbox(); continue; }
      outbox.shift(); saveOutbox();
    }
  } catch (_) { /* tarmoq yo'q — navbat keyingi urinishda yuboriladi */ }
  finally { syncingOutbox = false; saveReports(); scheduleRender(); }
}
function handleWsMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch (_) { return; }
  lastWsMsg = Date.now();
  if (msg.event === "snapshot" && Array.isArray(msg.reports)) {
    const pendingLocal = reports.filter(r => r.mine && String(r.id).startsWith("u") && !msg.reports.some(s => s.clientId === r.id));
    reports = [...msg.reports.map(serverReportToLocal), ...pendingLocal];
    saveReports(); scheduleRender(); updateConnStatus(msg.clients);
    syncOutbox();
  } else if (msg.event === "report_created" && msg.report) {
    const sr = msg.report;
    const temp = sr.clientId ? reports.find(r => r.id === sr.clientId) : null;
    upsertServerReport(sr, temp ? temp.id : null);
    if (temp) outbox = outbox.filter(o => !(o.op === "create" && o.clientId === sr.clientId));
    saveReports(); saveOutbox(); scheduleRender();
  } else if (msg.event === "report_confirmed") {
    const r = reports.find(x => x.id === msg.id);
    if (r) { r.confirms = msg.confirms; r.time = msg.updatedAt; }
    saveReports(); scheduleRender();
  } else if (msg.event === "report_deleted") {
    reports = reports.filter(r => r.id !== msg.id);
    saveReports(); scheduleRender();
  } else if (msg.event === "poi_created" && msg.poi) {
    const sp = msg.poi;
    if (sp.clientId) userPois = userPois.filter(x => x.id !== sp.clientId);
    const idx = serverPois.findIndex(x => x.id === sp.id);
    if (idx >= 0) serverPois[idx] = { ...sp, source: "user" }; else serverPois.unshift({ ...sp, source: "user" });
    saveUserPois(); renderPois();
  } else if (msg.event === "poi_deleted") {
    serverPois = serverPois.filter(x => x.id !== msg.id);
    renderPois();
  } else if (msg.event === "presence") {
    updateConnStatus(msg.clients);
  } else if (msg.event === "resync") {
    syncFromServer();
  }
}
function scheduleWsReconnect() {
  wsAttempts++;
  updateConnStatus();
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(wsAttempts, 5))) + Math.random() * 500;
  setTimeout(() => { if (!serverOnline) connectWS(); }, delay);
}
function connectWS() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  try {
    ws = new WebSocket(wsUrl());
  } catch (_) { scheduleWsReconnect(); return; }
  ws.onopen = () => {
    serverOnline = true; wsAttempts = 0; lastWsMsg = Date.now();
    updateConnStatus(); syncOutbox();
    if (wsHeartbeatTimer) clearInterval(wsHeartbeatTimer);
    wsHeartbeatTimer = setInterval(() => {
      if (!ws || ws.readyState !== WebSocket.OPEN) { clearInterval(wsHeartbeatTimer); wsHeartbeatTimer = null; return; }
      if (Date.now() - lastWsMsg > 45000) { try { ws.close(); } catch (_) {} return; }
      try { ws.send("ping"); } catch (_) {}
    }, 15000);
  };
  ws.onmessage = ev => handleWsMessage(ev.data);
  ws.onclose = () => {
    serverOnline = false;
    if (wsHeartbeatTimer) { clearInterval(wsHeartbeatTimer); wsHeartbeatTimer = null; }
    updateConnStatus(); scheduleWsReconnect();
  };
  ws.onerror = () => { try { ws.close(); } catch (_) {} };
}
function scheduleHealthRetry() {
  if (healthRetryTimer) return;
  healthRetryTimer = setInterval(async () => {
    try {
      const r = await fetch(apiUrl("/api/health"));
      if (r.ok) { clearInterval(healthRetryTimer); healthRetryTimer = null; wsAttempts = 0; syncFromServer(); }
    } catch (_) {}
  }, 15000);
}
async function syncFromServer() {
  try {
    const res = await apiFetch(apiUrl("/api/reports"));
    if (!res.ok) throw new Error("HTTP " + res.status);
    const list = await res.json();
    if (!Array.isArray(list)) throw new Error("format");
    const pendingLocal = reports.filter(r => r.mine && String(r.id).startsWith("u") && !list.some(s => s.clientId === r.id));
    reports = [...list.map(serverReportToLocal), ...pendingLocal];
    serverOnline = true;
    saveReports(); scheduleRender(); syncOutbox(); fetchPois();
    if (!ws || ws.readyState > 1) connectWS();
  } catch (_) {
    serverOnline = false; updateConnStatus(); scheduleHealthRetry();
  }
}
window.addEventListener("online", () => { wsAttempts = 0; if (!serverOnline) connectWS(); syncFromServer(); });
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !serverOnline) { wsAttempts = 0; connectWS(); }
});

// ---------- Hodisalar ----------
document.getElementById("filters").addEventListener("click", e => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  document.querySelectorAll("#filters .chip").forEach(c => c.classList.remove("active"));
  btn.classList.add("active");
  activeFilter = btn.dataset.filter;
  saveSettings({ filter: activeFilter });
  renderMarkers(); renderList();
});

document.getElementById("placeList").addEventListener("click", e => {
  const item = e.target.closest("[data-id]");
  if (!item) return;
  const r = reports.find(x => x.id === item.dataset.id);
  if (!r) return;
  if (mode3d && map3d) {
    map3d.flyTo({ center: [r.lng, r.lat], zoom: 16, duration: 800 });
    setTimeout(() => map3dMarkers[r.id]?.togglePopup(), 850);
  } else {
    map.flyTo([r.lat, r.lng], 16, { duration: 0.8 });
    setTimeout(() => markersById[r.id]?.openPopup(), 850);
  }
  if (window.innerWidth <= 820) document.getElementById("sidebar").classList.remove("open");
});

// Popup tugmalari (confirm / delete)
document.addEventListener("click", e => {
  const c = e.target.closest("[data-confirm]");
  if (c) {
    const r = reports.find(x => x.id === c.dataset.confirm);
    if (r) {
      r.confirms++; r.time = Date.now(); saveReports(); renderMarkers(); renderList();
      queueOp({ op: "confirm", id: r.id }); syncOutbox();
      toast("Rahmat! Tasdiqlandi — joylashuv yangilandi.");
      setTimeout(() => markersById[r.id]?.openPopup(), 300);
    }
  }
  const d = e.target.closest("[data-delete]");
  if (d) {
    const delId = d.dataset.delete;
    if (String(delId).startsWith("u")) {
      outbox = outbox.filter(o => !(o.op === "create" && o.clientId === delId));
      saveOutbox();
    } else {
      queueOp({ op: "delete", id: delId }); syncOutbox();
    }
    reports = reports.filter(x => x.id !== delId);
    saveReports(); renderMarkers(); renderList(); toast("Xabar o‘chirildi.");
  }
});

// Yangi xabar qo'shish
const addBtn = document.getElementById("addBtn");
const addHint = document.getElementById("addHint");
function setAdding(on) {
  adding = on;
  document.body.classList.toggle("adding", on);
  addHint.classList.toggle("hidden", !on);
  addBtn.querySelector("span").textContent = on ? "Bekor qilish" : "GAI xabar berish";
}
addBtn.addEventListener("click", () => {
  if (adding) { setAdding(false); return; }
  setAdding(true);
  if (window.innerWidth <= 820) document.getElementById("sidebar").classList.remove("open");
});

const modal = document.getElementById("modal");
function openAddModal(lat, lng) {
  pendingLatLng = { lat, lng };
  setAdding(false);
  document.getElementById("coordsText").textContent =
    `Joylashuv: ${lat.toFixed(5)}, ${lng.toFixed(5)} · Qo‘qon`;
  document.getElementById("titleInput").value = "";
  document.getElementById("noteInput").value = "";
  modal.classList.remove("hidden");
  setTimeout(() => document.getElementById("titleInput").focus(), 50);
}
map.on("click", e => {
  if (!adding) return;
  openAddModal(e.latlng.lat, e.latlng.lng);
});
function closeModal() { modal.classList.add("hidden"); pendingLatLng = null; }
document.getElementById("closeModal").addEventListener("click", closeModal);
document.getElementById("cancelBtn").addEventListener("click", closeModal);
modal.addEventListener("click", e => { if (e.target === modal) closeModal(); });

document.getElementById("addForm").addEventListener("submit", e => {
  e.preventDefault();
  if (!pendingLatLng) return;
  const kind = document.querySelector('input[name="addKind"]:checked')?.value || "gai";
  if (kind === "poi") {
    const cat = document.querySelector('input[name="poiType"]:checked').value;
    const poi = {
      id: "u" + Date.now(), cat,
      name: document.getElementById("titleInput").value.trim(),
      note: document.getElementById("noteInput").value.trim(),
      sub: "", addr: "", opening: "", phone: "",
      lat: pendingLatLng.lat, lng: pendingLatLng.lng, mine: true, source: "user",
    };
    userPois.unshift(poi); saveUserPois();
    queueOp({ op: "poi_create", clientId: poi.id }); syncOutbox();
    closeModal();
    poiEnabled.add(cat);
    document.querySelector(`#poiFilters [data-poi="${cat}"]`)?.classList.add("active");
    renderPois(); updatePoiCounts();
    if (mode3d && map3d) map3d.flyTo({ center: [poi.lng, poi.lat], zoom: 16 });
    else map.flyTo([poi.lat, poi.lng], 16, { duration: .8 });
    toast("Joy qo‘shildi. Rahmat!");
    return;
  }
  const type = document.querySelector('input[name="type"]:checked').value;
  const r = {
    id: "u" + Date.now(),
    type,
    title: document.getElementById("titleInput").value.trim(),
    note: document.getElementById("noteInput").value.trim(),
    lat: pendingLatLng.lat, lng: pendingLatLng.lng,
    time: Date.now(), confirms: 1, mine: true,
  };
  reports.unshift(r); saveReports(); closeModal();
  queueOp({ op: "create", clientId: r.id }); syncOutbox();
  activeFilter = "all"; listQuery = "";
  document.querySelectorAll("#filters .chip").forEach(c => c.classList.toggle("active", c.dataset.filter === "all"));
  renderMarkers(); renderList();
  map.flyTo([r.lat, r.lng], 16, { duration: 0.8 });
  setTimeout(() => markersById[r.id]?.openPopup(), 850);
  toast("Xabar xaritaga qo‘shildi. Rahmat!");
});

// ---------- Jonli kuzatuv, yaqinlik ogohlantirishi va aylanib o'tish ----------
const ALERT_DIST = 1000, WARN_DIST = 500, REARM_DIST = 1200, BYPASS_OFFSET = 180;
let myPos = null;
let userMarker = null, accuracyCircle = null, watchId = null, tracking = false;
const proximityLine = L.polyline([], { color:"#dc2626", weight:3, dashArray:"6 8", opacity:.85 }).addTo(map);
const routeLayer = L.layerGroup().addTo(map);
let alertedIds = new Set(), autoBypassIds = new Set();
let alertDismissedId = null;
let currentAlertReport = null, currentRouteCoords = null;
// Antiradar holati
let antiRadarOn = false, manualSpeedLimit = null, autoSpeedInfo = null;
// Tezlik limiti bazasi (speed_limits.json): Qo'qondan 50 km, OSM asosida
const SPEED_CENTRE = { lat: 40.5286, lng: 70.9428 };
const SPEED_X = 111320 * Math.cos(SPEED_CENTRE.lat * Math.PI / 180), SPEED_Y = 110540;
let speedSegments = null, speedPlaces = [];
let lastFix = null, smoothedSpeedKmh = null;
let gpsBest = null; // oxirgi ishonchli (aniqlik <=15m) fix — localStorage'da saqlanadi
try {
  const savedBest = JSON.parse(localStorage.getItem("qoqonim_gps_best_v1") || "null");
  if (savedBest && Date.now() - savedBest.time < 7 * 24 * 3600e3) gpsBest = { lat: savedBest.lat, lng: savedBest.lng, accuracy: savedBest.accuracy };
} catch (_) {}
function saveGpsBest() { try { localStorage.setItem("qoqonim_gps_best_v1", JSON.stringify({ ...gpsBest, time: Date.now() })); } catch (_) {} }
let dispPos = null, animFrom = null, animTo = null, animStart = 0, animDur = 1000, gpsRafId = null, smoothHeading = 0, lastAccColor = "", gpsRefreshTimer = null;
let heading3dMode = false, hudOn = false;
let antiBeepedKeys = new Set();
let audioCtx = null;

const toRad = d => d * Math.PI / 180;
function haversineM(a, b) {
  const dLat = toRad(b.lat - a.lat), dLng = toRad(b.lng - a.lng);
  const s = Math.sin(dLat/2)**2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng/2)**2;
  return 2 * 6371000 * Math.asin(Math.sqrt(s));
}
function bearingDeg(a, b) {
  const dLng = toRad(b.lng - a.lng), lat1 = toRad(a.lat), lat2 = toRad(b.lat);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x = Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return (Math.atan2(y, x) * 180 / Math.PI + 360) % 360;
}
function destPoint(p, brg, distM) {
  const d = distM / 6371000, br = toRad(brg), lat1 = toRad(p.lat), lng1 = toRad(p.lng);
  const lat2 = Math.asin(Math.sin(lat1) * Math.cos(d) + Math.cos(lat1) * Math.sin(d) * Math.cos(br));
  const lng2 = lng1 + Math.atan2(Math.sin(br) * Math.sin(d) * Math.cos(lat1), Math.cos(d) - Math.sin(lat1) * Math.sin(lat2));
  return { lat: lat2 * 180 / Math.PI, lng: lng2 * 180 / Math.PI };
}
const formatDist = m => m < 1000 ? `${Math.round(m)} m` : `${(m/1000).toFixed(1)} km`;
function formatDur(sec) {
  const min = Math.max(1, Math.round(sec / 60));
  return min < 60 ? `${min} daqiqa` : `${Math.floor(min/60)} soat ${min % 60} daqiqa`;
}

function userIcon(heading) {
  const rot = heading == null ? 0 : heading;
  return L.divIcon({ className:"", iconSize:[44,44], iconAnchor:[22,22],
    html:`<div class="user-wrap"><div class="user-wedge" style="transform:rotate(${rot}deg);opacity:${heading==null?0:1}"></div><div class="user-dotcore"></div></div>` });
}
function compassName(deg) {
  const dirs = ["Shimol", "Shim-sharq", "Sharq", "Janubiy-sharq", "Janub", "Janubiy-g‘arb", "G‘arb", "Shimol-g‘arb"];
  return dirs[Math.round(deg / 45) % 8];
}
function interpAngle(a, b, t) {
  let d = ((b - a + 540) % 360) - 180;
  return (a + d * t + 360) % 360;
}

function nearestReport(pos) {
  let best = null;
  reports.forEach(r => { const d = haversineM(pos, r); if (!best || d < best.dist) best = { report: r, dist: d }; });
  return best;
}

function onPosition(pos) {
  const c = pos.coords;
  let heading = (typeof c.heading === "number" && !Number.isNaN(c.heading)) ? c.heading : null;
  if (heading === null && myPos && haversineM(myPos, c) > 12) heading = bearingDeg(myPos, c);
  // Ishonchsiz fix filtri: aniq fix (<=15m) bo'lgan joydan 60m+ uzoqdagi zaif fix (network/Wi-Fi) markerni sakratmaydi
  const accNow = c.accuracy || 999;
  if (gpsBest) {
    const dBest = haversineM(gpsBest, { lat: c.latitude, lng: c.longitude });
    if (accNow > 15 && dBest > 60) {
      const gd = document.getElementById("gpsDetail");
      if (gd) { gd.textContent = `Signal zaif (aniqlik ~${Math.round(accNow)} m) — ishonchsiz nuqta tashlab yuborildi`; gd.classList.remove("hidden"); }
      return;
    }
    if (accNow <= 15) gpsBest = { lat: c.latitude, lng: c.longitude, accuracy: accNow }; saveGpsBest();
  } else if (accNow <= 15) {
    gpsBest = { lat: c.latitude, lng: c.longitude, accuracy: accNow }; saveGpsBest();
  }
  // Tezlik: GPS speed bo'lmasa, ketma-ket nuqtalardan hisoblab chiqamiz
  const nowTs = Date.now();
  if (lastFix) {
    const dt = (nowTs - lastFix.time) / 1000;
    const moved = haversineM(lastFix, { lat: c.latitude, lng: c.longitude });
    if (dt >= 0.8 && moved >= 5) {
      const inst = moved / dt * 3.6;
      if (inst < 250) smoothedSpeedKmh = smoothedSpeedKmh == null ? inst : smoothedSpeedKmh * 0.55 + inst * 0.45;
    }
  }
  const prevFixTs = lastFix?.time || null;
  lastFix = { lat: c.latitude, lng: c.longitude, time: nowTs };
  const speedKmh = (typeof c.speed === "number" && c.speed >= 0) ? c.speed * 3.6 : smoothedSpeedKmh;
  // Turgan holda kompas headingi bema'ni sakraydi — harakat yo'qligida headingni yashiramiz
  if (heading != null && (speedKmh || 0) < 1 && myPos && haversineM(myPos, c) <= 25) heading = null;
  myPos = { lat: c.latitude, lng: c.longitude, heading, accuracy: c.accuracy, speed: c.speed, speedKmh };
  animFrom = dispPos ? { ...dispPos } : { lat: myPos.lat, lng: myPos.lng, heading: myPos.heading, accuracy: myPos.accuracy };
  animTo = { ...myPos };
  animStart = performance.now();
  animDur = prevFixTs ? Math.min(2200, Math.max(900, nowTs - prevFixTs)) : 900;
  if (!dispPos) dispPos = { ...animTo };

  if (!userMarker) {
    userMarker = L.marker([myPos.lat, myPos.lng], { icon: userIcon(myPos.heading) }).bindPopup("Siz shu yerdasiz").addTo(map);
    map.flyTo([myPos.lat, myPos.lng], Math.max(map.getZoom(), 15), { duration: .8 });
  }
  if (!accuracyCircle) accuracyCircle = L.circle([myPos.lat, myPos.lng], { radius: c.accuracy || 50, color:"#2563eb", weight:1, fillOpacity:.08 }).addTo(map);

  const accM = Math.round(c.accuracy || 0);
  const accQ = accM <= 10 ? "a'lo" : accM <= 30 ? "yaxshi" : accM <= 60 ? "o'rtacha" : "kuchsiz";
  const speedTxt = (myPos.speedKmh != null) ? ` · ${Math.round(myPos.speedKmh)} km/soat` : "";
  document.getElementById("myCoords").textContent =
    `Siz: ${myPos.lat.toFixed(5)}, ${myPos.lng.toFixed(5)}${speedTxt} · aniqlik ~${accM} m (${accQ})`;
  const gdEl = document.getElementById("gpsDetail");
  if (gdEl) {
    const parts = [myPos.heading != null ? `Yo‘nalish: ${Math.round(myPos.heading)}° (${compassName(myPos.heading)})` : "Yo‘nalish: —"];
    if (c.altitude != null) parts.push(`Balandlik: ${Math.round(c.altitude)} m`);
    parts.push("Fix: " + new Date(c.timestamp || nowTs).toLocaleTimeString());
    gdEl.textContent = parts.join(" · ");
    gdEl.classList.remove("hidden");
  }

  const nearEl = document.getElementById("nearestGai");
  const alertBox = document.getElementById("proximityAlert");
  const nearest = nearestReport(myPos);

  reports.forEach(r => { if (haversineM(myPos, r) > REARM_DIST) { alertedIds.delete(r.id); autoBypassIds.delete(r.id); if (alertDismissedId === r.id) alertDismissedId = null; } });

  if (nearest) {
    nearEl.textContent = `Eng yaqin GAI: ${formatDist(nearest.dist)} — ${nearest.report.title} (${timeAgo(nearest.report.time)})`;
    nearEl.classList.toggle("near", nearest.dist <= WARN_DIST);
    nearEl.classList.remove("hidden");
    proximityLine.setLatLngs(nearest.dist <= ALERT_DIST ? [[myPos.lat, myPos.lng], [nearest.report.lat, nearest.report.lng]] : []);

    if (nearest.dist <= ALERT_DIST) {
      currentAlertReport = nearest.report;
      document.getElementById("proximityTitle").textContent = nearest.dist <= WARN_DIST ? "Diqqat: GAI juda yaqinda!" : "GAI yaqinlashmoqda";
      document.getElementById("proximityText").textContent = `${formatDist(nearest.dist)} oldinda — ${nearest.report.title}`;
      alertBox.classList.toggle("hidden", alertDismissedId === nearest.report.id);
      if (nearest.dist <= WARN_DIST && !alertedIds.has(nearest.report.id)) {
        alertedIds.add(nearest.report.id);
        if (navigator.vibrate) navigator.vibrate(200);
        speakAlert(`Diqqat! ${Math.round(nearest.dist)} metr oldinda ${nearest.report.title}`);
        toast(`Diqqat! ${formatDist(nearest.dist)} oldinda GAI: ${nearest.report.title}`);
        if (!autoBypassIds.has(nearest.report.id)) { autoBypassIds.add(nearest.report.id); computeBypass(nearest.report); }
      }
    } else {
      alertBox.classList.add("hidden");
    }
  }

  updateAutoSpeed();
  if (antiRadarOn) updateAntiRadar();
  if (hudOn) updateHud();
  updateSpeedo();
}

// ---------- Silliq GPS animatsiyasi + HUD ----------
function startGpsAnimation() {
  if (gpsRafId) return;
  const step = t => {
    gpsRafId = requestAnimationFrame(step);
    if (!tracking || !animTo) return;
    const k = Math.min(1, (t - animStart) / animDur);
    const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
    const from = animFrom || animTo;
    dispPos = {
      lat: from.lat + (animTo.lat - from.lat) * e,
      lng: from.lng + (animTo.lng - from.lng) * e,
      heading: (from.heading != null && animTo.heading != null) ? interpAngle(from.heading, animTo.heading, e) : animTo.heading,
      accuracy: (from.accuracy || 50) + ((animTo.accuracy || 50) - (from.accuracy || 50)) * e,
    };
    if (dispPos.heading != null) smoothHeading = dispPos.heading;
    if (userMarker) {
      userMarker.setLatLng([dispPos.lat, dispPos.lng]);
      const wEl = userMarker.getElement()?.querySelector(".user-wedge");
      if (wEl) { wEl.style.transform = `rotate(${dispPos.heading ?? 0}deg)`; wEl.style.opacity = dispPos.heading == null ? 0 : 1; }
    }
    if (accuracyCircle) {
      accuracyCircle.setLatLng([dispPos.lat, dispPos.lng]);
      accuracyCircle.setRadius(Math.max(5, dispPos.accuracy || 50));
      const accC = (dispPos.accuracy || 50) <= 15 ? "#2563eb" : (dispPos.accuracy || 50) <= 40 ? "#0284c7" : (dispPos.accuracy || 50) <= 100 ? "#d97706" : "#dc2626";
      if (accC !== lastAccColor) { lastAccColor = accC; accuracyCircle.setStyle({ color: accC, fillColor: accC, fillOpacity: .12 }); }
    }
    if (mode3d && map3d) {
      syncUser3D(dispPos);
      const followOn = document.getElementById("followToggle")?.checked;
      if (followOn) {
        if (heading3dMode && dispPos.heading != null) map3d.jumpTo({ center: [dispPos.lng, dispPos.lat], bearing: smoothHeading });
        else map3d.jumpTo({ center: [dispPos.lng, dispPos.lat] });
      }
    } else if (tracking && document.getElementById("followToggle")?.checked) {
      map.setView([dispPos.lat, dispPos.lng], map.getZoom(), { animate: false });
    }
  };
  gpsRafId = requestAnimationFrame(step);
}
function startGpsRefresh() {
  if (gpsRefreshTimer) return;
  gpsRefreshTimer = setInterval(() => {
    if (!tracking || !navigator.geolocation) return;
    try { navigator.geolocation.getCurrentPosition(onPosition, () => {}, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 }); } catch (_) {}
  }, 15000);
}
function stopGpsRefresh() {
  if (gpsRefreshTimer) { clearInterval(gpsRefreshTimer); gpsRefreshTimer = null; }
}
function stopGpsAnimation() {
  if (gpsRafId) { cancelAnimationFrame(gpsRafId); gpsRafId = null; }
}
function updateHud() {
  const speedEl = document.getElementById("hudSpeed");
  if (!speedEl) return;
  const kmh = myPos?.speedKmh;
  speedEl.textContent = kmh == null ? "0" : Math.round(kmh);
  const limRaw = effectiveLimit();
  const lim = limRaw === 0 ? 999 : limRaw;
  const over = kmh != null && kmh > lim + 2;
  speedEl.classList.toggle("over", over);
  document.getElementById("hudLimit").textContent = limRaw === 0 ? "∞" : limRaw;
  document.getElementById("hudRoad").textContent = autoSpeedInfo ? (autoSpeedInfo.name || autoSpeedInfo.highway + " yo‘li") : "—";
  const hazardEl = document.getElementById("hudHazard");
  const barEl = document.getElementById("hudBarFill");
  const warnEl = document.getElementById("hudWarn");
  const near = myPos ? nearestRadar(myPos) : null;
  if (!near) {
    hazardEl.textContent = "Radar topilmadi";
    barEl.style.width = "0%";
    warnEl.classList.toggle("hidden", !over);
    return;
  }
  const ahead = myPos.heading == null || angleDiff(myPos.heading, bearingDeg(myPos, near.report)) <= 50;
  hazardEl.textContent = `${formatDist(near.dist)} · ${ahead ? "OLDINDA" : "CHETDA"} — ${near.report.title}`;
  barEl.style.width = `${Math.max(0, Math.min(100, 100 - near.dist / 10))}%`;
  barEl.style.background = near.dist <= 250 ? "#ef4444" : near.dist <= 500 ? "#f59e0b" : "#22c55e";
  warnEl.classList.toggle("hidden", !(ahead && near.dist <= 1000 && over));
}
document.getElementById("hudBtn").addEventListener("click", () => {
  hudOn = !hudOn;
  document.getElementById("hudMode").classList.toggle("hidden", !hudOn);
  document.getElementById("hudBtn").classList.toggle("active", hudOn);
  updateSpeedo();
  if (hudOn) {
    if (!tracking) toggleTracking();
    if (myPos) updateHud();
  }
});
document.getElementById("hudClose").addEventListener("click", () => document.getElementById("hudBtn").click());
document.getElementById("hudMirrorBtn").addEventListener("click", () => {
  const m = document.getElementById("hudMode");
  m.classList.toggle("mirrored");
  saveSettings({ hudMirror: m.classList.contains("mirrored") });
});
function updateSpeedo() {
  const el = document.getElementById("speedo");
  if (!el) return;
  const show = tracking && myPos && !antiRadarOn && !hudOn;
  el.classList.toggle("hidden", !show);
  if (!show) return;
  const kmh = myPos.speedKmh || 0;
  document.getElementById("speedoVal").textContent = kmh < 1 ? 0 : Math.round(kmh);
  const limRaw = effectiveLimit();
  const lim = limRaw === 0 ? 999 : limRaw;
  document.getElementById("speedoLimit").textContent = limRaw === 0 ? "∞" : limRaw;
  el.classList.toggle("over", kmh > lim + 2);
  const scale = Math.max(120, lim * 1.4);
  const frac = Math.min(1, kmh / scale);
  const arc = document.getElementById("speedoArc");
  const C = 2 * Math.PI * 45;
  arc.style.strokeDasharray = C.toFixed(1);
  arc.style.strokeDashoffset = (C * (1 - frac)).toFixed(1);
}
document.getElementById("speedo").addEventListener("click", () => {
  if (!hudOn) document.getElementById("hudBtn").click();
});
document.getElementById("headingToggle").addEventListener("change", e => {
  heading3dMode = e.target.checked;
  saveSettings({ heading3d: heading3dMode });
});

// ---------- Antiradar ----------
function speakAlert(text) {
  const tgl = document.getElementById("voiceToggle");
  if (!tgl || !tgl.checked) return;
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = "uz-UZ"; u.rate = 0.95;
    speechSynthesis.cancel(); speechSynthesis.speak(u);
  } catch (_) {}
}

function beep(freq = 880, dur = 0.16, delay = 0) {
  if (!document.getElementById("soundToggle").checked) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === "suspended") audioCtx.resume();
    const t0 = audioCtx.currentTime + delay;
    const osc = audioCtx.createOscillator(), gain = audioCtx.createGain();
    osc.type = "sine"; osc.frequency.value = freq;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.22, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t0); osc.stop(t0 + dur + 0.05);
  } catch (_) {}
}

function nearestRadar(pos) {
  let best = null;
  reports.filter(r => r.type === "radar").forEach(r => {
    const d = haversineM(pos, r);
    if (!best || d < best.dist) best = { report: r, dist: d };
  });
  return best;
}

function angleDiff(a, b) {
  let d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

// ---------- Avtomatik tezlik limiti (baza + O'zbekiston standartlari) ----------
function fallbackLimit(pos) {
  if (!pos) return 60;
  if (haversineM(pos, SPEED_CENTRE) <= 8000) return 60;
  let bestCity = Infinity, bestVillage = Infinity;
  for (const pl of speedPlaces) {
    const d = haversineM(pos, { lat: pl[0], lng: pl[1] });
    if (pl[2] === "city" || pl[2] === "town") bestCity = Math.min(bestCity, d);
    else if (pl[2] === "village" || pl[2] === "suburb" || pl[2] === "hamlet") bestVillage = Math.min(bestVillage, d);
  }
  if (bestCity <= 7000) return 60;
  if (bestVillage <= 2500) return 70;
  return 100;
}
function effectiveLimit() {
  return manualSpeedLimit ?? autoSpeedInfo?.limit ?? fallbackLimit(myPos);
}

function nearestSpeedSegment(pos) {
  if (!speedSegments) return null;
  const S = speedSegments;
  const px = (pos.lng - SPEED_CENTRE.lng) * SPEED_X, py = (pos.lat - SPEED_CENTRE.lat) * SPEED_Y;
  let bestI = -1, bestScore = Infinity, bestDist = Infinity;
  for (let i = 0; i < S.count; i++) {
    const x1 = S.coords[i*4], y1 = S.coords[i*4+1], x2 = S.coords[i*4+2], y2 = S.coords[i*4+3];
    if (px < Math.min(x1, x2) - 90 || px > Math.max(x1, x2) + 90 || py < Math.min(y1, y2) - 90 || py > Math.max(y1, y2) + 90) continue;
    const dx = x2 - x1, dy = y2 - y1, len2 = dx*dx + dy*dy;
    let t = len2 ? ((px - x1) * dx + (py - y1) * dy) / len2 : 0;
    t = Math.max(0, Math.min(1, t));
    const cx = x1 + t * dx, cy = y1 + t * dy;
    const dist = Math.hypot(px - cx, py - cy);
    const hw = S.highways[S.hwIdx[i]];
    const factor = hw === "service" ? 2.5 : hw === "living_street" ? 1.6 : 1;
    const score = dist * factor;
    if (score < bestScore) { bestScore = score; bestDist = dist; bestI = i; }
  }
  if (bestI < 0 || bestDist > 75) return null;
  return { dist: bestDist, limit: S.limits[bestI], source: S.sources[bestI], name: S.names[S.nameIdx[bestI]], highway: S.highways[S.hwIdx[bestI]] };
}

function updateAutoSpeed() {
  if (!myPos) return;
  const seg = nearestSpeedSegment(myPos);
  autoSpeedInfo = seg;
  const roadEl = document.getElementById("myRoad");
  let limitTxt;
  if (manualSpeedLimit != null) limitTxt = `${manualSpeedLimit} km/soat (qo‘lda)`;
  else if (seg) limitTxt = seg.limit === 0 ? "cheklanmagan (belgi)" : `${seg.limit} km/soat (${seg.source === 0 ? "belgi" : seg.source === 1 ? "maxspeed:turi" : "standart"})`;
  else limitTxt = `${fallbackLimit(myPos)} km/soat (standart)`;
  const roadName = seg ? (seg.name || `${seg.highway} yo‘li`) : "yo‘l aniqlanmadi";
  roadEl.textContent = `Yo‘l: ${roadName} • Limit: ${limitTxt}`;
  roadEl.classList.remove("hidden");
}

async function loadSpeedDb() {
  const statusEl = document.getElementById("speedDbStatus");
  try {
    const res = await fetch("speed_limits.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const db = await res.json();
    speedPlaces = db.places || [];
    const ways = db.ways || [];
    let segCount = 0;
    ways.forEach(w => { segCount += Math.max(0, w[0].length - 1); });
    const coords = new Float64Array(segCount * 4);
    const limits = new Uint8Array(segCount), sources = new Uint8Array(segCount);
    const nameIdx = new Uint16Array(segCount), hwIdx = new Uint16Array(segCount);
    const names = [], highways = [], nameMap = new Map(), hwMap = new Map();
    let i = 0;
    ways.forEach(w => {
      const pts = w[0], limit = w[1], source = w[2], highway = w[3], name = w[4] || "";
      let ni = nameMap.get(name);
      if (ni === undefined) { ni = names.length; names.push(name); nameMap.set(name, ni); }
      let hi = hwMap.get(highway);
      if (hi === undefined) { hi = highways.length; highways.push(highway); hwMap.set(highway, hi); }
      for (let k = 0; k < pts.length - 1; k++) {
        coords[i*4]   = (pts[k][1]   - SPEED_CENTRE.lng) * SPEED_X;
        coords[i*4+1] = (pts[k][0]   - SPEED_CENTRE.lat) * SPEED_Y;
        coords[i*4+2] = (pts[k+1][1] - SPEED_CENTRE.lng) * SPEED_X;
        coords[i*4+3] = (pts[k+1][0] - SPEED_CENTRE.lat) * SPEED_Y;
        limits[i] = limit; sources[i] = source; nameIdx[i] = ni; hwIdx[i] = hi;
        i++;
      }
    });
    speedSegments = { coords, limits, sources, nameIdx, hwIdx, names, highways, count: segCount };
    statusEl.textContent = `Tezlik bazasi: ${ways.length} yo‘l, ${segCount} uchastka (Qo‘qondan 50 km), ${speedPlaces.length} aholi punkti`;
    if (myPos) updateAutoSpeed();
  } catch (_) {
    statusEl.textContent = "Tezlik bazasi yuklanmadi — standart limitlar (60/70/100) ishlatiladi.";
  }
}

function updateAntiRadar() {
  if (!myPos) return;
  const speedEl = document.getElementById("antiSpeed");
  const kmh = myPos.speedKmh;
  speedEl.textContent = kmh == null ? "—" : Math.round(kmh);
  const limRaw = effectiveLimit();
  const lim = limRaw === 0 ? 999 : limRaw; // 0 = cheklanmagan
  const over = kmh != null && kmh > lim + 2;
  speedEl.classList.toggle("over", over);
  document.getElementById("antiLimit").textContent = limRaw === 0 ? "∞" : limRaw;

  const infoEl = document.getElementById("antiRadarInfo");
  const barEl = document.getElementById("antiBarFill");
  const warnEl = document.getElementById("antiWarn");
  const hud = document.getElementById("antiHud");
  const near = nearestRadar(myPos);

  if (!near) {
    infoEl.innerHTML = "Faol radar/kamera topilmadi";
    barEl.style.width = "0%";
    warnEl.classList.toggle("hidden", !over);
    if (over) warnEl.textContent = `Tezlik oshirildi! Limit: ${lim} km/soat`;
    hud.classList.toggle("alarm", over);
    return;
  }

  const brgToRadar = bearingDeg(myPos, near.report);
  const ahead = myPos.heading == null || angleDiff(myPos.heading, brgToRadar) <= 50;
  const sideTxt = myPos.heading == null ? "" : (ahead ? " · oldinda" : " · chetda/orqada");
  infoEl.innerHTML = `Radar: ${formatDist(near.dist)}${sideTxt}<small>${esc(near.report.title)} (${timeAgo(near.report.time)})</small>`;
  const pct = Math.max(0, Math.min(100, 100 - near.dist / 10));
  barEl.style.width = `${pct}%`;
  barEl.style.background = near.dist <= 250 ? "#ef4444" : near.dist <= 500 ? "#f59e0b" : "#22c55e";

  const radarAhead = ahead && near.dist <= 1000;
  const urgent = radarAhead && over;
  hud.classList.toggle("alarm", urgent || (radarAhead && near.dist <= 250));
  if (urgent) {
    warnEl.textContent = `Radar ${formatDist(near.dist)} oldinda! Tezlikni kamaytiring! (hozir ${Math.round(kmh)} / limit ${lim})`;
    warnEl.classList.remove("hidden");
  } else if (over) {
    warnEl.textContent = `Tezlik oshirildi! Limit: ${lim} km/soat`;
    warnEl.classList.remove("hidden");
  } else if (radarAhead) {
    warnEl.textContent = `Oldinda radar — ${formatDist(near.dist)}`;
    warnEl.classList.remove("hidden");
  } else {
    warnEl.classList.add("hidden");
  }

  // Ovozli ogohlantirish chegaralari: 1000 validation, 500, 200 m
  if (radarAhead) {
    const thresholds = [[1000, 880, 1], [500, 1175, 1], [200, 1568, 2]];
    thresholds.forEach(([limitM, freq, times], idx) => {
      const key = `${near.report.id}:${idx}`;
      if (near.dist <= limitM && !antiBeepedKeys.has(key)) {
        antiBeepedKeys.add(key);
        for (let i = 0; i < times; i++) beep(freq, 0.16, i * 0.22);
        if (navigator.vibrate) navigator.vibrate(idx === 2 ? [120, 60, 120] : 150);
        if (idx === 1) speakAlert(`Diqqat! ${Math.round(near.dist)} metr oldinda radar`);
        if (idx === 2 && over) speakAlert("Tezlikni kamaytiring!");
      }
    });
  }
  if (near.dist > 1150) thresholdsReset: {
    [0, 1, 2].forEach(i => antiBeepedKeys.delete(`${near.report.id}:${i}`));
  }

  document.getElementById("antiRadarStatus").textContent = near
    ? `Eng yaqin radar: ${formatDist(near.dist)} (${near.report.title})`
    : "Faol radar/kamera topilmadi.";
}

document.getElementById("antiRadarToggle").addEventListener("change", e => {
  antiRadarOn = e.target.checked;
  updateSpeedo();
  saveSettings({ antiRadar: antiRadarOn });
  document.getElementById("antiRadarSettings").classList.toggle("hidden", !antiRadarOn);
  document.getElementById("antiHud").classList.toggle("hidden", !antiRadarOn);
  if (antiRadarOn) {
    try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume(); } catch (_) {}
    beep(880, 0.12);
    if (!tracking) toggleTracking();
    if (myPos) updateAntiRadar();
    toast("Antiradar yoqildi: tezlik va radar yaqinligi kuzatilmoqda.");
  } else {
    toast("Antiradar o‘chirildi.");
  }
});
document.getElementById("speedLimitSelect").addEventListener("change", e => {
  manualSpeedLimit = e.target.value === "auto" ? null : +e.target.value;
  saveSettings({ speedMode: e.target.value });
  if (myPos) { updateAutoSpeed(); if (antiRadarOn) updateAntiRadar(); }
});

function setTrackingUi() {
  document.getElementById("liveDot").classList.toggle("on", tracking);
  document.getElementById("liveStatus").textContent = tracking ? "Jonli kuzatuv yoqiq — joylashuv kuzatilmoqda" : "Jonli kuzatuv o‘chirilgan";
  const btn = document.getElementById("trackBtn");
  btn.textContent = tracking ? "Kuzatuvni to‘xtatish" : "Jonli kuzatuvni yoqish";
  btn.classList.toggle("on", tracking);
  document.getElementById("locateBtn").classList.toggle("active", tracking);
  updateSpeedo();
}

function toggleTracking() {
  if (tracking) {
    navigator.geolocation.clearWatch(watchId); watchId = null; tracking = false; stopGpsAnimation(); stopGpsRefresh();
    setTrackingUi(); toast("Jonli kuzatuv to‘xtatildi. Oxirgi joyingiz xaritada qoldi.");
    return;
  }
  if (!navigator.geolocation) return toast("Gejoylashuv bu brauzerda mavjud emas.");
  if (!window.isSecureContext) return toast("Jonli joylashuv faqat localhost yoki HTTPSda ishlaydi. Saytni http://localhost:8000 orqali oching.");
  tracking = true; setTrackingUi(); startGpsAnimation(); startGpsRefresh();
  toast("Jonli kuzatuv yoqildi — joylashuvingiz jonli ko‘rsatiladi.");
  watchId = navigator.geolocation.watchPosition(onPosition, () => {
    toast("Joylashuv aniqlanmadi: brauzerda ruxsat bering va GPSni yoqing.");
    if (tracking) toggleTracking();
  }, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
}

document.getElementById("trackBtn").addEventListener("click", toggleTracking);
document.getElementById("locateBtn2").addEventListener("click", toggleTracking);
document.getElementById("locateBtn").addEventListener("click", () => {
  if (tracking && myPos) {
    if (mode3d && map3d) map3d.flyTo({ center: [myPos.lng, myPos.lat], zoom: Math.max(map3d.getZoom(), 15) });
    else map.flyTo([myPos.lat, myPos.lng], Math.max(map.getZoom(), 15), { duration: .8 });
  } else toggleTracking();
});
document.getElementById("resetViewBtn").addEventListener("click", () => {
  if (mode3d && map3d) map3d.flyTo({ center: [KOKAND[1], KOKAND[0]], zoom: 16, pitch: 58, bearing: -18 });
  else map.flyTo(KOKAND, 13, { duration: 0.8 });
});
map.on("dragstart", () => { if (tracking) document.getElementById("followToggle").checked = false; });

// ---------- Aylanib o'tish marshruti (OSRM, bepul, kalitsiz) ----------
async function fetchOsrmRoute(waypoints) {
  const coords = waypoints.map(p => `${p.lng},${p.lat}`).join(";");
  const res = await fetch(`https://router.project-osrm.org/route/v1/driving/${coords}?overview=full&geometries=geojson&steps=true`);
  const data = await res.json();
  if (data.code !== "Ok" || !data.routes?.length) throw new Error("Marshrut topilmadi");
  const route = data.routes[0];
  return {
    distance: route.distance, duration: route.duration,
    latlngs: route.geometry.coordinates.map(c => [c[1], c[0]]),
    steps: (route.legs || []).flatMap(l => l.steps || []),
  };
}

function clearRoute() {
  routeLayer.clearLayers();
  currentRouteCoords = null;
  document.getElementById("routePanel").classList.add("hidden");
  try { if (map3d && map3d.getSource("bypass-route")) map3d.getSource("bypass-route").setData({ type: "FeatureCollection", features: [] }); } catch (_) {}
}

async function computeBypass(report) {
  if (!myPos) {
    toast("Avval “Jonli kuzatuvni yoqish” bilan o‘z joylashuvingizni yoqing.");
    if (!tracking) toggleTracking();
    return;
  }
  const origin = { lat: myPos.lat, lng: myPos.lng };
  const gai = { lat: report.lat, lng: report.lng };
  const distToGai = haversineM(origin, gai);
  const brg = bearingDeg(origin, gai);
  const beyond = destPoint(gai, brg, 600);
  const vias = [destPoint(gai, (brg + 90) % 360, BYPASS_OFFSET), destPoint(gai, (brg + 270) % 360, BYPASS_OFFSET)];

  toast("Aylanib o‘tish yo‘li hisoblanmoqda…");
  const settled = await Promise.allSettled(vias.map(via => fetchOsrmRoute([origin, via, beyond])));
  const ok = settled.filter(s => s.status === "fulfilled").map(s => s.value).sort((a, b) => a.duration - b.duration);

  clearRoute();
  L.circle([gai.lat, gai.lng], { radius: 150, color:"#dc2626", weight:2, dashArray:"5 5", fillColor:"#ef4444", fillOpacity:.12 }).addTo(routeLayer)
    .bindPopup(`GAI hududi: ${esc(report.title)}`);

  let info;
  if (ok.length) {
    const best = ok[0];
    currentRouteCoords = best.latlngs;
    L.polyline(best.latlngs, { color:"#ffffff", weight:11, opacity:.85 }).addTo(routeLayer);
    L.polyline(best.latlngs, { color:"#16a34a", weight:6, opacity:.95 }).addTo(routeLayer);
    info = `${report.title} ni chetlab: ${formatDist(best.distance)} · ~${formatDur(best.duration)}`;
  } else {
    const sideBack = destPoint(destPoint(gai, (brg + 180) % 360, 250), (brg + 90) % 360, BYPASS_OFFSET);
    const sideFront = destPoint(destPoint(gai, brg, 250), (brg + 90) % 360, BYPASS_OFFSET);
    const pts = [[origin.lat, origin.lng], [sideBack.lat, sideBack.lng], [vias[0].lat, vias[0].lng], [sideFront.lat, sideFront.lng], [beyond.lat, beyond.lng]];
    currentRouteCoords = pts;
    L.polyline(pts, { color:"#16a34a", weight:5, dashArray:"8 8", opacity:.95 }).addTo(routeLayer);
    info = `${report.title} uchun taxminiy aylanib o‘tish chizig‘i`;
  }

  document.getElementById("routeInfo").textContent = info;
  document.getElementById("routePanel").classList.remove("hidden");
  if (currentRouteCoords) {
    if (mode3d && map3d) {
      drawRoute3D();
      const b = new maplibregl.LngLatBounds();
      currentRouteCoords.forEach(c => b.extend([c[1], c[0]]));
      map3d.fitBounds(b, { padding: 60, duration: 800 });
    } else map.flyToBounds(L.latLngBounds(currentRouteCoords).pad(0.15), { duration: .8 });
  }
  if (map3d) drawRoute3D();
  toast("Aylanib o‘tish yo‘li xaritada ko‘rsatildi.");
}

document.addEventListener("click", e => {
  const b = e.target.closest("[data-bypass]");
  if (!b) return;
  const r = reports.find(x => x.id === b.dataset.bypass);
  if (r) { map.closePopup(); computeBypass(r); }
});
document.getElementById("bypassBtn").addEventListener("click", () => { if (currentAlertReport) computeBypass(currentAlertReport); });
document.getElementById("dismissAlert").addEventListener("click", () => {
  alertDismissedId = currentAlertReport?.id || null;
  document.getElementById("proximityAlert").classList.add("hidden");
});
document.getElementById("clearRouteBtn").addEventListener("click", clearRoute);
document.getElementById("closeRouteBtn").addEventListener("click", clearRoute);
document.getElementById("fitRouteBtn").addEventListener("click", () => {
  if (!currentRouteCoords) return;
  if (mode3d && map3d) {
    const b = new maplibregl.LngLatBounds();
    currentRouteCoords.forEach(c => b.extend([c[1], c[0]]));
    map3d.fitBounds(b, { padding: 60, duration: 800 });
  } else map.flyToBounds(L.latLngBounds(currentRouteCoords).pad(0.15), { duration: .8 });
});

// ---------- Qidiruv (ro'yxat + Nominatim, bepul OSM qidiruvi) ----------
const searchInput = document.getElementById("searchInput");
const searchResults = document.getElementById("searchResults");
let searchTimer = null;
searchInput.addEventListener("input", () => {
  const q = searchInput.value.trim();
  listQuery = q.toLowerCase();
  renderMarkers(); renderList();
  clearTimeout(searchTimer);
  if (q.length < 3) { searchResults.classList.add("hidden"); return; }
  searchTimer = setTimeout(async () => {
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&limit=6&viewbox=70.85,40.60,71.04,40.47&bounded=1&q=${encodeURIComponent(q + ", Qo‘qon")}`;
      const res = await fetch(url, { headers: { "Accept-Language": "uz" } });
      const data = await res.json();
      if (!data.length) { searchResults.classList.add("hidden"); return; }
      searchResults.innerHTML = data.map((p, i) =>
        `<button data-i="${i}">${esc(p.display_name.split(",").slice(0, 3).join(","))}<small>${esc(p.type || p.class || "")}</small></button>`).join("");
      searchResults.classList.remove("hidden");
      searchResults.querySelectorAll("button").forEach(btn => btn.addEventListener("click", () => {
        const p = data[+btn.dataset.i];
        if (mode3d && map3d) map3d.flyTo({ center: [+p.lon, +p.lat], zoom: 16, duration: 900 });
        else map.flyTo([+p.lat, +p.lon], 16, { duration: 0.9 });
        searchResults.classList.add("hidden");
      }));
    } catch (_) { searchResults.classList.add("hidden"); }
  }, 450);
});
document.addEventListener("click", e => {
  if (!e.target.closest(".searchbox")) searchResults.classList.add("hidden");
});

// Mobil menyu
document.getElementById("menuBtn").addEventListener("click", () =>
  document.getElementById("sidebar").classList.toggle("open"));

// ---------- Toast ----------
let toastTimer;
function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg; el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
}

// ---------- Tungi rejim ----------
function isNight() { return document.documentElement.classList.contains("night"); }
function syncNightTiles() {
  try { map.getContainer().classList.toggle("satellite-base", map.hasLayer(satellite)); } catch (_) {}
}
function addBuildings3D() {
  if (!map3d) return;
  try {
    if (!map3d.getLayer("buildings-3d")) {
      const firstSymbol = map3d.getStyle().layers.find(l => l.type === "symbol")?.id;
      map3d.addLayer({
        id: "buildings-3d", type: "fill-extrusion", source: "openmaptiles", "source-layer": "building",
        minzoom: 14, filter: ["!", ["has", "hide_3d"]],
        paint: {
          "fill-extrusion-base": ["get", "render_min_height"],
          "fill-extrusion-color": isNight() ? "hsl(220,18%,55%)" : "hsl(32,14%,70%)",
          "fill-extrusion-height": ["get", "render_height"],
          "fill-extrusion-opacity": 0.92,
        },
      }, firstSymbol);
    }
  } catch (e) { console.warn("3D binolar qatlami:", e); }
}
function setNight(on, announce = true) {
  document.documentElement.classList.toggle("night", on);
  saveSettings({ night: on });
  const btn = document.getElementById("nightBtn");
  if (btn) btn.title = on ? "Kunduzgi rejim" : "Tungi rejim";
  syncNightTiles();
  if (map3d) {
    map3d.setStyle(on ? "https://tiles.openfreemap.org/styles/fiord" : "https://tiles.openfreemap.org/styles/positron");
    map3d.once("style.load", () => { addBuildings3D(); drawRoute3D(); drawNav3D(); });
  }
  if (announce) toast(on ? "Tungi rejim yoqildi" : "Kunduzgi rejim yoqildi");
}
document.getElementById("nightBtn").addEventListener("click", () => setNight(!isNight()));

// ---------- 3D rejim (MapLibre GL + OpenFreeMap, kalitsiz) ----------
function initMap3D() {
  if (map3d || !window.maplibregl) return;
  const c = map.getCenter();
  const zp = parseFloat(new URLSearchParams(location.search).get("z"));
  map3d = new maplibregl.Map({
    container: "map3d",
    style: isNight() ? "https://tiles.openfreemap.org/styles/fiord" : "https://tiles.openfreemap.org/styles/positron",
    center: [c.lng, c.lat],
    zoom: Number.isFinite(zp) ? zp : Math.max(map.getZoom(), 16),
    pitch: 58, bearing: -18, maxPitch: 70, attributionControl: false,
  });
  map3d.addControl(new maplibregl.NavigationControl({ visualizePitch: true, showCompass: true }), "top-left");
  map3d.on("click", e => {
    if (!adding) return;
    openAddModal(e.lngLat.lat, e.lngLat.lng);
  });
  map3d.on("load", () => {
    addBuildings3D();
    renderMarkers3D(); drawRoute3D(); drawNav3D(); syncUser3D(); initPoi3D();
  });
  renderMarkers3D();
}

function renderMarkers3D() {
  if (!map3d) return;
  Object.values(map3dMarkers).forEach(m => m.remove());
  map3dMarkers = {};
  visibleReports().forEach(r => {
    const el = document.createElement("div");
    el.className = `gai-pin-wrap${isActive(r) ? " is-active" : " is-old"}`;
    el.innerHTML = `<div class="gai-marker">${pinSVG(r.type)}</div>`;
    map3dMarkers[r.id] = new maplibregl.Marker({ element: el, anchor: "bottom" })
      .setLngLat([r.lng, r.lat])
      .setPopup(new maplibregl.Popup({ offset: 28, closeButton: true }).setHTML(popupHtml(r)))
      .addTo(map3d);
  });
}

function syncUser3D(disp) {
  const p = disp || myPos;
  if (!map3d || !p) return;
  if (!map3dUserMarker) {
    map3dUserEl = document.createElement("div");
    map3dUserEl.className = "user-wrap";
    map3dUserEl.innerHTML = `<div class="user-wedge"></div><div class="user-dotcore"></div>`;
    map3dUserMarker = new maplibregl.Marker({ element: map3dUserEl, anchor: "center" })
      .setLngLat([p.lng, p.lat]).addTo(map3d);
  } else {
    map3dUserMarker.setLngLat([p.lng, p.lat]);
  }
  const wedge = map3dUserEl.querySelector(".user-wedge");
  if (wedge) { wedge.style.transform = `rotate(${p.heading ?? 0}deg)`; wedge.style.opacity = p.heading == null ? 0 : 1; }
}

function drawRoute3D() {
  if (!map3d || !currentRouteCoords || !currentRouteCoords.length) return;
  const data = { type: "Feature", geometry: { type: "LineString", coordinates: currentRouteCoords.map(c => [c[1], c[0]]) } };
  const apply = () => {
    if (!map3d.getSource("bypass-route")) {
      map3d.addSource("bypass-route", { type: "geojson", data });
      map3d.addLayer({ id: "bypass-route-casing", type: "line", source: "bypass-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": 11, "line-opacity": .85 } });
      map3d.addLayer({ id: "bypass-route-line", type: "line", source: "bypass-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#16a34a", "line-width": 6, "line-opacity": .95 } });
    } else map3d.getSource("bypass-route").setData(data);
  };
  if (map3d.isStyleLoaded()) apply(); else map3d.once("load", apply);
}

function setMode3D(on) {
  if (on && !window.maplibregl) return toast("3D xarita yuklanmadi — internet aloqasini tekshirib, qayta oching.");
  mode3d = on;
  saveSettings({ mode3d: on });
  const btn = document.getElementById("toggle3dBtn");
  btn.classList.toggle("active", on);
  btn.title = on ? "2D xaritaga qaytish" : "3D xarita: binolar";
  document.getElementById("map").classList.toggle("hidden", on);
  document.getElementById("map3d").classList.toggle("hidden", !on);
  if (on) {
    const c = map.getCenter();
    if (!map3d) initMap3D();
    else { map3d.resize(); map3d.jumpTo({ center: [c.lng, c.lat], zoom: Math.max(map3d.getZoom(), map.getZoom()), pitch: map3d.getPitch() || 58 }); }
    renderMarkers3D(); drawRoute3D(); syncUser3D();
    toast("3D rejim: binolar ko‘tarilgan. Xaritani sichqoncha bilan aylantiring, Ctrl+scroll — masshtab.");
  } else {
    setTimeout(() => map.invalidateSize(), 60);
    if (map3d) { const c = map3d.getCenter(); map.setView([c.lat, c.lng], Math.round(map3d.getZoom()), { animate: false }); }
    renderPois();
  }
}
document.getElementById("toggle3dBtn").addEventListener("click", () => setMode3D(!mode3d));

// ---------- A→B marshrut (OSRM) va yo'ldagi GAI ni chetlab o'tish ----------
const navLayer = L.layerGroup().addTo(map);
let navOrigin = null, navDest = null, navCoords = null;

async function geocodePlace(q) {
  const qq = /qo‘qon|qo'qon|коканд/i.test(q) ? q : q + ", Qo‘qon";
  const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&viewbox=70.80,40.62,71.08,40.44&bounded=1&q=${encodeURIComponent(qq)}`;
  const res = await fetch(url, { headers: { "Accept-Language": "uz" } });
  const d = await res.json();
  if (!d.length) return null;
  return { lat: +d[0].lat, lng: +d[0].lon, name: d[0].display_name.split(",").slice(0, 2).join(",") };
}
function parseCoordsText(txt) {
  const m = String(txt || "").trim().match(/^(-?\d{1,2}(?:\.\d+)?)\s*[, ]\s*(-?\d{1,3}(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return (lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) ? { lat, lng, name: txt.trim() } : null;
}
async function resolveNavPoint(txt, isFrom) {
  const t = (txt || "").trim();
  if (isFrom && (!t || /joylashuv/i.test(t))) {
    if (myPos) return { lat: myPos.lat, lng: myPos.lng, name: "Mening joylashuvim" };
    toast("Avval “Jonli kuzatuvni yoqish”ni bosing yoki joyni yozing.");
    return null;
  }
  const pc = parseCoordsText(t);
  if (pc) return pc;
  if (!t) { toast("Manzilni yozing."); return null; }
  const g = await geocodePlace(t);
  if (!g) toast(`Topilmadi: ${t}`);
  return g;
}
function stepText(step) {
  const bann = step.bannerInstructions?.[0]?.primary?.text;
  if (bann) return bann;
  const man = step.maneuver || {}, name = step.name && step.name !== " " ? step.name : "";
  const dirs = { left: "Chapga buriling", right: "O‘ngga buriling", "slight left": "Bir oz chapga buriling", "slight right": "Bir oz o‘ngga buriling", "sharp left": "Keskin chapga buriling", "sharp right": "Keskin o‘ngga buriling", uturn: "Orqaga qayriling", straight: "To‘g‘ri davom eting" };
  if (man.type === "depart") return `Boshlanish${name ? ": " + name : ""}`;
  if (man.type === "arrive") return "Manzilga yetib keldingiz";
  if (man.type === "roundabout" || man.type === "rotary") return `Aylanma harakatdan ${man.exit || ""}-chiqish${name ? " — " + name : ""}`;
  if (dirs[man.modifier || ""]) return dirs[man.modifier] + (name ? " — " + name : "");
  return name || "Davom eting";
}
function routeBearingAt(coords, target) {
  let bestI = 0, bestD = Infinity;
  coords.forEach((c, i) => { const d = haversineM({ lat: c[0], lng: c[1] }, target); if (d < bestD) { bestD = d; bestI = i; } });
  const a = coords[Math.max(0, bestI - 2)], b = coords[Math.min(coords.length - 1, bestI + 2)];
  return bearingDeg({ lat: a[0], lng: a[1] }, { lat: b[0], lng: b[1] });
}
function gaiOnRoute(coords) {
  const hits = [];
  reports.forEach(r => {
    let bestD = Infinity, bestI = -1;
    coords.forEach((c, i) => { const d = haversineM({ lat: c[0], lng: c[1] }, r); if (d < bestD) { bestD = d; bestI = i; } });
    if (bestD <= 250) hits.push({ report: r, dist: bestD, index: bestI });
  });
  return hits.sort((a, b) => a.index - b.index);
}
function drawNav3D() {
  if (!map3d || !navCoords?.length) return;
  const data = { type: "Feature", geometry: { type: "LineString", coordinates: navCoords.map(c => [c[1], c[0]]) } };
  const apply = () => {
    if (!map3d.getSource("nav-route")) {
      map3d.addSource("nav-route", { type: "geojson", data });
      map3d.addLayer({ id: "nav-route-casing", type: "line", source: "nav-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#ffffff", "line-width": 11, "line-opacity": .85 } });
      map3d.addLayer({ id: "nav-route-line", type: "line", source: "nav-route", layout: { "line-cap": "round", "line-join": "round" }, paint: { "line-color": "#2563eb", "line-width": 6, "line-opacity": .95 } });
    } else map3d.getSource("nav-route").setData(data);
  };
  if (map3d.isStyleLoaded()) apply(); else map3d.once("load", apply);
}
function drawNavRoute() {
  navLayer.clearLayers();
  if (!navCoords) return;
  L.polyline(navCoords, { color: "#ffffff", weight: 11, opacity: .85 }).addTo(navLayer);
  L.polyline(navCoords, { color: "#2563eb", weight: 6, opacity: .95 }).addTo(navLayer);
  L.circleMarker(navCoords[0], { radius: 8, color: "#fff", weight: 2, fillColor: "#16a34a", fillOpacity: 1 }).bindPopup("Boshlanish: " + esc(navOrigin?.name || "")).addTo(navLayer);
  L.circleMarker(navCoords[navCoords.length - 1], { radius: 8, color: "#fff", weight: 2, fillColor: "#dc2626", fillOpacity: 1 }).bindPopup("Manzil: " + esc(navDest?.name || "")).addTo(navLayer);
  if (map3d) drawNav3D();
}
function clearNavRoute() {
  navCoords = null; navLayer.clearLayers();
  try { if (map3d && map3d.getSource("nav-route")) map3d.getSource("nav-route").setData({ type: "FeatureCollection", features: [] }); } catch (_) {}
  document.getElementById("navResult").classList.add("hidden");
  document.getElementById("navClearBtn").classList.add("hidden");
}
async function buildNavRoute(avoidReport = null) {
  if (!navOrigin || !navDest) return;
  const btn = document.getElementById("navGoBtn");
  btn.disabled = true; const oldTxt = btn.textContent; btn.textContent = "Hisoblanmoqda…";
  try {
    let route;
    if (avoidReport) {
      const gai = { lat: avoidReport.lat, lng: avoidReport.lng };
      const brg = routeBearingAt(navCoords || [navOrigin, navDest], gai);
      const vias = [destPoint(gai, (brg + 90) % 360, 180), destPoint(gai, (brg + 270) % 360, 180)];
      const settled = await Promise.allSettled(vias.map(v => fetchOsrmRoute([navOrigin, v, navDest])));
      const ok = settled.filter(s => s.status === "fulfilled").map(s => s.value).sort((a, b) => a.duration - b.duration);
      if (!ok.length) { toast("Chetlab o‘tish marshruti topilmadi."); return; }
      route = ok[0];
    } else route = await fetchOsrmRoute([navOrigin, navDest]);
    navCoords = route.latlngs;
    drawNavRoute();
    document.getElementById("navResult").classList.remove("hidden");
    document.getElementById("navClearBtn").classList.remove("hidden");
    document.getElementById("navInfo").textContent =
      `${navOrigin.name || "A"} → ${navDest.name || "B"}: ${formatDist(route.distance)} · ~${formatDur(route.duration)}${avoidReport ? " · GAI chetlab o‘tilgan" : ""}`;
    document.getElementById("navSteps").innerHTML = (route.steps || []).map((s, idx, arr) => {
      const txt = (s.maneuver?.type === "arrive" && idx < arr.length - 1) ? "Chetlab o‘tish nuqtasi" : stepText(s);
      return `<li>${esc(txt)}${s.distance >= 50 ? ` <span class="step-dist">(${formatDist(s.distance)})</span>` : ""}</li>`;
    }).join("");
    const warnEl = document.getElementById("navGaiWarn");
    if (avoidReport) {
      warnEl.innerHTML = `Chetlab o‘tish qurildi: <b>${esc(avoidReport.title)}</b> atrofidan ~180 m chetda o‘tadi.`;
      warnEl.classList.remove("hidden");
    } else {
      const hits = gaiOnRoute(navCoords);
      if (hits.length) {
        warnEl.innerHTML = hits.map(h => `Yo‘lda GAI: <b>${esc(h.report.title)}</b> — marshrutdan ${formatDist(h.dist)} narida`).join("<br>") +
          `<br><button type="button" id="navAvoidBtn">Birinchisini chetlab o‘tish</button>`;
        warnEl.classList.remove("hidden");
        document.getElementById("navAvoidBtn").addEventListener("click", () => buildNavRoute(hits[0].report));
      } else warnEl.classList.add("hidden");
    }
    if (mode3d && map3d) {
      const b = new maplibregl.LngLatBounds();
      navCoords.forEach(c => b.extend([c[1], c[0]]));
      map3d.fitBounds(b, { padding: 50, duration: 800 });
    } else map.flyToBounds(L.latLngBounds(navCoords).pad(0.12), { duration: .8 });
  } catch (_) {
    toast("Marshrut qurilmadi: manzillarni tekshirib qayta urinib ko‘ring.");
  } finally {
    btn.disabled = false; btn.textContent = oldTxt;
  }
}
document.getElementById("navGoBtn").addEventListener("click", async () => {
  navOrigin = await resolveNavPoint(document.getElementById("navFrom").value, true);
  if (!navOrigin) return;
  navDest = await resolveNavPoint(document.getElementById("navTo").value, false);
  if (!navDest) return;
  buildNavRoute(null);
});
document.getElementById("navFromMe").addEventListener("click", () => {
  if (myPos) { document.getElementById("navFrom").value = "Mening joylashuvim"; }
  else { toast("Avval jonli kuzatuvni yoqing."); if (!tracking) toggleTracking(); }
});
document.getElementById("navClearBtn").addEventListener("click", clearNavRoute);

// ---------- To'liq ekran va havola ulashish ----------
document.getElementById("fsBtn").addEventListener("click", async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.querySelector(".map-wrap").requestFullscreen();
  } catch (_) { toast("To‘liq ekran bu brauzerda mavjud emas."); }
});
document.addEventListener("fullscreenchange", () => setTimeout(() => { map.invalidateSize(); if (map3d) map3d.resize(); }, 80));
document.getElementById("shareBtn").addEventListener("click", async () => {
  const c = (mode3d && map3d) ? map3d.getCenter() : map.getCenter();
  const z = Math.round((mode3d && map3d) ? map3d.getZoom() : map.getZoom());
  const url = `${location.origin}${location.pathname}?lat=${c.lat.toFixed(5)}&lng=${c.lng.toFixed(5)}&z=${z}`;
  try { await navigator.clipboard.writeText(url); toast("Havola nusxalandi."); }
  catch (_) { toast(url); }
});

// ---------- Joylar (POI): maktab, bog'cha, do'kon, restoran, usta (faqat yaqinlashtirganda) ----------
const POI_LABELS = { school: "Maktab", kindergarten: "Bog‘cha", shop: "Do‘kon", restaurant: "Restoran/kafe", usta: "Usta", other: "Boshqa joy" };
const POI_COLORS = { school: "#2563eb", kindergarten: "#ec4899", shop: "#d97706", restaurant: "#dc2626", usta: "#475569", other: "#0d9488" };
const POI_MINZOOM = { school: 15, kindergarten: 16, shop: 17, restaurant: 16, usta: 16, other: 16 };
const POI_GLYPHS = {
  // Maktab: bayroq (ko'k-oq-yashil), pediment, soat, ustunlar
  school: `
    <path d="M12 2.5 V6" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>
    <rect x="12" y="2.5" width="5" height="1.1" fill="#0099b5"/>
    <rect x="12" y="3.6" width="5" height="1.1" fill="#ffffff"/>
    <rect x="12" y="4.7" width="5" height="1.1" fill="#1eb53a"/>
    <polygon points="3.5,10.5 12,5.6 20.5,10.5" fill="#ffffff"/>
    <rect x="4.5" y="10.3" width="15" height="1.6" fill="#ffffff"/>
    <rect x="6" y="11.9" width="12" height="7" fill="#ffffff"/>
    <circle cx="12" cy="13.8" r="1.7" fill="#2563eb"/><circle cx="12" cy="13.8" r=".7" fill="#ffffff"/>
    <path d="M8.3 19 V15.4 M12 19 V15.4 M15.7 19 V15.4" stroke="#2563eb" stroke-width="1.1"/>
    <rect x="3.5" y="19" width="17" height="1.5" rx=".7" fill="#ffffff"/>`,
  // Bog'cha: ayiqcha
  kindergarten: `
    <circle cx="8.6" cy="7" r="2" fill="#92400e"/>
    <circle cx="15.4" cy="7" r="2" fill="#92400e"/>
    <circle cx="8.6" cy="7" r=".9" fill="#fde68a"/>
    <circle cx="15.4" cy="7" r=".9" fill="#fde68a"/>
    <ellipse cx="10" cy="15" rx="2.2" ry="3.4" fill="#92400e" transform="rotate(24 10 15)"/>
    <ellipse cx="14" cy="15" rx="2.2" ry="3.4" fill="#92400e" transform="rotate(-24 14 15)"/>
    <ellipse cx="12" cy="16.5" rx="4.4" ry="4.2" fill="#b45309"/>
    <ellipse cx="12" cy="17" rx="2.4" ry="2.6" fill="#fde68a"/>
    <circle cx="12" cy="10.5" r="3.9" fill="#b45309"/>
    <ellipse cx="12" cy="11.8" rx="1.9" ry="1.4" fill="#fde68a"/>
    <ellipse cx="12" cy="11.2" rx=".8" ry=".6" fill="#451a03"/>
    <circle cx="10.6" cy="9.8" r=".5" fill="#451a03"/>
    <circle cx="13.4" cy="9.8" r=".5" fill="#451a03"/>
    <ellipse cx="8.6" cy="20.3" rx="2" ry="1.1" fill="#92400e"/>
    <ellipse cx="15.4" cy="20.3" rx="2" ry="1.1" fill="#92400e"/>`,
  // Do'kon: chiziqli ayvoncha, yozuv taxtasi, deraza, eshik
  shop: `
    <polygon points="3.5,10.5 6,5 9.2,5 8.2,10.5" fill="#ffffff"/>
    <polygon points="8.2,10.5 9.2,5 12,5 11.8,10.5" fill="#ef4444"/>
    <polygon points="11.8,10.5 12,5 14.8,5 15.8,10.5" fill="#ffffff"/>
    <polygon points="15.8,10.5 14.8,5 18,5 20.5,10.5" fill="#ef4444"/>
    <circle cx="5.6" cy="10.6" r="1.35" fill="#ffffff"/><circle cx="9" cy="10.6" r="1.35" fill="#ef4444"/>
    <circle cx="12.4" cy="10.6" r="1.35" fill="#ffffff"/><circle cx="15.8" cy="10.6" r="1.35" fill="#ef4444"/>
    <circle cx="19.2" cy="10.6" r="1.35" fill="#ffffff"/>
    <rect x="5.5" y="11.2" width="13" height="8.3" fill="#ffffff"/>
    <rect x="7" y="13.2" width="4.4" height="3.4" fill="#38bdf8"/>
    <rect x="12.8" y="13.2" width="3.2" height="6.3" fill="#b45309"/>
    <circle cx="15.2" cy="16.4" r=".55" fill="#fde68a"/>`,
  // Restoran: bug'li klosh (qopqoq) va tarelka
  restaurant: `
    <path d="M9 7.2c-1.2-1.1.8-1.9 0-3.2" fill="none" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>
    <path d="M13.2 7.2c-1.2-1.1.8-1.9 0-3.2" fill="none" stroke="#ffffff" stroke-width="1.4" stroke-linecap="round"/>
    <path d="M5 17.5a7 7 0 0 1 14 0Z" fill="#ffffff"/>
    <circle cx="12" cy="9.3" r="1.3" fill="#ffffff"/>
    <rect x="3" y="18.3" width="18" height="1.7" rx=".85" fill="#ffffff"/>
    <path d="M6 21.2h12" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round" opacity=".8"/>`,
  // Usta: katta kalit va gayka
  usta: `
    <path d="M15.5 4.2a5.2 5.2 0 0 0-6.9 6.9L3 16.7a2.3 2.3 0 0 0 3.3 3.3l5.6-5.6a5.2 5.2 0 0 0 6.9-6.9l-3.2 3.2-2.8-.8-.8-2.8Z" fill="#ffffff"/>
    <polygon points="17.8,16.2 20.4,17.4 19.8,20.2 17,20.2 16.4,17.4" fill="#ffffff"/>
    <circle cx="18.1" cy="18.2" r="1.1" fill="#475569"/>`,
  // Boshqa: joylashuv belgisi
  other: '<path d="M12 21s-6.5-5.6-6.5-10.3a6.5 6.5 0 0 1 13 0C18.5 15.4 12 21 12 21Z" fill="#ffffff"/><circle cx="12" cy="10.3" r="2.4" fill="#0d9488"/>',
};
function poiOtherIcon(sub) {
  const s2 = (sub || "").toLowerCase();
  if (s2.includes("pharmacy") || s2.includes("chemist") || s2.includes("clinic") || s2.includes("hospital") || s2.includes("doctor") || s2.includes("dentist")) {
    if (s2.includes("pharmacy") || s2.includes("chemist"))
      return '<path d="M10 4h4v6h6v4h-6v6h-4v-6H4v-4h6Z" fill="#ffffff"/>';
    return '<rect x="5" y="5" width="14" height="15" rx="1.5" fill="#ffffff"/><rect x="4" y="3.2" width="16" height="2.2" rx="1" fill="#ffffff"/><path d="M11 9h2v2h2v2h-2v2h-2v-2H9v-2h2Z" fill="#dc2626"/><rect x="7" y="16.8" width="2.2" height="3.2" fill="#0d9488"/><rect x="14.8" y="16.8" width="2.2" height="3.2" fill="#0d9488"/>';
  }
  if (s2.includes("fuel"))
    return '<rect x="6.5" y="4" width="9.5" height="16" rx="1.5" fill="#ffffff"/><rect x="8.5" y="6.5" width="5.5" height="3.4" rx=".8" fill="#0d9488"/><path d="M16 8.5l3.6 2.8v5" fill="none" stroke="#ffffff" stroke-width="1.8" stroke-linecap="round"/><rect x="18.4" y="9" width="2" height="4.4" rx="1" transform="rotate(24 19.4 11.2)" fill="#ffffff"/><rect x="5.5" y="20" width="11.5" height="1.6" rx=".8" fill="#ffffff"/>';
  if (s2.includes("worship"))
    return '<circle cx="12" cy="6.6" r="1.1" fill="#ffffff"/><path d="M12 3.4v3" stroke="#ffffff" stroke-width="1.3" stroke-linecap="round"/><path d="M7.5 16.5a4.5 4.5 0 0 1 9 0Z" fill="#ffffff"/><rect x="4.2" y="9" width="1.9" height="10.5" fill="#ffffff"/><polygon points="3.9,9 5.15,5.8 6.4,9" fill="#ffffff"/><rect x="17.9" y="9" width="1.9" height="10.5" fill="#ffffff"/><polygon points="17.6,9 18.85,5.8 20.1,9" fill="#ffffff"/><rect x="5" y="16.5" width="14" height="3" fill="#ffffff"/><rect x="10.8" y="15.6" width="2.4" height="3.9" rx="1.2" fill="#0d9488"/>';
  if (s2.includes("bank") || s2.includes("atm") || s2.includes("bureau"))
    return '<polygon points="4,9.5 12,4.5 20,9.5" fill="#ffffff"/><rect x="4.5" y="9.5" width="15" height="1.5" fill="#ffffff"/><rect x="5.6" y="11.6" width="1.5" height="6" fill="#ffffff"/><rect x="8.6" y="11.6" width="1.5" height="6" fill="#ffffff"/><rect x="13.9" y="11.6" width="1.5" height="6" fill="#ffffff"/><rect x="16.9" y="11.6" width="1.5" height="6" fill="#ffffff"/><rect x="4" y="18.6" width="16" height="1.6" fill="#ffffff"/><circle cx="12" cy="14.2" r="1.6" fill="#fbbf24"/>';
  if (s2.includes("market"))
    return '<polygon points="4,12 12,6 20,12" fill="#ffffff"/><polygon points="8,12 10,7.8 13,7.8 13.6,12" fill="#0d9488"/><polygon points="15.4,12 14,7.8 16.4,7.8 18.6,12" fill="#0d9488"/><circle cx="6" cy="12.4" r="1.3" fill="#ffffff"/><circle cx="9.4" cy="12.4" r="1.3" fill="#0d9488"/><circle cx="12.8" cy="12.4" r="1.3" fill="#ffffff"/><circle cx="16.2" cy="12.4" r="1.3" fill="#0d9488"/><circle cx="19.4" cy="12.4" r="1.3" fill="#ffffff"/><rect x="6.5" y="13.6" width="11" height="6" fill="#ffffff"/><circle cx="9.4" cy="16.4" r="1.5" fill="#f59e0b"/><circle cx="13" cy="16.4" r="1.5" fill="#dc2626"/><circle cx="16.2" cy="16.4" r="1.5" fill="#2563eb"/>';
  return POI_GLYPHS.other;
}
function poiIconSVG(p) {
  const inner = p.cat === "other" ? poiOtherIcon(p.sub) : (POI_GLYPHS[p.cat] || POI_GLYPHS.other);
  return `<svg viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg">${inner}</svg>`;
}
function poiBadgeSVG(cat) {
  const inner = POI_GLYPHS[cat] || POI_GLYPHS.other;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 48 48"><circle cx="24" cy="24" r="21" fill="${POI_COLORS[cat] || "#475569"}" stroke="#ffffff" stroke-width="3"/><g transform="translate(12,12)">${inner}</g></svg>`;
}
let poiStatic = [], serverPois = [], userPois = [];
let poiEnabled = new Set(Object.keys(POI_LABELS));
try { userPois = JSON.parse(localStorage.getItem("qoqonim_user_pois_v1") || "[]"); } catch (_) {}
function saveUserPois() { try { localStorage.setItem("qoqonim_user_pois_v1", JSON.stringify(userPois)); } catch (_) {} }
const poiLayer = L.layerGroup().addTo(map);

function allPois() {
  return [...poiStatic, ...serverPois, ...userPois.filter(u => !serverPois.some(s => s.clientId === u.id))];
}
function poiIcon(p) {
  return L.divIcon({ className: "", iconSize: [34, 34], iconAnchor: [17, 17], html: `<div class="poi-badge poi-${p.cat}">${poiIconSVG(p)}</div>` });
}
function poiPopupHtml(p) {
  const lines = [];
  if (p.addr) lines.push(esc(p.addr));
  if (p.opening) lines.push("Ish vaqti: " + esc(p.opening));
  if (p.phone) lines.push(esc(p.phone));
  if (p.note) lines.push(esc(p.note));
  return `<div>
    <div class="popup-type" style="color:${POI_COLORS[p.cat] || "#475569"}">${esc(POI_LABELS[p.cat] || p.cat)}${p.sub ? " · " + esc(p.sub) : ""}</div>
    <strong style="font-size:15px">${esc(p.name || POI_LABELS[p.cat] || "Joy")}</strong>
    ${lines.map(l => `<p class="popup-note">${l}</p>`).join("")}
    <p class="popup-note">${p.source === "user" ? "Foydalanuvchi qo‘shgan" : "OpenStreetMap"}</p>
    ${p.mine ? `<div class="popup-actions"><button class="btn-delete" data-poi-delete="${p.id}">O‘chirish</button></div>` : ""}
  </div>`;
}
function renderPois() {
  poiLayer.clearLayers();
  if (mode3d) { refreshPoi3D(); return; }
  const z = map.getZoom();
  if (z < 15) return;
  const bounds = map.getBounds().pad(0.08);
  const center = map.getCenter();
  let cand = allPois().filter(p => poiEnabled.has(p.cat) && z >= POI_MINZOOM[p.cat] && bounds.contains([p.lat, p.lng]));
  if (cand.length > 450) {
    const prio = { school: 0, kindergarten: 1, restaurant: 2, usta: 3, other: 4, shop: 5 };
    cand.sort((a, b) => (prio[a.cat] - prio[b.cat]) || (haversineM(center, a) - haversineM(center, b)));
    cand = cand.slice(0, 450);
  }
  cand.forEach(p => {
    L.marker([p.lat, p.lng], { icon: poiIcon(p), keyboard: false }).bindPopup(poiPopupHtml(p)).addTo(poiLayer);
  });
}
let poiRenderTimer = null;
function scheduleRenderPois() {
  if (poiRenderTimer) clearTimeout(poiRenderTimer);
  poiRenderTimer = setTimeout(renderPois, 180);
}
map.on("zoomend moveend", scheduleRenderPois);
function updatePoiCounts() {
  Object.keys(POI_LABELS).forEach(c => {
    const el = document.getElementById("poiCount-" + c);
    if (el) el.textContent = " (" + allPois().filter(p => p.cat === c).length + ")";
  });
}
async function loadPoiDb() {
  const statusEl = document.getElementById("poiDbStatus");
  try {
    const res = await fetch("pois.json");
    if (!res.ok) throw new Error("HTTP " + res.status);
    const db = await res.json();
    poiStatic = (db.pois || []).map((a, i) => ({
      id: "osm" + i, lat: a[0], lng: a[1], cat: a[2], name: a[3] || "", sub: a[4] || "",
      addr: a[5] || "", opening: a[6] || "", phone: a[7] || "", note: "", source: "osm", mine: false,
    }));
    if (statusEl) statusEl.textContent = poiStatic.length + " joy (OSM)";
  } catch (_) {
    if (statusEl) statusEl.textContent = "Baza topilmadi";
  }
  updatePoiCounts();
  renderPois();
}
async function fetchPois() {
  try {
    const res = await apiFetch(apiUrl("/api/pois"));
    if (!res.ok) return;
    const list = await res.json();
    if (Array.isArray(list)) {
      serverPois = list.map(p => ({ ...p, source: "user" }));
      updatePoiCounts();
      renderPois();
    }
  } catch (_) {}
}
document.getElementById("poiFilters").addEventListener("click", e => {
  const b = e.target.closest("[data-poi]");
  if (!b) return;
  const c = b.dataset.poi;
  if (poiEnabled.has(c)) { poiEnabled.delete(c); b.classList.remove("active"); }
  else { poiEnabled.add(c); b.classList.add("active"); }
  renderPois();
});
document.addEventListener("click", e => {
  const d = e.target.closest("[data-poi-delete]");
  if (!d) return;
  const id = d.dataset.poiDelete;
  if (userPois.some(p => p.id === id)) {
    userPois = userPois.filter(p => p.id !== id);
    outbox = outbox.filter(o => !(o.op === "poi_create" && o.clientId === id));
  } else {
    serverPois = serverPois.filter(p => p.id !== id);
    queueOp({ op: "poi_delete", id });
  }
  saveUserPois(); saveOutbox(); syncOutbox(); renderPois();
  toast("Joy o‘chirildi.");
});
document.querySelectorAll('input[name="addKind"]').forEach(r => r.addEventListener("change", e => {
  const isPoi = e.target.value === "poi";
  document.getElementById("gaiTypeLabel").classList.toggle("hidden", isPoi);
  document.getElementById("poiTypeWrap").classList.toggle("hidden", !isPoi);
  document.getElementById("noteInput").placeholder = isPoi
    ? "Izoh (ixtiyoriy): manzil, ish vaqti, telefon…"
    : "Masalan: mashinalarni to‘xtatib tekshiryapti, harakat yo‘nalishi…";
}));
// 3D POI qatlamlari (MapLibre GeoJSON circle, kategoriya bo'yicha minzoom)
let poi3dReady = false;
function poiFeatures() {
  return allPois().map(p => ({
    type: "Feature", geometry: { type: "Point", coordinates: [p.lng, p.lat] },
    properties: { id: p.id, name: p.name || "", cat: p.cat, sub: p.sub || "", addr: p.addr || "", opening: p.opening || "", phone: p.phone || "", note: p.note || "", source: p.source || "osm", mine: p.mine ? "1" : "" },
  }));
}
function updatePoi3DFilters() {
  if (!poi3dReady || !map3d) return;
  Object.keys(POI_MINZOOM).forEach(c => {
    if (map3d.getLayer("poi-" + c)) map3d.setLayoutProperty("poi-" + c, "visibility", poiEnabled.has(c) ? "visible" : "none");
  });
}
function refreshPoi3D() {
  if (!poi3dReady || !map3d) return;
  const src = map3d.getSource("pois");
  if (src) src.setData({ type: "FeatureCollection", features: poiFeatures() });
  updatePoi3DFilters();
}
async function initPoi3D() {
  if (!map3d || poi3dReady) return;
  poi3dReady = true;
  map3d.addSource("pois", { type: "geojson", data: { type: "FeatureCollection", features: poiFeatures() } });
  for (const cat of Object.keys(POI_MINZOOM)) {
    let added = false;
    try {
      const svgUrl = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(poiBadgeSVG(cat));
      const svgImg = await new Promise((resolve, reject) => {
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = reject;
        im.src = svgUrl;
      });
      const cnv = document.createElement("canvas");
      cnv.width = cnv.height = 48;
      cnv.getContext("2d").drawImage(svgImg, 0, 0, 48, 48);
      const idata = cnv.getContext("2d").getImageData(0, 0, 48, 48);
      if (!map3d.hasImage("poi-icon-" + cat)) map3d.addImage("poi-icon-" + cat, { width: 48, height: 48, data: new Uint8ClampedArray(idata.data) });
      map3d.addLayer({
        id: "poi-" + cat, type: "symbol", source: "pois", minzoom: POI_MINZOOM[cat],
        filter: ["==", ["get", "cat"], cat],
        layout: { "icon-image": "poi-icon-" + cat, "icon-size": 0.72, "icon-allow-overlap": true, "icon-ignore-placement": true },
      });
      added = true;
    } catch (_) {}
    if (!added) {
      map3d.addLayer({
        id: "poi-" + cat, type: "circle", source: "pois", minzoom: POI_MINZOOM[cat],
        filter: ["==", ["get", "cat"], cat],
        paint: { "circle-radius": 10, "circle-color": POI_COLORS[cat], "circle-stroke-width": 2.5, "circle-stroke-color": "#ffffff", "circle-opacity": 0.95 },
      });
    }
  }
  map3d.on("click", e => {
    if (adding) return;
    const hits = map3d.queryRenderedFeatures(e.point, { layers: Object.keys(POI_MINZOOM).map(c => "poi-" + c).filter(id => map3d.getLayer(id)) });
    if (!hits.length) return;
    const p = hits[0].properties;
    new maplibregl.Popup({ offset: 14 }).setLngLat(e.lngLat)
      .setHTML(poiPopupHtml({ ...p, mine: p.mine === "1" })).addTo(map3d);
  });
  updatePoi3DFilters();
}

// ---------- Boshlash (sozlamalar tiklanadi) ----------
if (appSettings.filter) {
  activeFilter = appSettings.filter;
  document.querySelectorAll("#filters .chip").forEach(c => c.classList.toggle("active", c.dataset.filter === activeFilter));
}
document.getElementById("followToggle").checked = appSettings.follow !== false;
heading3dMode = !!appSettings.heading3d;
document.getElementById("headingToggle").checked = heading3dMode;
document.getElementById("followToggle").addEventListener("change", e => saveSettings({ follow: e.target.checked }));
document.getElementById("soundToggle").checked = appSettings.sound !== false;
document.getElementById("soundToggle").addEventListener("change", e => saveSettings({ sound: e.target.checked }));
document.getElementById("voiceToggle").checked = !!appSettings.voice;
document.getElementById("voiceToggle").addEventListener("change", e => saveSettings({ voice: e.target.checked }));
if (appSettings.speedMode) {
  document.getElementById("speedLimitSelect").value = appSettings.speedMode;
  manualSpeedLimit = appSettings.speedMode === "auto" ? null : +appSettings.speedMode;
}
if (gpsBest && !myPos) {
  myPos = { lat: gpsBest.lat, lng: gpsBest.lng, heading: null, accuracy: gpsBest.accuracy, speed: null, speedKmh: 0 };
  dispPos = { ...myPos }; animFrom = { ...myPos }; animTo = { ...myPos };
  userMarker = L.marker([myPos.lat, myPos.lng], { icon: userIcon(null) }).bindPopup("Oxirgi aniq joylashuv").addTo(map);
  accuracyCircle = L.circle([myPos.lat, myPos.lng], { radius: gpsBest.accuracy || 20, color: "#2563eb", weight: 1, fillOpacity: .08 }).addTo(map);
  const mc = document.getElementById("myCoords");
  if (mc) mc.textContent = `Oxirgi aniq joy: ${myPos.lat.toFixed(5)}, ${myPos.lng.toFixed(5)} · aniqlik ~${Math.round(gpsBest.accuracy || 0)} m`;
}
renderMarkers();
renderList();
loadSpeedDb();
loadPoiDb();
syncFromServer();
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1")) {
  navigator.serviceWorker.register("service-worker.js").catch(() => {});
}
if (appSettings.hudMirror) document.getElementById("hudMode").classList.add("mirrored");
if (appSettings.antiRadar) {
  const tgl = document.getElementById("antiRadarToggle");
  tgl.checked = true;
  tgl.dispatchEvent(new Event("change"));
}
if (appSettings.night) setNight(true, false);
syncNightTiles();
if (appSettings.mode3d || new URLSearchParams(location.search).has("3d")) setMode3D(true);

