/* Padoru Nero Christmas Theme for CF-Server-Monitor
 * Data rules (theme-develop.md / theme-ai-prompt.md):
 *  - GET /api/config once, GET /api/servers once on home entry; realtime via WS batchUpdate only.
 *  - Detail: GET /api/server?id= + GET /api/history/all?id=&hours= + WS subscribe=<id>.
 *  - No REST polling. visibilitychange closes WS; on return one REST refresh then reconnect.
 *  - ?demo=1 renders local mock data for preview only (no network).
 */
(function () {
"use strict";
const $ = (s, el) => (el || document).querySelector(s);
const DEMO = new URLSearchParams(location.search).get("demo") === "1" || location.protocol === "file:";
const metaBase = document.querySelector('meta[name="apiBase"]');
const API_BASES = (metaBase && metaBase.content ? metaBase.content.split(",") : [location.origin])
  .map(s => s.trim().replace(/\/$/, "")).filter(Boolean);

const state = {
  config: null, servers: [], stats: null, sysConfig: {},
  baseOf: {},           // serverId -> api base
  route: { name: "home", id: null },
  detail: null, history: [], hours: 6,
  wsList: [], wsPaused: false, reconnects: 0, renderTimer: null,
  search: "", group: "", sort: "default",
  layout: localStorage.getItem("nero_layout") || "list",
  snow: (() => { const p = localStorage.getItem("nero_snow"); return p === null ? !matchMedia("(prefers-reduced-motion: reduce)").matches : p === "1"; })(),
  lang: "zh",
};
const I18N = {
  zh: { total:"服务器总数", online:"在线", offline:"离线", down:"总下行", up:"总上行",
    mem:"内存", disk:"磁盘", load:"负载", uptime:"在线", traffic:"累计流量", flow:"流量",
    downSpeed:"下行", upSpeed:"上行",
    monthTraffic:"本月流量", expire:"到期", free:"免费", cost:"费用", lastSeen:"最后上报",
    back:"← 返回列表", cpuMem:"CPU / 内存", net:"网络速率", ping:"三网延迟", loss:"三网丢包",
    timeout:"超时", snowOn:"❄ 雪花：开", snowOff:"❄ 雪花：关", dark:"🌙 深色", light:"☀ 浅色",
    grid:"▦ 网格", list:"☰ 列表", threeNet:"三网延迟 · 丢包（近2小时）", pingShort:"延迟", lossShort:"丢包" },
  en: { total:"Servers", online:"Online", offline:"Offline", down:"Total ↓", up:"Total ↑",
    mem:"Memory", disk:"Disk", load:"Load", uptime:"Uptime", traffic:"Traffic", flow:"Traffic",
    downSpeed:"Down", upSpeed:"Up",
    monthTraffic:"Monthly traffic", expire:"Expires", free:"Free", cost:"Cost", lastSeen:"Last seen",
    back:"← Back", cpuMem:"CPU / Memory", net:"Network", ping:"Latency", loss:"Packet loss",
    timeout:"Timeout", snowOn:"❄ Snow: On", snowOff:"❄ Snow: Off", dark:"🌙 Dark", light:"☀ Light",
    grid:"▦ Grid", list:"☰ List", threeNet:"Latency · Loss (last 2h)", pingShort:"Latency", lossShort:"Loss" },
};
const t = k => (I18N[state.lang] || I18N.zh)[k] || k;
const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c =>
  ({ "&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;" }[c]));
const num = v => (typeof v === "number" && isFinite(v) ? v : (parseFloat(v) || 0));
const pct = (used, total) => total > 0 ? Math.min(100, Math.max(0, used / total * 100)) : 0;
const isOnline = s => Date.now() - num(s.last_updated) < 5 * 60 * 1000;

function fmtBytes(b) {
  b = num(b); if (!b) return "0 B";
  const u = ["B","KB","MB","GB","TB","PB"]; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(b >= 100 ? 0 : b >= 10 ? 1 : 2) + " " + u[i];
}
const fmtSpeed = b => fmtBytes(b) + "/s";
function fmtBytes1(b) {
  b = num(b); if (!b) return "0.0 B";
  const u = ["B","KB","MB","GB","TB","PB"]; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(1) + " " + u[i];
}
function fmtTrafficPair(used, limit) {
  return fmtBytes1(used) + "/" + fmtBytes1(limit);
}
function fmtMemGB(mb) {
  return (num(mb) / 1024).toFixed(1) + " GB";
}
function fmtMB(mb) { // ram/disk are MB
  mb = num(mb);
  if (mb >= 1024 * 1024) return (mb / 1024 / 1024).toFixed(2) + " TB";
  if (mb >= 1024) return (mb / 1024).toFixed(mb >= 10240 ? 0 : 1) + " GB";
  return Math.round(mb) + " MB";
}
function fmtUptime(boot) {
  const b = num(boot); if (!b) return "-";
  let s = Math.max(0, (Date.now() - b) / 1000);
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600), m = Math.floor((s - h * 3600) / 60);
  return d > 0 ? d + "d " + h + "h" : h > 0 ? h + "h " + m + "m" : m + "m";
}
function fmtAgo(ts) {
  const s = Math.max(0, (Date.now() - num(ts)) / 1000);
  if (s < 60) return Math.floor(s) + "s ago";
  if (s < 3600) return Math.floor(s / 60) + "m ago";
  if (s < 86400) return Math.floor(s / 3600) + "h ago";
  return Math.floor(s / 86400) + "d ago";
}
function pingVal(v, unit) { // false/undefined = not configured (hide), null = timeout, 0 = valid
  if (v === false || v === undefined) return null;
  if (v === null) return t("timeout");
  return Math.round(num(v) * 10) / 10 + unit;
}
function priceText(s) {
  const p = String(s.price == null ? "" : s.price).trim();
  if (p === "") return null;
  if (p === "0" || p === "-1") return t("free");
  const cycle = { month:"/月", monthly:"/月", year:"/年", yearly:"/年", quarter:"/季", week:"/周", day:"/天" }[String(s.billing_cycle || "").toLowerCase()] || "";
  return (s.currency || "¥") + p + cycle;
}
function expireText(s) {
  if (!s.expire_date) return null;
  const days = Math.ceil((new Date(s.expire_date).getTime() - Date.now()) / 86400000);
  return s.expire_date + (isFinite(days) ? " (" + (days >= 0 ? days + "d" : "expired") + ")" : "");
}
function gpuList(s) {
  let g = s.gpu_info;
  if (typeof g === "string") { try { g = JSON.parse(g); } catch (e) { return []; } }
  return Array.isArray(g) ? g : [];
}
function parseTrafficLimit(v) { // returns bytes, 0 = no limit
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") return isFinite(v) && v > 0 ? v * 1073741824 : 0; // plain numbers are GB
  const str = String(v).trim().toLowerCase();
  if (!str || /^(unlimited|none|inf|∞|不限|无限制|无限|-1|0)$/.test(str)) return 0;
  const m = str.match(/^([0-9]+(?:\.[0-9]+)?)\s*(tib|tb|t|gib|gb|g|mib|mb|m|kib|kb|k|b)?$/);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  if (!(n > 0)) return 0;
  const unit = m[2];
  if (!unit) return n * 1073741824;
  const mult = { b:1, k:1024, kb:1024, kib:1024, m:1048576, mb:1048576, mib:1048576,
    g:1073741824, gb:1073741824, gib:1073741824, t:1099511627776, tb:1099511627776, tib:1099511627776 };
  return n * mult[unit];
}
function trafficUsedBytes(s) {
  let rx = s.net_rx_monthly, tx = s.net_tx_monthly;
  if (rx == null && tx == null) { rx = s.net_rx; tx = s.net_tx; }
  rx = num(rx); tx = num(tx);
  const type = String(s.traffic_calc_type || "total").toLowerCase();
  if (type === "dl" || type === "down") return rx;
  if (type === "ul" || type === "up") return tx;
  if (type === "max") return Math.max(rx, tx);
  return rx + tx;
}
function trafficInfo(s) {
  const limit = parseTrafficLimit(s.traffic_limit);
  return limit > 0 ? { used: trafficUsedBytes(s), limit: limit } : null;
}

/* ---------- auth / http ---------- */
function authHeaders(extra) {
  const h = Object.assign({}, extra || {});
  const jwt = localStorage.getItem("jwt_token");
  if (jwt) h["Authorization"] = "Bearer " + jwt;
  const verified = localStorage.getItem("turnstile_verified");
  if (verified && state.config && state.config.turnstile_enabled) h["X-Turnstile-Verified"] = verified;
  return h;
}
async function api(base, path, opts) {
  opts = opts || {};
  const res = await fetch(base + path, { headers: authHeaders(opts.headers), method: opts.method || "GET" });
  if (res.status === 401) { localStorage.removeItem("jwt_token"); gotoLogin(base); throw new Error("401"); }
  if (res.status === 403) { localStorage.removeItem("turnstile_verified"); throw Object.assign(new Error("403"), { status: 403 }); }
  if (!res.ok) throw new Error("HTTP " + res.status + " " + path);
  return res.json();
}
function gotoLogin(base) {
  showOverlay("需要登录", "这个站点不是公开的，尼禄带你去后台登录一下，登录完回来就能看啦。", [
    { text: "去登录", href: (base || API_BASES[0]) + "/admin#/admin" },
  ]);
}
function showOverlay(title, text, actions) {
  $("#overlayTitle").textContent = title;
  $("#overlayText").textContent = text || "";
  const box = $("#overlayActions"); box.innerHTML = "";
  (actions || []).forEach(a => {
    const el = document.createElement(a.href ? "a" : "button");
    el.className = "overlay-btn" + (a.ghost ? " ghost" : "");
    el.textContent = a.text;
    if (a.href) el.href = a.href;
    if (a.onClick) el.onclick = a.onClick;
    box.appendChild(el);
  });
  $("#overlay").hidden = false;
}
const hideOverlay = () => { $("#overlay").hidden = true; $("#turnstileBox").innerHTML = ""; };
function showBanner(text, btnText, onClick) {
  const b = $("#banner");
  b.innerHTML = "<span>" + esc(text) + "</span>";
  if (btnText) {
    const btn = document.createElement("button");
    btn.textContent = btnText; btn.onclick = () => { b.hidden = true; onClick && onClick(); };
    b.appendChild(btn);
  }
  b.hidden = false;
}

/* ---------- snow + lights ---------- */
const snowCanvas = $("#snow"), snowCtx = snowCanvas.getContext("2d");
let flakes = [], snowRunning = false;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const motionConsent = !reducedMotion || localStorage.getItem("nero_snow") === "1"; // explicit snow-on = motion consent

/* Pre-rendered crystal snowflake sprites (6 designs x dark/light) */
function makeFlakeSprite(color, variant) {
  const S = 112, c = document.createElement("canvas");
  c.width = c.height = S;
  const x = c.getContext("2d");
  x.translate(S / 2, S / 2);
  x.strokeStyle = color; x.fillStyle = color;
  x.lineCap = "round"; x.lineJoin = "round";
  x.shadowColor = color; x.shadowBlur = 5;
  const R = S * 0.44;
  const branchAt = [0.38, 0.58, 0.78];
  for (let arm = 0; arm < 6; arm++) {
    x.save(); x.rotate(arm * Math.PI / 3);
    x.lineWidth = 4.2;
    x.beginPath(); x.moveTo(0, 0); x.lineTo(0, -R); x.stroke();
    branchAt.forEach((f, i) => {
      const y = -R * f, len = R * (0.34 - i * 0.07) * (variant % 2 ? 1.12 : 0.92);
      const ang = (variant % 3 === 0 ? 0.72 : variant % 3 === 1 ? 0.58 : 0.84);
      x.lineWidth = 3.2 - i * 0.5;
      for (const dir of [-1, 1]) {
        x.beginPath(); x.moveTo(0, y);
        x.lineTo(dir * Math.sin(ang) * len, y - Math.cos(ang) * len);
        x.stroke();
        if (variant >= 3 && i < 2) { // second-order twigs on fancy flakes
          const mx = dir * Math.sin(ang) * len * 0.55, my = y - Math.cos(ang) * len * 0.55;
          x.lineWidth = 1.8;
          x.beginPath(); x.moveTo(mx, my);
          x.lineTo(mx + dir * len * 0.16, my - len * 0.30);
          x.stroke();
        }
      }
    });
    // tip diamond
    x.save(); x.translate(0, -R); x.rotate(Math.PI / 4);
    const d = variant % 2 ? 5.5 : 4;
    x.fillRect(-d / 2, -d / 2, d, d); x.restore();
    x.restore();
  }
  // center hexagon
  x.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = i * Math.PI / 3 + Math.PI / 6, r = variant % 2 ? 8 : 6;
    i ? x.lineTo(Math.cos(a) * r, Math.sin(a) * r) : x.moveTo(Math.cos(a) * r, Math.sin(a) * r);
  }
  x.closePath(); x.lineWidth = 3; x.stroke();
  x.beginPath(); x.arc(0, 0, 2.6, 0, Math.PI * 2); x.fill();
  return c;
}
const flakeSprites = {
  dark: Array.from({ length: 6 }, (_, v) => makeFlakeSprite("#ffffff", v)),
  light: Array.from({ length: 6 }, (_, v) => makeFlakeSprite("#8fb8dd", v)),
};
function sizeSnow() {
  snowCanvas.width = innerWidth; snowCanvas.height = innerHeight;
  const count = Math.min(150, Math.floor(innerWidth / 10));
  flakes = Array.from({ length: count }, () => {
    const depth = Math.random(); // 0 far .. 1 near
    return {
      x: Math.random() * innerWidth, y: Math.random() * innerHeight,
      size: 7 + depth * depth * 21, depth,
      vy: .35 + depth * 1.15,
      sway: .5 + Math.random() * 1.3, phase: Math.random() * Math.PI * 2,
      a: .32 + depth * .5,
      rot: Math.random() * Math.PI * 2,
      vr: (Math.random() - .5) * .012,
      sprite: Math.floor(Math.random() * 6),
    };
  });
}
function snowLoop(ts) {
  if (!snowRunning) return;
  snowCtx.clearRect(0, 0, snowCanvas.width, snowCanvas.height);
  const sprites = flakeSprites[document.body.classList.contains("light") ? "light" : "dark"];
  for (const f of flakes) {
    f.y += f.vy; f.x += Math.sin(ts / 1100 + f.phase) * f.sway * .4;
    f.rot += f.vr;
    if (f.y > innerHeight + 24) { f.y = -24; f.x = Math.random() * innerWidth; }
    if (f.x > innerWidth + 24) f.x = -24; if (f.x < -24) f.x = innerWidth + 24;
    const twinkle = .82 + .18 * Math.sin(ts / 700 + f.phase * 3);
    snowCtx.globalAlpha = f.a * twinkle;
    if (f.size < 11) { // far flakes: soft dots
      snowCtx.fillStyle = document.body.classList.contains("light") ? "#a9cbe9" : "#fff";
      snowCtx.beginPath(); snowCtx.arc(f.x, f.y, f.size / 4.5, 0, Math.PI * 2); snowCtx.fill();
    } else {
      snowCtx.save();
      snowCtx.translate(f.x, f.y); snowCtx.rotate(f.rot);
      snowCtx.drawImage(sprites[f.sprite], -f.size / 2, -f.size / 2, f.size, f.size);
      snowCtx.restore();
    }
  }
  snowCtx.globalAlpha = 1;
  requestAnimationFrame(snowLoop);
}
function applySnow() {
  const on = state.snow; // explicit toggle overrides prefers-reduced-motion
  document.body.classList.toggle("motion-on", on);
  $("#snowToggle").textContent = state.snow ? t("snowOn") : t("snowOff");
  snowCanvas.style.display = on ? "" : "none";
  if (on && !snowRunning) { snowRunning = true; sizeSnow(); requestAnimationFrame(snowLoop); }
  if (!on) snowRunning = false;
}
function makeLights() {
  const colors = ["#ffd452", "#ff6b7a", "#74c0fc", "#ffb3c6", "#6ee7a0"];
  const box = $("#lights");
  const w = Math.max(360, innerWidth);
  const n = Math.max(14, Math.floor(w / 62));
  const step = w / n;
  let path = "M 0 2";
  let bulbs = "";
  for (let i = 0; i < n; i++) {
    const x1 = i * step, x2 = (i + 1) * step, xm = (x1 + x2) / 2;
    const sag = 13 + (i % 2 ? 3 : 0);
    path += " Q " + xm.toFixed(1) + " " + sag + " " + x2.toFixed(1) + " 2";
    const c = colors[i % colors.length];
    const bx = (xm / w * 100).toFixed(2);
    const by = Math.round(sag * 0.56 + 1);
    bulbs += '<span class="bulb-node" style="left:' + bx + '%;top:' + by + 'px;background:' + c +
      ';box-shadow:0 0 11px 2px ' + c + ';animation-delay:' + ((i * .21) % 1.8).toFixed(2) + 's"></span>';
  }
  const wireColor = document.body.classList.contains("light") ? "rgba(42,68,52,.42)" : "rgba(220,240,228,.28)";
  box.innerHTML = '<svg class="lights-wire" viewBox="0 0 ' + w + ' 26" preserveAspectRatio="none">' +
    '<path d="' + path + '" fill="none" stroke="' + wireColor + '" stroke-width="1.6"/></svg>' + bulbs;
}
addEventListener("resize", () => { if (snowRunning) sizeSnow(); makeLights(); drawCharts(); });
makeLights();

/* ---------- nero easter egg ---------- */
let neroSpinning = motionConsent;
function applyNero() {
  $("#neroImg").src = neroSpinning ? "assets/nero-spin.gif" : "assets/nero-front.webp";
}
const BUBBLES = ["Padoru Padoru!", "圣诞快乐！🎄", "服务器都乖乖的吗？", "哼哼，余的圣诞树最漂亮！", "雪花飘飘~ ❄"];
let bubbleIdx = 0, bubbleTimer = null;
$("#neroBtn").addEventListener("click", () => {
  neroSpinning = !neroSpinning; applyNero();
  const b = $("#neroBubble");
  b.textContent = BUBBLES[bubbleIdx++ % BUBBLES.length];
  b.classList.add("show");
  clearTimeout(bubbleTimer);
  bubbleTimer = setTimeout(() => b.classList.remove("show"), 2200);
});
if (!motionConsent) applyNero();

/* ---------- theme / layout toggles ---------- */
function applyColorMode(mode) {
  document.body.classList.toggle("light", mode === "light");
  $("#themeToggle").textContent = mode === "light" ? t("dark") : t("light");
  localStorage.setItem("nero_color", mode);
  makeLights();
  if (state.route.name === "home" && state.servers.length) renderHome();
  else drawCharts();
}
$("#themeToggle").addEventListener("click", () =>
  applyColorMode(document.body.classList.contains("light") ? "dark" : "light"));
$("#snowToggle").addEventListener("click", () => {
  state.snow = !state.snow;
  localStorage.setItem("nero_snow", state.snow ? "1" : "0");
  if (state.snow && !neroSpinning) { neroSpinning = true; applyNero(); }
  applySnow();
});
$("#layoutToggle").addEventListener("click", () => {
  state.layout = state.layout === "grid" ? "list" : "grid";
  localStorage.setItem("nero_layout", state.layout);
  renderHome();
});
$("#search").addEventListener("input", e => { state.search = e.target.value.trim().toLowerCase(); renderHome(); });
$("#groupFilter").addEventListener("change", e => { state.group = e.target.value; renderHome(); });
$("#sortSel").addEventListener("change", e => { state.sort = e.target.value; renderHome(); });

/* ---------- rendering: home ---------- */
function lineNames() {
  const c = state.config || {};
  return [
    ["ct", c.custom_ct_name || "电信", "#e03131"], ["cu", c.custom_cu_name || "联通", "#1971c2"],
    ["cm", c.custom_cm_name || "移动", "#2b8a3e"], ["bd", c.custom_bd_name || "BGP", "#e8a13a"],
  ];
}
function renderStats() {
  const st = state.stats || {};
  const total = st.total != null ? st.total : state.servers.length;
  const online = st.online != null ? st.online : state.servers.filter(isOnline).length;
  const offline = st.offline != null ? st.offline : total - online;
  $("#stats").innerHTML =
    '<div class="stat"><b>' + total + '</b><i>🎁 ' + t("total") + '</i></div>' +
    '<div class="stat"><b><span class="dot" style="background:#2fbf71;box-shadow:0 0 8px #2fbf71"></span>' + online + '</b><i>' + t("online") + '</i></div>' +
    '<div class="stat"><b><span class="dot" style="background:#e03546"></span>' + offline + '</b><i>' + t("offline") + '</i></div>' +
    '<div class="stat"><b><span class="speed-arrow">↓</span>' + fmtSpeed(st.globalSpeedIn) + '</b><i>' + t("down") + '</i></div>' +
    '<div class="stat"><b><span class="speed-arrow">↑</span>' + fmtSpeed(st.globalSpeedOut) + '</b><i>' + t("up") + '</i></div>';
}
function meter(label, used, total, text) {
  const p = pct(used, total);
  const cls = p >= 90 ? "hot" : p >= 75 ? "warn" : "";
  const val = (text ? '<span class="meter-main">' + text + "</span> · " : "") + p.toFixed(1) + "%";
  return '<div class="meter"><div class="meter-row"><span>' + label + '</span><b>' +
    val + '</b></div><div class="bar ' + cls +
    '"><i style="width:' + p.toFixed(1) + '%"></i></div></div>';
}
function latColor(v) {
  const light = document.body.classList.contains("light");
  if (v === null) return light ? "#d92b3a" : "#ff6b7a";
  if (v < 80) return light ? "#1f8a4c" : "#40c074";
  if (v < 160) return light ? "#1971c2" : "#5cb3ff";
  if (v < 300) return light ? "#d97706" : "#f5b921";
  return light ? "#d92b3a" : "#ff6b7a";
}
function lossColor(v) {
  const light = document.body.classList.contains("light");
  if (v === null) return light ? "#d92b3a" : "#ff6b7a";
  if (v === 0) return light ? "#1f8a4c" : "#40c074";
  if (v < 10) return light ? "#d97706" : "#f5b921";
  return light ? "#d92b3a" : "#ff6b7a";
}
function blockStrip(points, key, kind, timeout) {
  const last = points.slice(-20);
  const cells = Array.from({ length: 20 }, (_, i) => last[i - (20 - last.length)] || null);
  return '<div class="blk-strip">' + cells.map(p => {
    const v = p && typeof p[key] === "number" ? p[key] : null;
    if (v === null) {
      if (kind === "loss" && timeout) return '<span class="blk" style="background:' + lossColor(null) + '"></span>';
      return '<span class="blk blk-empty"></span>';
    }
    const color = kind === "loss" ? lossColor(v) : latColor(v);
    const when = p.ts || p.timestamp;
    const title = (when ? new Date(when).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) + " · " : "") +
      (kind === "loss" ? v + "%" : Math.round(v) + "ms");
    return '<span class="blk" data-tip="' + title + '" style="background:' + color + ';color:' + color + '"></span>';
  }).join("") + "</div>";
}
function sparkline(s) {
  // Mikus-style three-net box: one row per line, name / latency / loss on top,
  // latency block strip + loss block strip (20 samples each) below.
  if (state.sysConfig.show_three_net_details !== true) return "";
  const lines = lineNames().filter(([k]) => s["ping_" + k] !== false && s["ping_" + k] !== undefined);
  if (!lines.length) return "";
  const pingPts = Array.isArray(s.ping) ? s.ping : [];
  const lossPts = Array.isArray(s.loss) ? s.loss : [];
  const rows = lines.map(([k, name]) => {
    const pv = s["ping_" + k], lv = s["loss_" + k];
    const timeout = pv === null;
    const latHtml = timeout
      ? '<b class="net-timeout">' + t("timeout") + "</b>"
      : '<b style="color:' + latColor(num(pv)) + '">' + Math.round(num(pv)) + "<small> ms</small></b>";
    const lossHtml = lv === false || lv === undefined ? "<span></span>"
      : '<b style="color:' + lossColor(lv === null ? null : num(lv)) + '">' +
        (lv === null ? "100" : Math.round(num(lv) * 10) / 10) + "<small> %</small></b>";
    return '<div class="net-row"><div class="net-line"><div class="net-ping"><span class="net-name">' + esc(name) + "</span>" +
      latHtml + '</div><div class="net-loss">' + lossHtml + '</div></div><div class="net-strips">' +
      blockStrip(pingPts, k, "ping", timeout) + blockStrip(lossPts, k, "loss", timeout) +
      "</div></div>";
  }).join("");
  return '<div class="net-box"><div class="net-tip" aria-hidden="true"></div>' + rows + "</div>";
}
function pingRow(s) {
  const items = [];
  for (const [k, name] of lineNames()) {
    const pv = pingVal(s["ping_" + k], "ms"), lv = pingVal(s["loss_" + k], "%");
    if (pv !== null) items.push("<span>" + esc(name) + " <b>" + pv + "</b>" + (lv !== null ? " / " + lv : "") + "</span>");
  }
  return items.length ? '<div class="ping-row">' + items.join("") + "</div>" : "";
}
function cardHTML(s) {
  const on = isOnline(s);
  const isList = state.layout === "list";
  const region = String(s.region || "").toLowerCase();
  const flag = /^[a-z]{2}$/.test(region)
    ? '<img class="flag" src="/flags/' + region + '.svg" alt="' + esc(region.toUpperCase()) + '" onerror="this.remove()">'
    : "";
  const tags = String(s.tags || "").split(",").map(x => x.trim()).filter(Boolean)
    .map(x => '<span class="tag">' + esc(x) + "</span>").join("");
  const meta = [s.server_group, s.region, s.os, s.arch].filter(Boolean).map(esc).join(" · ");
  const price = state.sysConfig.show_price === false ? null : priceText(s);
  const expire = state.sysConfig.show_expire === false ? null : expireText(s);
  const traffic = trafficInfo(s);
  const trafficCumulative = "↓" + fmtBytes(s.net_rx) + " ↑" + fmtBytes(s.net_tx);
  const kv = [];
  kv.push([t("upSpeed"), fmtSpeed(s.net_out_speed)]);
  kv.push([t("downSpeed"), fmtSpeed(s.net_in_speed)]);
  if (!traffic) kv.push([t("traffic"), trafficCumulative]);
  kv.push([t("load"), esc(s.load_avg || "-")]);
  kv.push([t("uptime"), on ? fmtUptime(s.boot_time) : t("lastSeen") + " " + fmtAgo(s.last_updated)]);
  if (price) kv.push([t("cost"), esc(price)]);
  if (expire) kv.push([t("expire"), esc(expire)]);
  const sp = sparkline(s);
  const netHtml = sp || pingRow(s);
  const sideHtml = netHtml;
  const metersHtml = '<div class="meter-grid">' +
    meter("CPU", num(s.cpu), 100, (s.cpu_cores ? s.cpu_cores + "C" : "")) +
    meter(t("mem"), num(s.ram_used), num(s.ram_total), fmtMemGB(s.ram_used) + "/" + fmtMemGB(s.ram_total)) +
    meter(t("disk"), num(s.disk_used), num(s.disk_total), fmtMB(s.disk_used) + "/" + fmtMB(s.disk_total)) +
    (traffic ? meter(t("flow"), traffic.used, traffic.limit, fmtTrafficPair(traffic.used, traffic.limit)) : "") +
    "</div>";
  return '<article class="card' + (on ? "" : " offline") + '" data-id="' + esc(s.id) + '" tabindex="0" role="button">' +
    '<div class="card-head">' + flag + '<div class="card-name">' + esc(s.name || s.id) + "</div>" +
    '<span class="status ' + (on ? "on" : "off") + '"><span class="bulb"></span>' + (on ? t("online") : t("offline")) + "</span></div>" +
    '<div class="card-meta"><span>' + meta + "</span>" + tags + "</div>" +
    '<div class="card-body' + (sideHtml ? "" : " no-net") + '"><div class="card-primary">' +
    metersHtml +
    '<div class="card-kv">' + kv.map(([k, v]) => "<div><span>" + k + "</span><b>" + v + "</b></div>").join("") + "</div>" +
    "</div>" + (sideHtml ? '<div class="card-side">' + sideHtml + "</div>" : "") + "</div></article>";
}
function visibleServers() {
  let list = state.servers.slice();
  if (state.group) list = list.filter(s => (s.server_group || "") === state.group);
  if (state.search) list = list.filter(s =>
    [s.name, s.server_group, s.region, s.os, s.tags].join(" ").toLowerCase().includes(state.search));
  const by = {
    name: (a, b) => String(a.name).localeCompare(String(b.name)),
    cpu: (a, b) => num(b.cpu) - num(a.cpu),
    mem: (a, b) => pct(b.ram_used, b.ram_total) - pct(a.ram_used, a.ram_total),
    expire: (a, b) => String(a.expire_date || "9999").localeCompare(String(b.expire_date || "9999")),
    default: (a, b) => (num(a.sort_order) - num(b.sort_order)) || String(a.name).localeCompare(String(b.name)),
  }[state.sort];
  return list.sort(by);
}
function renderHome() {
  renderStats();
  $("#layoutToggle").textContent = state.layout === "grid" ? t("list") : t("grid");
  const cards = $("#cards");
  cards.className = "cards" + (state.layout === "list" ? " list" : "");
  const list = visibleServers();
  cards.innerHTML = list.map(cardHTML).join("");
  $("#empty").hidden = list.length > 0;
  cards.querySelectorAll(".card").forEach(el => {
    const go = () => { location.hash = "#/server/" + encodeURIComponent(el.dataset.id); };
    el.addEventListener("click", go);
    el.addEventListener("keydown", e => { if (e.key === "Enter") go(); });
  });
  const groups = [...new Set(state.servers.map(s => s.server_group).filter(Boolean))];
  const sel = $("#groupFilter"), cur = sel.value;
  sel.innerHTML = '<option value="">' + (state.lang === "en" ? "All groups" : "全部分组") + "</option>" +
    groups.map(g => '<option value="' + esc(g) + '">' + esc(g) + "</option>").join("");
  sel.value = groups.includes(cur) ? cur : "";
}
$("#cards").addEventListener("mouseover", e => {
  const blk = e.target.closest(".blk[data-tip]");
  if (!blk) return;
  const box = blk.closest(".net-box");
  const tip = box && box.querySelector(".net-tip");
  if (!tip) return;
  tip.textContent = blk.dataset.tip;
  const br = box.getBoundingClientRect(), r = blk.getBoundingClientRect();
  const x = r.left - br.left + r.width / 2 - tip.offsetWidth / 2;
  const left = Math.max(6, Math.min(br.width - tip.offsetWidth - 6, x));
  const top = Math.max(4, r.top - br.top - tip.offsetHeight - 6);
  tip.style.left = left + "px";
  tip.style.top = top + "px";
  tip.classList.add("show");
});
$("#cards").addEventListener("mouseout", e => {
  const blk = e.target.closest(".blk[data-tip]");
  if (blk) {
    const next = e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest(".blk[data-tip]");
    if (!next || next.closest(".net-box") !== blk.closest(".net-box")) {
      const box = blk.closest(".net-box");
      const tip = box && box.querySelector(".net-tip");
      if (tip) tip.classList.remove("show");
    }
  }
  const box = e.target.closest(".net-box");
  if (box && (!e.relatedTarget || !box.contains(e.relatedTarget)) && state.pendingRender) {
    state.pendingRender = false;
    if (state.route.name === "home") renderHome();
  }
});

/* ---------- rendering: detail ---------- */
const RANGES = [[0.167, "实时"], [1, "1小时"], [6, "6小时"], [24, "1天"], [168, "7天"]];
function infoItem(label, value) {
  return value === null || value === undefined || value === "" ? "" :
    '<div class="info"><span>' + label + "</span><b>" + esc(value) + "</b></div>";
}
function renderDetail() {
  const s = state.detail; if (!s) return;
  const on = isOnline(s);
  const region = String(s.region || "").toLowerCase();
  const flag = /^[a-z]{2}$/.test(region)
    ? '<img class="flag" src="/flags/' + region + '.svg" alt="" onerror="this.remove()">' : "";
  const gpus = gpuList(s).map(g => g.name + (g.info != null ? " · " + g.info + "%" : "")).join("；");
  const price = priceText(s), expire = expireText(s);
  const pingItems = lineNames().map(([k, name]) => {
    const pv = pingVal(s["ping_" + k], "ms"), lv = pingVal(s["loss_" + k], "%");
    return pv === null ? "" : infoItem(name + " " + t("pingShort") + " / " + t("lossShort"), pv + (lv !== null ? " / " + lv : ""));
  }).join("");
  const sysPanel =
    infoItem("系统", s.os) + infoItem("架构", s.arch) + infoItem("内核", s.kernel_version) +
    infoItem("CPU 型号", s.cpu_info) + infoItem("核心数", s.cpu_cores ? s.cpu_cores + " cores" : "") +
    infoItem("当前 CPU", num(s.cpu).toFixed(1) + "%") +
    infoItem(t("mem"), fmtMemGB(s.ram_used) + " / " + fmtMemGB(s.ram_total) + " (" + pct(s.ram_used, s.ram_total).toFixed(1) + "%)") +
    infoItem("Swap", fmtMB(s.swap_used) + " / " + fmtMB(s.swap_total)) +
    infoItem(t("disk"), fmtMB(s.disk_used) + " / " + fmtMB(s.disk_total) + " (" + pct(s.disk_used, s.disk_total).toFixed(1) + "%)") +
    (s.disk ? infoItem("Disk IO", "R " + fmtSpeed(s.disk.read_bps) + " · W " + fmtSpeed(s.disk.write_bps) + " · util " + num(s.disk.util).toFixed(1) + "%") : "") +
    infoItem(t("uptime"), on ? fmtUptime(s.boot_time) : t("lastSeen") + " " + fmtAgo(s.last_updated)) +
    infoItem(t("load"), s.load_avg) +
    infoItem("进程 / TCP / UDP", [s.processes, s.tcp_conn, s.udp_conn].map(v => v == null ? "-" : v).join(" / ")) +
    infoItem("GPU", gpus) +
    infoItem("IPv4 / IPv6", (s.ip_v4 === "1" ? "✓" : "✗") + " / " + (s.ip_v6 === "1" ? "✓" : "✗")) +
    infoItem("Agent", s.agent_version);
  const pricePanel =
    (price ? infoItem("价格", price) : "") +
    infoItem("计费周期", s.billing_cycle) +
    (expire ? infoItem(t("expire"), expire) : "") +
    infoItem("流量限额", s.traffic_limit) +
    infoItem("↓ / ↑ 速率", fmtSpeed(s.net_in_speed) + " / " + fmtSpeed(s.net_out_speed)) +
    infoItem(t("traffic"), "↓" + fmtBytes(s.net_rx) + " ↑" + fmtBytes(s.net_tx)) +
    infoItem(t("monthTraffic"), "↓" + fmtBytes(s.net_rx_monthly) + " ↑" + fmtBytes(s.net_tx_monthly)) +
    pingItems;
  $("#detailView").innerHTML =
    '<div class="detail-top"><a class="chip-btn back-btn" href="#/">' + t("back") + "</a>" +
    '<div class="detail-title">' + flag + "<h2>" + esc(s.name || s.id) + "</h2>" +
    '<span class="status ' + (on ? "on" : "off") + '"><span class="bulb"></span>' + (on ? t("online") : t("offline")) + "</span></div>" +
    '<div class="range-seg">' +
    RANGES.map(([h, label]) => '<button class="range-btn' + (state.hours === h ? " active" : "") +
      '" data-hours="' + h + '">' + label + "</button>").join("") + "</div></div>" +
    '<div class="detail-meters">' +
    '<div class="detail-meter-card">' + meter("CPU", num(s.cpu), 100, (s.cpu_cores ? s.cpu_cores + "C" : "")) + "</div>" +
    '<div class="detail-meter-card">' + meter(t("mem"), num(s.ram_used), num(s.ram_total), fmtMemGB(s.ram_used) + " / " + fmtMemGB(s.ram_total)) + "</div>" +
    '<div class="detail-meter-card">' + meter(t("disk"), num(s.disk_used), num(s.disk_total), fmtMB(s.disk_used) + " / " + fmtMB(s.disk_total)) + "</div>" +
    "</div>" +
    '<div class="info-panels">' +
    '<section class="info-panel"><h3>🖥 系统信息</h3><div class="detail-kv">' + sysPanel + "</div></section>" +
    '<section class="info-panel"><h3>💰 网络与计费</h3><div class="detail-kv">' + pricePanel + "</div></section>" +
    "</div>" +
    '<div class="detail-card"><div class="chart-grid">' +
    chartBox("chartCpu", "📈 " + t("cpuMem"), [["CPU %", "#e03546"], [t("mem") + " %", "#249e58"]]) +
    chartBox("chartNet", "🌐 " + t("net"), [["↓", "#339af0"], ["↑", "#f5b921"]]) +
    chartBox("chartPing", "📡 " + t("ping") + " (ms)", lineNames().map(([, n, c]) => [n, c])) +
    chartBox("chartLoss", "📉 " + t("loss") + " (%)", lineNames().map(([, n, c]) => [n, c])) +
    "</div></div>";
  $("#detailView").querySelectorAll(".range-btn").forEach(btn =>
    btn.addEventListener("click", () => loadHistory(parseFloat(btn.dataset.hours))));
  drawCharts();
}
function chartBox(id, title, legend) {
  return '<div class="chart-box"><div class="chart-head"><h3>' + title + '</h3>' +
    '<div class="legend">' + legend.map(([n, c]) => "<span><i style=\"background:" + c + '"></i>' + esc(n) + "</span>").join("") +
    '</div></div><div class="chart-wrap"><canvas id="' + id + '"></canvas><div class="chart-tip" id="' + id + 'Tip"></div></div></div>';
}
function drawLineChart(canvas, series, fmtY, hoverIdx) {
  if (!canvas) return;
  const dpr = devicePixelRatio || 1;
  const W = canvas.clientWidth, H = canvas.clientHeight;
  if (!W) return;
  canvas.width = W * dpr; canvas.height = H * dpr;
  const ctx = canvas.getContext("2d"); ctx.scale(dpr, dpr);
  const cs = getComputedStyle(document.body);
  const gridColor = cs.getPropertyValue("--chart-grid").trim() || "rgba(255,255,255,.1)";
  const axisColor = cs.getPropertyValue("--chart-axis").trim() || "#8aa498";
  const padL = 54, padR = 12, padT = 14, padB = 24;
  let max = 0, minTs = Infinity, maxTs = -Infinity, any = false;
  series.forEach(sr => sr.points.forEach(([ts, v]) => {
    if (typeof v === "number" && isFinite(v)) { any = true; max = Math.max(max, v); minTs = Math.min(minTs, ts); maxTs = Math.max(maxTs, ts); }
  }));
  ctx.font = "11px ui-monospace, SFMono-Regular, Menlo, sans-serif"; ctx.fillStyle = axisColor;
  if (!any) { ctx.fillText("— no data —", padL, H / 2); return; }
  max = max <= 0 ? 1 : max * 1.15;
  const X = ts => padL + (maxTs === minTs ? .5 : (ts - minTs) / (maxTs - minTs)) * (W - padL - padR);
  const Y = v => padT + (1 - v / max) * (H - padT - padB);
  ctx.strokeStyle = gridColor; ctx.lineWidth = 1;
  ctx.setLineDash([3, 3]);
  for (let i = 0; i <= 4; i++) {
    const v = max * i / 4, y = Y(v);
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText(fmtY(v), 6, y + 3.5);
  }
  ctx.setLineDash([]);
  const fmtTime = ts => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  ctx.fillText(fmtTime(minTs), padL, H - 7);
  const end = fmtTime(maxTs);
  ctx.fillText(end, W - padR - ctx.measureText(end).width, H - 7);
  series.forEach(sr => {
    const segs = []; let seg = [];
    sr.points.forEach(([ts, v]) => {
      if (typeof v !== "number" || !isFinite(v)) { if (seg.length) segs.push(seg); seg = []; return; }
      seg.push([X(ts), Y(v)]);
    });
    if (seg.length) segs.push(seg);
    segs.forEach(points => {
      if (points.length > 1) {
        const grad = ctx.createLinearGradient(0, padT, 0, Y(0));
        grad.addColorStop(0, sr.color + "38");
        grad.addColorStop(1, sr.color + "03");
        ctx.beginPath();
        points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
        ctx.lineTo(points[points.length - 1][0], Y(0));
        ctx.lineTo(points[0][0], Y(0));
        ctx.closePath();
        ctx.fillStyle = grad; ctx.fill();
      }
      ctx.strokeStyle = sr.color; ctx.lineWidth = 2; ctx.lineJoin = "round"; ctx.lineCap = "round";
      ctx.beginPath();
      points.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y));
      ctx.stroke();
    });
  });
  if (typeof hoverIdx === "number" && series[0] && series[0].points[hoverIdx]) {
    const hx = X(series[0].points[hoverIdx][0]);
    ctx.strokeStyle = axisColor; ctx.lineWidth = 1; ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(hx, padT); ctx.lineTo(hx, Y(0)); ctx.stroke();
    ctx.setLineDash([]);
    series.forEach(sr => {
      const pt = sr.points[hoverIdx];
      if (!pt || typeof pt[1] !== "number" || !isFinite(pt[1])) return;
      ctx.beginPath(); ctx.arc(X(pt[0]), Y(pt[1]), 4, 0, Math.PI * 2);
      ctx.fillStyle = sr.color; ctx.fill();
      ctx.lineWidth = 1.5; ctx.strokeStyle = "#fff"; ctx.stroke();
    });
  }
  canvas._chartMeta = { series, fmtY, padL, padR, minTs, maxTs, W };
  if (!canvas._tipBound) {
    canvas._tipBound = true;
    const tip = document.getElementById(canvas.id + "Tip");
    canvas.addEventListener("mousemove", ev => {
      const m = canvas._chartMeta; if (!m || !m.series[0] || !m.series[0].points.length) return;
      const rect = canvas.getBoundingClientRect();
      const rx = ev.clientX - rect.left;
      const ratio = Math.max(0, Math.min(1, (rx - m.padL) / Math.max(1, m.W - m.padL - m.padR)));
      const targetTs = m.minTs + ratio * (m.maxTs - m.minTs);
      const pts0 = m.series[0].points;
      let best = 0, bestD = Infinity;
      for (let i = 0; i < pts0.length; i++) {
        const d = Math.abs(pts0[i][0] - targetTs);
        if (d < bestD) { bestD = d; best = i; }
      }
      drawLineChart(canvas, m.series, m.fmtY, best);
      if (tip) {
        const tsStr = new Date(pts0[best][0]).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        tip.innerHTML = '<div class="tip-time">' + tsStr + "</div>" + m.series.map(sr => {
          const v = sr.points[best] ? sr.points[best][1] : null;
          const valStr = typeof v === "number" && isFinite(v) ? m.fmtY(v) : "-";
          return '<div class="tip-row"><span><i class="tip-dot" style="background:' + sr.color + '"></i>' + esc(sr.name || "") + "</span><b>" + valStr + "</b></div>";
        }).join("");
        const left = rx > m.W * 0.62 ? Math.max(8, rx - tip.offsetWidth - 12) : Math.min(m.W - tip.offsetWidth - 8, rx + 12);
        tip.style.left = left + "px"; tip.style.top = "10px";
        tip.classList.add("show");
      }
    });
    canvas.addEventListener("mouseleave", () => {
      const m = canvas._chartMeta;
      if (m) drawLineChart(canvas, m.series, m.fmtY, null);
      if (tip) tip.classList.remove("show");
    });
  }
}
function drawCharts() {
  if (state.route.name !== "detail") return;
  const rows = state.history || [];
  const pts = fn => rows.map(r => [num(r.timestamp), fn(r)]);
  drawLineChart($("#chartCpu"), [
    { name: "CPU", color: "#e03546", points: pts(r => typeof r.cpu === "number" ? r.cpu : null) },
    { name: t("mem"), color: "#249e58", points: pts(r => r.ram_total ? pct(r.ram_used, r.ram_total) : null) },
  ], v => v.toFixed(1) + "%");
  drawLineChart($("#chartNet"), [
    { name: "↓", color: "#339af0", points: pts(r => typeof r.net_in_speed === "number" ? r.net_in_speed : null) },
    { name: "↑", color: "#f5b921", points: pts(r => typeof r.net_out_speed === "number" ? r.net_out_speed : null) },
  ], v => fmtSpeed(v));
  drawLineChart($("#chartPing"),
    lineNames().map(([k, n, c]) => ({ name: n, color: c, points: pts(r => typeof r["ping_" + k] === "number" ? r["ping_" + k] : null) })),
    v => v.toFixed(0) + "ms");
  drawLineChart($("#chartLoss"),
    lineNames().map(([k, n, c]) => ({ name: n, color: c, points: pts(r => typeof r["loss_" + k] === "number" ? r["loss_" + k] : null) })),
    v => v.toFixed(1) + "%");
}
function scheduleRender() { // at most 1 render / second from WS pushes
  if (state.renderTimer) return;
  state.renderTimer = setTimeout(() => {
    state.renderTimer = null;
    if (state.route.name === "home") {
      if ($("#cards .net-box:hover")) { state.pendingRender = true; renderStats(); return; }
      renderHome();
    } else renderDetail();
  }, 1000);
}

/* ---------- websocket ---------- */
function mergeSample(server, data, ts) {
  if (!server || !data) return;
  for (const k of Object.keys(data)) if (data[k] !== undefined) server[k] = data[k];
  if (!data.last_updated && ts) server.last_updated = ts;
}
function closeWS() {
  state.wsList.forEach(w => { w.dead = true; clearTimeout(w.timer); try { w.ws.close(); } catch (e) {} });
  state.wsList = [];
}
function connectWS() {
  if (DEMO || state.wsPaused || document.hidden) return;
  closeWS();
  const detailId = state.route.name === "detail" ? state.route.id : null;
  for (const base of API_BASES) {
    const ids = state.servers.filter(s => state.baseOf[s.id] === base).map(s => s.id);
    if (!detailId && !ids.length) continue;
    if (detailId && state.baseOf[detailId] && state.baseOf[detailId] !== base) continue;
    const url = new URL(base.replace(/^http/, "ws") + "/api/ws");
    url.searchParams.set("subscribe", detailId || "all");
    if (url.host !== location.host) {
      const jwt = localStorage.getItem("jwt_token");
      if (jwt) url.searchParams.set("token", jwt);
    }
    const entry = { ws: new WebSocket(url.toString()), base, dead: false, timer: null };
    state.wsList.push(entry);
    entry.ws.onopen = () => {
      state.reconnects = 0;
      if (!detailId) entry.ws.send(JSON.stringify({ type: "subscribe", scope: "all", ids }));
      const mins = num(state.config && state.config.frontend_ws_timeout_minutes);
      if (mins > 0) entry.timer = setTimeout(() => {
        state.wsPaused = true; closeWS();
        showBanner("🎄 实时连接已按站点设置暂停，要继续看尼禄转圈吗？", "继续连接", () => {
          state.wsPaused = false; connectWS();
        });
      }, mins * 60000);
    };
    entry.ws.onmessage = ev => {
      let msg; try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.type !== "batchUpdate") return;
      for (const u of msg.updates || []) {
        const target = state.servers.find(s => s.id === u.serverId);
        for (const sample of u.samples || []) {
          const data = sample.data || sample.payload || sample.metrics || {};
          mergeSample(target, data, sample.ts);
          if (state.detail && state.detail.id === u.serverId) mergeSample(state.detail, data, sample.ts);
        }
      }
      scheduleRender();
    };
    entry.ws.onclose = () => {
      clearTimeout(entry.timer);
      if (entry.dead || state.wsPaused || document.hidden) return;
      if (state.reconnects >= 6) {
        showBanner("❄ 实时连接断开了，数据停留在最后一次。", "重新连接", () => { state.reconnects = 0; refreshAndConnect(); });
        return;
      }
      const delay = Math.min(30000, 1000 * Math.pow(2, state.reconnects++));
      setTimeout(() => { if (!document.hidden && !state.wsPaused) connectWS(); }, delay);
    };
  }
}
document.addEventListener("visibilitychange", () => {
  if (document.hidden) closeWS();
  else if (!state.wsPaused) refreshAndConnect();
});

/* ---------- data loading ---------- */
async function loadServers(prefetched) {
  const all = []; let stats = null;
  for (let i = 0; i < API_BASES.length; i++) {
    const base = API_BASES[i];
    const data = i === 0 && prefetched ? await prefetched : await api(base, "/api/servers");
    (data.servers || []).forEach(s => { state.baseOf[s.id] = base; all.push(s); });
    if (data.sysConfig) state.sysConfig = data.sysConfig;
    if (data.stats) {
      stats = stats || { total: 0, online: 0, offline: 0, globalSpeedIn: 0, globalSpeedOut: 0 };
      for (const k of Object.keys(stats)) stats[k] += num(data.stats[k]);
    }
  }
  state.servers = all; state.stats = stats;
}
async function loadDetail(id) {
  const bases = state.baseOf[id] ? [state.baseOf[id]] : API_BASES;
  let lastErr = null;
  for (const base of bases) {
    try {
      state.detail = await api(base, "/api/server?id=" + encodeURIComponent(id));
      state.baseOf[id] = base;
      if (state.detail.sysConfig) Object.assign(state.sysConfig, state.detail.sysConfig);
      const cached = state.servers.find(s => s.id === id);
      if (cached) Object.assign(cached, state.detail);
      return;
    } catch (e) { lastErr = e; if (e.message === "401") throw e; }
  }
  throw lastErr || new Error("server not found");
}
async function loadHistory(hours) {
  state.hours = hours;
  document.querySelectorAll(".range-btn").forEach(b =>
    b.classList.toggle("active", parseFloat(b.dataset.hours) === hours));
  if (DEMO) { state.history = demoHistory(); drawCharts(); return; }
  const base = state.baseOf[state.route.id] || API_BASES[0];
  try {
    const rows = await api(base, "/api/history/all?id=" + encodeURIComponent(state.route.id) + "&hours=" + hours);
    state.history = Array.isArray(rows) ? rows : [];
  } catch (e) {
    if (e.message !== "401") showBanner("历史数据加载失败：" + e.message);
    state.history = [];
  }
  drawCharts();
}
async function refreshAndConnect() { // visibility return / manual reconnect: one REST refresh, then WS
  if (DEMO) return;
  try {
    if (state.route.name === "detail") { await loadDetail(state.route.id); renderDetail(); }
    else { await loadServers(); renderHome(); }
  } catch (e) { /* banner already shown for auth */ }
  connectWS();
}

/* ---------- turnstile ---------- */
function loadTurnstile() {
  return new Promise((resolve, reject) => {
    if (window.turnstile) return resolve();
    const sc = document.createElement("script");
    sc.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    sc.onload = resolve; sc.onerror = reject;
    document.head.appendChild(sc);
  });
}
async function ensureTurnstile() {
  const c = state.config;
  if (!c || c.turnstile_enabled !== true || c.verified) return;
  showOverlay("人机验证", "站点开启了 Turnstile 验证，验证一次后尼禄就带你进去，1 小时内不用重复验证。", []);
  await loadTurnstile();
  await new Promise(resolve => {
    window.turnstile.render("#turnstileBox", {
      sitekey: c.turnstile_site_key,
      callback: async token => {
        try {
          const fresh = await api(API_BASES[0], "/api/config", { headers: { "X-Turnstile-Token": token } });
          state.config = fresh;
          if (fresh.turnstile_verified) localStorage.setItem("turnstile_verified", fresh.turnstile_verified);
        } catch (e) { /* proceed; API calls will surface errors */ }
        hideOverlay(); resolve();
      },
      "error-callback": () => resolve(),
    });
  });
}

/* ---------- demo data (preview only) ---------- */
function demoServers() {
  const now = Date.now();
  const mkLoss = cmLoss => Array.from({ length: 20 }, (_, i) => ({
    ts: now - (19 - i) * 360000, ct: 0, cu: i > 14 ? 9.9 : 0, cm: cmLoss, bd: 0 }));
  const mkPing = base => Array.from({ length: 20 }, (_, i) => ({
    ts: now - (19 - i) * 360000,
    ct: Math.round(base + Math.sin(i / 3) * 6 + Math.random() * 4),
    cu: Math.round(base + 9 + Math.cos(i / 4) * 7),
    cm: Math.round(base + 17 + Math.sin(i / 2.4) * 9),
    bd: Math.round(base + 28 + Math.random() * 10),
  }));
  const base = { server_group: "圣诞组", tags: "demo", price: "30.00", currency: "¥", billing_cycle: "month",
    expire_date: "2027-01-15", traffic_limit: "1TB", load_avg: "0.42 0.35 0.28",
    processes: 128, tcp_conn: 46, udp_conn: 8, ip_v4: "1", ip_v6: "1", agent_version: "demo",
    boot_time: String(now - 86400000 * 23), last_updated: now - 4000, sort_order: 0,
    ping_ct: 23, ping_cu: 31, ping_cm: 42, ping_bd: 55, loss_ct: 0, loss_cu: 0, loss_cm: 1, loss_bd: 0 };
  return [
    Object.assign({}, base, { id: "demo-1", name: "🎄 尼禄的圣诞树", region: "US", os: "Debian 13", arch: "x86_64",
      cpu: 18.4, cpu_cores: 4, cpu_info: "AMD EPYC", ram_used: 3100, ram_total: 8192, swap_used: 120, swap_total: 2048,
      disk_used: 42000, disk_total: 102400, net_in_speed: 1258291, net_out_speed: 734003,
      net_rx: 536870912000, net_tx: 322122547200, net_rx_monthly: 322122547200, net_tx_monthly: 132070244352,
      traffic_limit: "500GB", ping: mkPing(20), loss: mkLoss(1) }),
    Object.assign({}, base, { id: "demo-2", name: "❄ 雪花小屋", region: "JP", os: "Ubuntu 24.04", arch: "arm64", sort_order: 1,
      cpu: 63.2, cpu_cores: 2, cpu_info: "Ampere Altra", ram_used: 6900, ram_total: 8192, swap_used: 640, swap_total: 2048,
      disk_used: 88000, disk_total: 102400, net_in_speed: 5242880, net_out_speed: 3145728,
      net_rx: 1099511627776, net_tx: 879609302220, net_rx_monthly: 96636764160, net_tx_monthly: 75161927680,
      traffic_limit: "200GB", price: "0", ping: mkPing(140), loss: mkLoss(0) }),
    Object.assign({}, base, { id: "demo-3", name: "🎁 礼物盒子（离线）", region: "HK", os: "Debian 12", arch: "x86_64", sort_order: 2,
      cpu: 0, cpu_cores: 1, ram_used: 0, ram_total: 2048, swap_used: 0, swap_total: 1024,
      disk_used: 12000, disk_total: 20480, net_in_speed: 0, net_out_speed: 0,
      net_rx: 10737418240, net_tx: 8589934592, net_rx_monthly: 0, net_tx_monthly: 0,
      traffic_limit: "500GB", last_updated: now - 86400000 * 2,
      ping_ct: null, ping_cu: false, ping_cm: false, ping_bd: false,
      loss_ct: null, loss_cu: false, loss_cm: false, loss_bd: false, ping: [], loss: [] }),
    Object.assign({}, base, { id: "demo-4", name: "⭐ 星星灯塔", region: "DE", os: "Alpine", arch: "x86_64", sort_order: 3,
      cpu: 7.9, cpu_cores: 8, cpu_info: "Intel Xeon", ram_used: 5200, ram_total: 16384, swap_used: 0, swap_total: 4096,
      disk_used: 150000, disk_total: 512000, net_in_speed: 262144, net_out_speed: 1048576,
      net_rx: 2199023255552, net_tx: 1649267441664, net_rx_monthly: 128849018880, net_tx_monthly: 107374182400,
      traffic_limit: "256GB", price: "", expire_date: "", ping: mkPing(120), loss: mkLoss(100) }),
  ];
}
function demoHistory() {
  const now = Date.now(), span = state.hours * 3600000;
  return Array.from({ length: 60 }, (_, i) => {
    const f = i / 59;
    return { timestamp: now - span * (1 - f),
      cpu: 22 + Math.sin(f * 9) * 14 + Math.random() * 5,
      ram_used: 3000 + Math.sin(f * 5) * 500, ram_total: 8192,
      net_in_speed: 900000 + Math.sin(f * 12) * 600000 + Math.random() * 200000,
      net_out_speed: 600000 + Math.cos(f * 10) * 350000,
      ping_ct: 23 + Math.sin(f * 7) * 5, ping_cu: 31 + Math.cos(f * 6) * 6,
      ping_cm: 42 + Math.sin(f * 8) * 8, ping_bd: 55 + Math.random() * 9,
      loss_ct: 0, loss_cu: 0, loss_cm: Math.random() < .15 ? 2 : 0, loss_bd: 0 };
  });
}
function demoTick() { // gentle fake realtime for preview
  if (!DEMO) return;
  state.servers.forEach(s => {
    if (!isOnline(s)) return;
    s.cpu = Math.max(2, Math.min(96, num(s.cpu) + (Math.random() - .5) * 7));
    s.net_in_speed = Math.max(0, num(s.net_in_speed) * (0.75 + Math.random() * .6));
    s.net_out_speed = Math.max(0, num(s.net_out_speed) * (0.75 + Math.random() * .6));
    s.last_updated = Date.now();
    if (state.detail && state.detail.id === s.id) Object.assign(state.detail, s);
  });
  scheduleRender();
  setTimeout(demoTick, 2000);
}

/* ---------- routing / init ---------- */
async function route() {
  const m = location.hash.match(/^#\/server\/(.+)$/);
  closeWS(); state.wsPaused = false;
  if (m) {
    state.route = { name: "detail", id: decodeURIComponent(m[1]) };
    $("#homeView").hidden = true; $("#detailView").hidden = false; $("#stats").style.display = "none";
    window.scrollTo({ top: 0 });
    try {
      if (DEMO) {
        state.detail = state.servers.find(s => s.id === state.route.id) || state.servers[0];
        state.history = demoHistory(); renderDetail();
      } else {
        await loadDetail(state.route.id);
        renderDetail();
        await loadHistory(state.hours);
        connectWS();
      }
    } catch (e) {
      if (e.message !== "401")
        showOverlay("加载失败", "这台服务器的数据没拿到（" + e.message + "）。", [
          { text: "返回列表", href: "#/", onClick: hideOverlay },
        ]);
    }
  } else {
    state.route = { name: "home", id: null };
    $("#detailView").hidden = true; $("#homeView").hidden = false; $("#stats").style.display = "";
    renderHome();
    connectWS();
  }
}
addEventListener("hashchange", route);

async function init() {
  applySnow();
  if (DEMO) {
    $("#demoBadge").hidden = false;
    state.config = { site_title: "买鸡鸡 · 圣诞预览", version: "demo", is_public: true,
      custom_ct_name: "电信", custom_cu_name: "联通", custom_cm_name: "移动", custom_bd_name: "BGP" };
    state.sysConfig = { show_price: true, show_expire: true, show_tf: true, show_three_net_details: true };
    state.servers = demoServers();
    state.stats = { total: 4, online: 3, offline: 1,
      globalSpeedIn: state.servers.reduce((a, s) => a + num(s.net_in_speed), 0),
      globalSpeedOut: state.servers.reduce((a, s) => a + num(s.net_out_speed), 0) };
    $("#siteTitle").textContent = state.config.site_title;
    document.title = state.config.site_title;
    applyColorMode(localStorage.getItem("nero_color") || "dark");
    await route(); demoTick();
    return;
  }
  let serversPromise = null;
  try {
    if (API_BASES.length === 1) {
      serversPromise = api(API_BASES[0], "/api/servers");
      serversPromise.catch(() => {});
    }
    state.config = await api(API_BASES[0], "/api/config");
  } catch (e) {
    if (e.message === "401") return;
    showOverlay("主题加载失败",
      "没能从 " + API_BASES[0] + "/api/config 拿到站点配置（" + e.message + "）。" +
      "如果是本地预览文件，请在地址后面加 ?demo=1 看演示数据；正式使用请把主题部署到站点同域，或在 index.html 里填写 apiBase 并配置 CORS_ALLOWED_ORIGINS。",
      [{ text: "看 DEMO 预览", href: location.pathname + "?demo=1#/" }]);
    return;
  }
  const c = state.config;
  const opts = (c.theme_options && typeof c.theme_options === "object") ? c.theme_options : {};
  if (opts.snow === false && localStorage.getItem("nero_snow") === null) state.snow = false;
  if (opts.layout && localStorage.getItem("nero_layout") === null) state.layout = opts.layout;
  state.lang = c.default_language === "en" ? "en"
    : c.default_language === "zh" ? "zh"
    : (navigator.language || "").toLowerCase().startsWith("zh") ? "zh" : "en";
  $("#siteTitle").textContent = c.site_title || "Server Monitor";
  document.title = c.site_title || document.title;
  if (opts.subtitle) $("#siteSub").textContent = opts.subtitle;
  $("#poweredBy").title = c.version ? "CF-Server-Monitor " + c.version : "";
  $("#adminLink").href = API_BASES[0] + "/admin#/admin";
  const savedColor = localStorage.getItem("nero_color");
  applyColorMode(savedColor || (c.preferred_theme === "light" ? "light"
    : c.preferred_theme === "dark" ? "dark"
    : matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark"));
  applySnow();
  try {
    await ensureTurnstile();
    if (serversPromise && c.turnstile_enabled !== true) await loadServers(serversPromise);
    else await loadServers();
  } catch (e) {
    if (e.message === "401") return;
    if (e.status === 403) { // turnstile credential expired: re-verify once
      state.config.verified = false;
      try { await ensureTurnstile(); await loadServers(); }
      catch (e2) { if (e2.message !== "401") showBanner("数据加载失败：" + e2.message); }
    } else showBanner("数据加载失败：" + e.message);
  }
  await route();
}
init();
})();
