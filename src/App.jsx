import { useState, useEffect, useMemo, useRef, useCallback, memo } from "react";
import "./App.css";

/* ============================================
   SUPABASE REST LAYER (sin cambios en lógica de red)
   ============================================ */
const SUPABASE_URL = "https://ljevcnldkwpeyxidgtim.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_w-Cj9Jzcuy_jocfGuhoYvQ_eBGTcrNd";

const sbCfg = { url: SUPABASE_URL, key: SUPABASE_ANON_KEY };
let _sbStatus = { ok: false, lastOk: 0, retrying: false, waking: false };
function getSbStatus() { return _sbStatus; }

/* ============================================
   SESIÓN SEGURA (Supabase Auth)
   Sin una sesión válida no se pide ni se guarda ningún dato.
   ============================================ */
const AUTH_KEY = "tinoco_auth";
const STAFF_DOMAIN = "@personal.tinoco-hotel.vercel.app";
const staffEmail = (u) => { const x = u.trim().toLowerCase(); return x.includes("@") ? x : x + STAFF_DOMAIN; };
let _onAuthLost = null;
function loadAuth() { try { return JSON.parse(localStorage.getItem(AUTH_KEY)); } catch { return null; } }
function saveAuth(t) { localStorage.setItem(AUTH_KEY, JSON.stringify({ access: t.access_token, refresh: t.refresh_token, exp: Date.now() + t.expires_in * 1000 })); }

async function authCall(path, body, token) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const h = { "Content-Type": "application/json", apikey: sbCfg.key };
    if (token) h.Authorization = "Bearer " + token;
    const r = await fetch(sbCfg.url + "/auth/v1/" + path, { method: "POST", headers: h, body: JSON.stringify(body || {}), signal: controller.signal });
    const data = r.status === 204 ? {} : await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, data };
  } catch { return { ok: false, status: 0, data: {} }; }
  finally { clearTimeout(timeout); }
}
const passwordLogin = (user, pass) => authCall("token?grant_type=password", { email: staffEmail(user), password: pass });
const authError = (r) => r.status === 0 || r.status >= 500 ? "No hay conexión. Intenta de nuevo." : r.status === 429 ? "Demasiados intentos. Espera unos minutos." : "Usuario o contraseña incorrectos";

/* Renueva la sesión cuando está por vencer. Una sola renovación a la vez, también entre pestañas. */
let _refreshing = null;
async function doRefresh() {
  const a = loadAuth();
  if (!a) return null;
  if (a.exp - Date.now() > 60000) return a.access;
  const r = await authCall("token?grant_type=refresh_token", { refresh_token: a.refresh });
  const now = loadAuth();
  if (!now) return null;
  if (r.ok) { saveAuth(r.data); return r.data.access_token; }
  if (r.status >= 400 && r.status < 500 && r.status !== 429 && _onAuthLost) _onAuthLost();
  return null;
}
async function getToken() {
  const a = loadAuth();
  if (!a) return null;
  if (a.exp - Date.now() > 60000) return a.access;
  if (!_refreshing) _refreshing = (navigator.locks ? navigator.locks.request("tinoco_refresh", doRefresh) : doRefresh()).finally(() => { _refreshing = null; });
  return _refreshing;
}

async function sbRest(table, method, body, filter, prefer) {
  const token = await getToken();
  if (!token) return null;
  const url = sbCfg.url + "/rest/v1/" + table + (filter ? "?" + filter : "");
  const h = { "Content-Type": "application/json", apikey: sbCfg.key, Authorization: "Bearer " + token };
  if (method !== "GET") h["Prefer"] = prefer || "return=representation";
  const opts = { method, headers: h };
  if (body) opts.body = JSON.stringify(body);

  const MAX_RETRIES = 3;
  const RETRY_DELAYS = [2000, 5000, 10000];

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      if (attempt > 0) {
        _sbStatus = { ..._sbStatus, retrying: true, waking: attempt >= 2 };
        await new Promise(res => setTimeout(res, RETRY_DELAYS[attempt - 1] || 10000));
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const r = await fetch(url, { ...opts, signal: controller.signal });
      clearTimeout(timeout);

      if (r.status === 503 || r.status === 502) {
        _sbStatus = { ..._sbStatus, waking: true, ok: false };
        console.warn(`SB despertar intento ${attempt + 1}/${MAX_RETRIES + 1}`);
        continue;
      }
      if (!r.ok) {
        const errText = await r.text();
        console.error("SB:", r.status, errText);
        if (r.status === 429) { await new Promise(res => setTimeout(res, 3000)); continue; }
        return null;
      }
      _sbStatus = { ok: true, lastOk: Date.now(), retrying: false, waking: false };
      if (r.status === 204) return [];
      return await r.json();
    } catch (e) {
      if (e.name === "AbortError") {
        console.warn(`SB timeout intento ${attempt + 1}`);
        _sbStatus = { ..._sbStatus, waking: true, ok: false };
        continue;
      }
      console.error("SB fetch:", e);
      if (attempt === MAX_RETRIES) {
        _sbStatus = { ok: false, lastOk: _sbStatus.lastOk, retrying: false, waking: false };
        return null;
      }
    }
  }
  _sbStatus = { ok: false, lastOk: _sbStatus.lastOk, retrying: false, waking: false };
  return null;
}

/* Keep-alive cada 10 min */
let _keepAliveInterval = null;
function startKeepAlive() {
  if (_keepAliveInterval) return;
  _keepAliveInterval = setInterval(async () => {
    try {
      const token = await getToken();
      if (!token) return;
      const r = await fetch(sbCfg.url + "/rest/v1/users?select=id&limit=1", {
        headers: { apikey: sbCfg.key, Authorization: "Bearer " + token }
      });
      if (r.ok) _sbStatus = { ..._sbStatus, ok: true, lastOk: Date.now() };
    } catch {}
  }, 10 * 60 * 1000);
}
function stopKeepAlive() { if (_keepAliveInterval) { clearInterval(_keepAliveInterval); _keepAliveInterval = null; } }

/* ============================================
   OFFLINE QUEUE - Cola de operaciones pendientes
   ============================================ */
const QUEUE_KEY = "tinoco_offline_queue";
function loadQueue() { try { const r = localStorage.getItem(QUEUE_KEY); return r ? JSON.parse(r) : []; } catch { return []; } }
function saveQueue(q) { try { localStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch {} }
function addToQueue(op) { const q = loadQueue(); q.push({ ...op, ts: Date.now() }); saveQueue(q); }
let _syncing = false;
let _onSyncDone = null;

async function flushQueue() {
  if (_syncing) return;
  const q = loadQueue();
  if (q.length === 0) return;
  if (!navigator.onLine || !loadAuth()) return;
  _syncing = true;
  const failed = [];
  for (const op of q) {
    const result = await sbRest(op.table, op.method, op.body, op.filter, op.prefer);
    if (result === null) { failed.push(op); }
  }
  saveQueue(failed);
  _syncing = false;
  if (_onSyncDone) _onSyncDone(failed.length);
}

/* sbWrite: intenta escribir, si falla encola */
async function sbWrite(table, method, body, filter, prefer) {
  if (!navigator.onLine) {
    addToQueue({ table, method, body, filter, prefer });
    return "queued";
  }
  const result = await sbRest(table, method, body, filter, prefer);
  if (result === null) {
    addToQueue({ table, method, body, filter, prefer });
    return "queued";
  }
  return result;
}

/* ============================================
   CONSTANTES Y UTILIDADES
   ============================================ */
const CHANNELS = ["WhatsApp", "Booking", "Airbnb", "Directo", "Teléfono", "Otro"];
const PAYS = ["Efectivo", "Tarjeta", "Transferencia", "Yape", "Plin"];
const RSTATES = ["Reservado", "Hospedado", "Finalizado", "Cancelado"];
const MN = ["ENERO", "FEBRERO", "MARZO", "ABRIL", "MAYO", "JUNIO", "JULIO", "AGOSTO", "SEPTIEMBRE", "OCTUBRE", "NOVIEMBRE", "DICIEMBRE"];

const toDS = (d) => { const x = new Date(d); return x.getFullYear() + "-" + String(x.getMonth() + 1).padStart(2, "0") + "-" + String(x.getDate()).padStart(2, "0"); };
const addD = (ds, n) => { const d = new Date(ds + "T12:00:00"); d.setDate(d.getDate() + n); return toDS(d); };
const dwk = (ds) => new Date(ds + "T12:00:00").toLocaleDateString("es-PE", { weekday: "short" });
const dnum = (ds) => new Date(ds + "T12:00:00").getDate();
const msh = (ds) => new Date(ds + "T12:00:00").toLocaleDateString("es-PE", { month: "short" });
const TODAY = toDS(new Date());

// MEJORA: genId con timestamp para evitar colisiones
const genId = () => {
  const ts = Date.now().toString(36).slice(-4).toUpperCase();
  const rnd = String(Math.floor(Math.random() * 900) + 100);
  return "R-" + rnd + ts;
};

function fmtDT(dt) { if (!dt) return ""; const parts = dt.split("T"); const d = parts[0].split("-"); const t = parts.length > 1 ? parts[1].substring(0, 5) : ""; if (d.length < 3) return dt; return d[2] + "/" + d[1] + "/" + d[0] + (t ? ", " + t : ""); }
function getHour(dt) { if (!dt) return 13; const parts = dt.split("T"); if (parts.length < 2) return 13; return parseInt(parts[1].split(":")[0]) || 13; }
function getTime(dt) { if (!dt) return "13:00"; const parts = dt.split("T"); if (parts.length < 2) return "13:00"; return parts[1].substring(0, 5) || "13:00"; }

/* MEJORA: roomSt acepta resIndex (Map<roomId, res[]>) en vez de array completo */
function roomSt(rid, ds, reservations, resIndex) {
  let am = "free", pm = "free", ar = null, pr = null;
  // Usar índice si está disponible, sino recorrer todo (fallback)
  const candidates = resIndex ? (resIndex.get(rid) || []) : reservations;
  for (const r of candidates) {
    if (!resIndex && r.roomId !== rid) continue;
    if (r.state === "Cancelado" || r.state === "Finalizado") continue;
    const ci = toDS(r.checkin), co = toDS(r.checkout);
    const ciH = getHour(r.checkin), coH = getHour(r.checkout);
    const st = r.state === "Hospedado" ? "occ" : "res";
    if (co === ds) { if (coH > 12) { if (am === "free") { am = st; ar = r; } if (pm === "free") { pm = st; pr = r; } } else { if (am === "free") { am = st; ar = r; } } }
    if (ci === ds && co !== ds) { if (ciH <= 12) { if (am === "free") { am = st; ar = r; } if (pm === "free") { pm = st; pr = r; } } else { if (pm === "free") { pm = st; pr = r; } } }
    if (ci === ds && co === ds) { if (am === "free") { am = st; ar = r; } if (pm === "free") { pm = st; pr = r; } }
    if (ci < ds && co > ds) { if (am === "free") { am = st; ar = r; } if (pm === "free") { pm = st; pr = r; } }
  }
  return { am, pm, ar, pr };
}

/* MEJORA: Construir índice de reservas por roomId */
function buildResIndex(reservations) {
  const idx = new Map();
  for (const r of reservations) {
    if (r.state === "Cancelado" || r.state === "Finalizado") continue;
    if (!idx.has(r.roomId)) idx.set(r.roomId, []);
    idx.get(r.roomId).push(r);
  }
  return idx;
}

function getFreeRoomsForMonth(rooms, reservations, year, month, resIndex) {
  const dim = new Date(year, month + 1, 0).getDate();
  const freeRooms = [];
  for (const room of rooms) {
    let free = true;
    for (let d = 1; d <= dim; d++) {
      const ds = year + "-" + String(month + 1).padStart(2, "0") + "-" + String(d).padStart(2, "0");
      const { am, pm } = roomSt(room.id, ds, reservations, resIndex);
      if (am !== "free" || pm !== "free") { free = false; break; }
    }
    if (free) freeRooms.push(room);
  }
  return freeRooms;
}

const holsOn = (ds, hs) => hs.filter((h) => ds >= h.s && ds <= h.e);
const isHol = (ds, hs) => holsOn(ds, hs).length > 0;

/* ============================================
   COMPONENTES REUTILIZABLES
   ============================================ */
const Fld = memo(function Fld({ label, type = "text", opts, value, onChange, ro, min }) {
  return (<div className="fld"><label>{label}</label>
    {type === "select" ? (<select value={value} onChange={(e) => onChange(e.target.value)}>{(opts || []).map((o) => typeof o === "string" ? (<option key={o}>{o}</option>) : (<option key={o.v} value={o.v}>{o.l}</option>))}</select>) : (<input type={type} min={min} value={value || ""} readOnly={ro} style={ro ? { opacity: 0.6 } : undefined} onChange={(e) => onChange(e.target.value)} />)}
  </div>);
});

/* ============================================
   DATA MAPPERS (sin cambios)
   ============================================ */
/* Las fotos se guardan dentro de la base: se achican para no pasar el limite gratuito. */
const achicarFoto = (src) => new Promise((ok) => { const im = new Image(); im.onload = () => { try { const k = Math.min(1, 1000 / Math.max(im.width, im.height)); const c = document.createElement("canvas"); c.width = Math.round(im.width * k); c.height = Math.round(im.height * k); const g = c.getContext("2d"); g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height); const out = c.toDataURL("image/jpeg", 0.72); ok(out.length < src.length ? out : src); } catch { ok(src); } }; im.onerror = () => ok(src); im.src = src; });
const parseJ = (v) => { if (!v) return []; if (typeof v === "string") try { return JSON.parse(v); } catch { return []; } return v; };
const dbToRoom = (r) => ({ id: r.id, name: r.name, type: r.type_id, floor: r.floor, photos: parseJ(r.photos), obs: parseJ(r.observations) });
const dbToType = (t) => ({ id: t.id, name: t.name, base: Number(t.base_price), high: Number(t.high_price), beds15: Number(t.beds_plaza_media) || 0, beds2: Number(t.beds_dos_plazas) || 0, cap: (Number(t.beds_plaza_media) || 0) + 2 * (Number(t.beds_dos_plazas) || 0) });
const dbToHol = (h) => ({ id: h.id, name: h.name, s: h.start_date, e: h.end_date, icon: h.icon || "🎉" });
const dbToUser = (u) => ({ id: u.id, name: u.name, user: u.username });
function dbToRes(r) {
  const checkin = r.checkin || "";
  const checkout = r.checkout || "";
  /* Derivar ciDate/coDate siempre de forma consistente — priorizar toDS(checkin/checkout) para evitar formatos sin padding */
  let ciDate = "";
  let coDate = "";
  if (checkin) { try { ciDate = toDS(checkin); } catch { ciDate = r.ci_date || checkin.split("T")[0] || ""; } }
  else if (r.ci_date) { try { ciDate = toDS(r.ci_date + "T12:00:00"); } catch { ciDate = r.ci_date; } }
  if (checkout) { try { coDate = toDS(checkout); } catch { coDate = r.co_date || checkout.split("T")[0] || ""; } }
  else if (r.co_date) { try { coDate = toDS(r.co_date + "T12:00:00"); } catch { coDate = r.co_date; } }
  if (ciDate && ciDate.includes("NaN")) ciDate = r.ci_date || "";
  if (coDate && coDate.includes("NaN")) coDate = r.co_date || "";
  return { id: r.id, created: r.created_date, createdBy: r.created_by, lastModBy: r.last_mod_by || "", guest: r.guest, doc: r.doc, phone: r.phone, email: r.email || "", channel: r.channel || "Directo", roomType: r.room_type, roomId: r.room_id, persons: r.persons || 1, checkin: checkin, checkout: checkout, ciDate: ciDate, ciTime: r.ci_time || "13:00", coDate: coDate, coTime: r.co_time || "12:00", state: r.state || "Reservado", total: Number(r.total) || 0, advance: Number(r.advance) || 0, balance: Number(r.balance) || 0, payment: r.payment || "Efectivo", comments: r.comments || "", checkoutVerifiedBy: r.checkout_verified_by || "", checkoutVerifiedUser: r.checkout_verified_user || "", advances: typeof r.advances === "string" ? JSON.parse(r.advances || "[]") : (r.advances || []) };
}
function resToDb(r) {
  /* Asegurar que ci_date y co_date siempre estén definidos */
  let ciDate = r.ciDate || "";
  let coDate = r.coDate || "";
  if (!ciDate && r.checkin) { try { ciDate = toDS(r.checkin); } catch { ciDate = r.checkin.split("T")[0] || ""; } }
  if (!coDate && r.checkout) { try { coDate = toDS(r.checkout); } catch { coDate = r.checkout.split("T")[0] || ""; } }
  return { id: r.id, created_date: r.created, created_by: r.createdBy, last_mod_by: r.lastModBy || "", guest: r.guest, doc: r.doc, phone: r.phone, email: r.email || "", channel: r.channel, room_type: r.roomType, room_id: r.roomId, persons: r.persons || 1, checkin: r.checkin, checkout: r.checkout, ci_date: ciDate, ci_time: r.ciTime || "13:00", co_date: coDate, co_time: r.coTime || "12:00", state: r.state, total: r.total, advance: r.advance, balance: r.balance, payment: r.payment, comments: r.comments || "", checkout_verified_by: r.checkoutVerifiedBy || "", checkout_verified_user: r.checkoutVerifiedUser || "", advances: JSON.stringify(r.advances || []) };
}

/* ============================================
   SESSION & LOCAL PERSISTENCE
   ============================================ */
const SESSION_KEY = "tinoco_session";
const SESSION_TIMEOUT = 20 * 60 * 1000;
function saveSession(user) { try { localStorage.setItem(SESSION_KEY, JSON.stringify({ user, ts: Date.now() })); } catch {} }
function loadSession() { try { const raw = localStorage.getItem(SESSION_KEY); if (!raw) return null; const s = JSON.parse(raw); if (Date.now() - s.ts > SESSION_TIMEOUT || !loadAuth()) { clearSession(); return null; } return s.user; } catch { return null; } }
function clearSession() { try { [SESSION_KEY, AUTH_KEY, "tinoco_cache_v2"].forEach((k) => localStorage.removeItem(k)); } catch {} }

const NOTES_KEY = "tinoco_notes";
function loadNotes() { try { const r = localStorage.getItem(NOTES_KEY); return r ? JSON.parse(r) : []; } catch { return []; } }
function saveNotes(notes) { try { localStorage.setItem(NOTES_KEY, JSON.stringify(notes)); } catch {} }

/* Cache para carga rápida */
const CACHE_KEY = "tinoco_cache_v2";
/* La versión anterior guardaba contraseñas en el navegador: se borra lo que haya quedado. */
try { localStorage.removeItem("tinoco_cache"); if (!localStorage.getItem(AUTH_KEY)) localStorage.removeItem(SESSION_KEY); } catch {}
function loadCache() { try { const r = localStorage.getItem(CACHE_KEY); return r ? JSON.parse(r) : null; } catch { return null; } }
function saveCache(data) { if (!loadAuth()) return; try { localStorage.setItem(CACHE_KEY, JSON.stringify({ ...data, _ts: Date.now() })); } catch {} }

const INV_KEY = "tinoco_inventory";
const INV_ITEMS = ["toallas","sabanas","sobresabanas","fundas"];
const INV_LABELS = {toallas:"🧺 Toallas",sabanas:"🛏️ Sábanas",sobresabanas:"🛌 Sobresábanas",fundas:"🫧 Fundas"};
const INV_HAS_SIZES = {sabanas:true,sobresabanas:true};
const INV_DEFAULT = () => ({stock:0,stock15:0,stock2:0,confirmedBy:"",deliveries:[],ingresos:[]});
function loadInventory() { try { const r = localStorage.getItem(INV_KEY); if (!r) return null; const d = JSON.parse(r); if (d._date !== TODAY) return null; return d; } catch { return null; } }
function saveInventory(data) { try { localStorage.setItem(INV_KEY, JSON.stringify({ ...data, _date: TODAY })); } catch {} }

function useIsMobile(bp = 768) { const [m, sM] = useState(window.innerWidth <= bp); useEffect(() => { const h = () => sM(window.innerWidth <= bp); window.addEventListener("resize", h); return () => window.removeEventListener("resize", h); }, [bp]); return m; }

/* ============================================
   LOGIN PAGE
   ============================================ */
const LoginPage = memo(function LoginPage({ onLogin }) {
  const [u, sU] = useState(""); const [p, sP] = useState(""); const [err, sErr] = useState("");
  const [busy, sBusy] = useState(false);
  const login = async () => {
    if (busy || !u.trim() || !p) return;
    sBusy(true); sErr("");
    const r = await passwordLogin(u, p);
    if (!r.ok) { sErr(authError(r)); sBusy(false); return; }
    saveAuth(r.data);
    const list = await sbRest("users", "GET", null, "select=id,name,username&auth_id=eq." + r.data.user.id);
    if (list && list.length) { onLogin(dbToUser(list[0])); return; }
    clearSession(); sBusy(false);
    sErr(list ? "Tu usuario no tiene permiso para entrar." : "No hay conexión. Intenta de nuevo.");
  };
  return (<div className="login-bg"><div className="login-card"><div className="login-header"><span style={{ fontSize: 36 }}>🏨</span><h1>Tinoco Apart Hotel</h1><p>Sistema de Gestión</p></div><div className="fld" style={{ marginBottom: 10 }}><label>Usuario</label><input value={u} onChange={(e) => { sU(e.target.value); sErr(""); }} placeholder="usuario" /></div><div className="fld" style={{ marginBottom: 10 }}><label>Contraseña</label><input type="password" value={p} onChange={(e) => { sP(e.target.value); sErr(""); }} placeholder="contraseña" onKeyDown={(e) => e.key === "Enter" && login()} /></div>{err && <p className="login-err">{err}</p>}<button className="ba login-btn" onClick={login} disabled={busy}>{busy ? "Ingresando..." : "Ingresar"}</button><a className="web-link" href="https://tinoco-hotel-convenciones.vercel.app">Volver a la página web</a></div></div>);
});

/* ============================================
   MAIN APP
   ============================================ */
export default function App() {
  const [curUser, setCurUser] = useState(() => loadSession());
  const [loading, setLoading] = useState(() => !!curUser);
  const [pg, setPg] = useState("reg");
  const [users, setUsers] = useState([]);
  const [types, setTypes] = useState([]);
  const [rooms, setRooms] = useState([]);
  const [res, setRes] = useState([]);
  const [hols, setHols] = useState([]);
  const [clnOverrides, setClnOverrides] = useState({});
  const [calD, setCalD] = useState(TODAY);
  const [modal, setModal] = useState(null);
  const [selR, setSelR] = useState(null);
  const pollRef = useRef(null);
  const [connStatus, setConnStatus] = useState("connecting");

  const handleLogin = useCallback((user) => { saveSession(user); setLoading(true); setCurUser(user); }, []);
  const handleLogout = useCallback(() => {
    const a = loadAuth();
    clearSession(); setCurUser(null); setModal(null); setLoading(false);
    setUsers([]); setTypes([]); setRooms([]); setRes([]); setHols([]); setClnOverrides({});
    staticLoaded.current = false;
    if (a) authCall("logout?scope=local", null, a.access);
  }, []);
  useEffect(() => { _onAuthLost = handleLogout; return () => { _onAuthLost = null; }; }, [handleLogout]);
  /* Si se cierra la sesión en otra pestaña, también se cierra aquí. */
  useEffect(() => { const h = (e) => { if (e.key === AUTH_KEY && !e.newValue) handleLogout(); }; window.addEventListener("storage", h); return () => window.removeEventListener("storage", h); }, [handleLogout]);

  useEffect(() => { if (!curUser) return; const refresh = () => saveSession(curUser); const evts = ["click","keydown","scroll","touchstart"]; evts.forEach(e => window.addEventListener(e, refresh, {passive:true})); return () => evts.forEach(e => window.removeEventListener(e, refresh)); }, [curUser]);

  const staticLoaded = useRef(false);

  /* Cargar cache inmediatamente para UI instantáneo */
  const cacheLoaded = useRef(false);
  useEffect(() => {
    if (cacheLoaded.current) return;
    cacheLoaded.current = true;
    const c = loadCache();
    if (c && c.users) {
      setUsers(c.users); setTypes(c.types||[]); setRooms(c.rooms||[]); setRes(c.res||[]); setHols(c.hols||[]); setClnOverrides(c.cln||{});
      setConnStatus("ok"); setLoading(false);
    }
  }, []);

  const loadAll = useCallback(async (forceAll = false) => {
    try {
      if (!staticLoaded.current || forceAll) {
        if (!loadCache()) setConnStatus("connecting");
        const [u, t, r, rv, h, c] = await Promise.all([sbRest("users","GET",null,"select=id,name,username"),sbRest("room_types","GET",null,"select=*"),sbRest("rooms","GET",null,"select=*"),sbRest("reservations","GET",null,"select=*"),sbRest("holidays","GET",null,"select=*"),sbRest("cleaning_overrides","GET",null,"select=*")]);
        if (!loadAuth()) return;
        const anyOk = u || t || r || rv;
        if (anyOk) {
          setConnStatus("ok");
          const mu = u ? u.map(dbToUser) : []; const mt = t ? t.map(dbToType) : []; const mr = r ? r.map(dbToRoom) : []; const mrv = rv ? rv.map(dbToRes) : []; const mh = h ? h.map(dbToHol) : [];
          const mc = {};
          if (c) c.forEach((row) => { mc[row.override_key] = { key: row.override_key, roomId: row.room_id, status: row.status, by: row.done_by, at: row.done_at, user: row.registered_by }; });
          if (u) setUsers(mu); if (t) setTypes(mt); if (r) setRooms(mr); if (rv) setRes(mrv); if (h) setHols(mh);
          if (c) setClnOverrides(mc);
          saveCache({ users: mu, types: mt, rooms: mr, res: mrv, hols: mh, cln: mc });
          staticLoaded.current = true;
        } else {
          const st = getSbStatus();
          if (!loadCache()) setConnStatus(st.waking ? "waking" : "error");
        }
      } else {
        const [rv, c] = await Promise.all([sbRest("reservations","GET",null,"select=*"),sbRest("cleaning_overrides","GET",null,"select=*")]);
        if (!loadAuth()) return;
        if (rv) { const mrv = rv.map(dbToRes); setRes(mrv); const cc = loadCache(); if (cc) saveCache({...cc, res: mrv}); }
        if (c) { const mc = {}; c.forEach((row) => { mc[row.override_key] = { key: row.override_key, roomId: row.room_id, status: row.status, by: row.done_by, at: row.done_at, user: row.registered_by }; }); setClnOverrides(mc); const cc = loadCache(); if (cc) saveCache({...cc, cln: mc}); }
        if (rv || c) { setConnStatus("ok"); _sbStatus = { ..._sbStatus, ok: true, lastOk: Date.now() }; }
      }
    } catch (e) { console.error("Load error:", e); if (!loadCache()) setConnStatus("error"); }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (!curUser) return;
    loadAll(true);
    startKeepAlive();
    /* Flush queue on start if online */
    if (navigator.onLine) flushQueue().then(() => setPendingOps(loadQueue().length));
    pollRef.current = setInterval(() => { if (navigator.onLine) { loadAll(false); flushQueue().then(() => setPendingOps(loadQueue().length)); } }, 300000);
    return () => { clearInterval(pollRef.current); stopKeepAlive(); };
  }, [loadAll, curUser]);

  /* MEJORA: índice de reservas por roomId - se recalcula solo cuando cambia res */
  const resIndex = useMemo(() => buildResIndex(res), [res]);

  /* Online/Offline detection + sync */
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [pendingOps, setPendingOps] = useState(() => loadQueue().length);
  useEffect(() => {
    const goOnline = () => { setIsOnline(true); flushQueue().then(() => { setPendingOps(loadQueue().length); loadAll(false); }); };
    const goOffline = () => { setIsOnline(false); if (!loadCache()) setConnStatus("offline"); else setConnStatus("offline"); };
    window.addEventListener("online", goOnline);
    window.addEventListener("offline", goOffline);
    _onSyncDone = (remaining) => setPendingOps(remaining);
    return () => { window.removeEventListener("online", goOnline); window.removeEventListener("offline", goOffline); _onSyncDone = null; };
  }, [loadAll]);

  /* Helper: actualiza cache local después de cambios */
  const updateLocalCache = useCallback((key, updater) => {
    const cc = loadCache();
    if (cc) { cc[key] = updater(cc[key]); saveCache(cc); }
  }, []);

  /* CRUD con offline-first: optimistic local + sbWrite (encola si sin red) */
  const addReservation = useCallback(async (data) => {
    const nr = { ...data, id: genId(), created: TODAY, createdBy: curUser.name };
    setRes((p) => { const n = [...p, nr]; updateLocalCache("res", () => n); return n; });
    const r = await sbWrite("reservations", "POST", [resToDb(nr)]);
    if (r === "queued") setPendingOps(loadQueue().length);
  }, [curUser, updateLocalCache]);

  const updateReservation = useCallback(async (id, data) => {
    setRes((p) => { const n = p.map((r) => r.id === id ? { ...r, ...data } : r); updateLocalCache("res", () => n); return n; });
    const d = resToDb(data); delete d.id;
    const r = await sbWrite("reservations", "PATCH", d, "id=eq." + id);
    if (r === "queued") setPendingOps(loadQueue().length);
  }, [updateLocalCache]);

  const deleteReservation = useCallback(async (id) => {
    setRes((p) => { const n = p.filter((r) => r.id !== id); updateLocalCache("res", () => n); return n; });
    const r = await sbWrite("reservations", "DELETE", null, "id=eq." + id);
    if (r === "queued") setPendingOps(loadQueue().length);
  }, [updateLocalCache]);

  const addRoom = useCallback(async (data) => { const room = { ...data, photos: [], obs: [] }; setRooms((p) => { const n = [...p, room]; updateLocalCache("rooms", () => n); return n; }); const r = await sbWrite("rooms", "POST", [{ id: room.id, name: room.name, type_id: room.type, floor: room.floor, photos: "[]", observations: "[]" }]); if (r === "queued") setPendingOps(loadQueue().length); }, [updateLocalCache]);
  const updateRoom = useCallback(async (id, data) => { setRooms((p) => { const n = p.map((r) => r.id === id ? data : r); updateLocalCache("rooms", () => n); return n; }); const r = await sbWrite("rooms", "PATCH", { name: data.name, type_id: data.type, floor: data.floor, photos: JSON.stringify(data.photos || []), observations: JSON.stringify(data.obs || []) }, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, [updateLocalCache]);
  const deleteRoom = useCallback(async (id) => { setRooms((p) => { const n = p.filter((r) => r.id !== id); updateLocalCache("rooms", () => n); return n; }); const r = await sbWrite("rooms", "DELETE", null, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, [updateLocalCache]);
  const addType = useCallback(async (data) => { setTypes((p) => { const n = [...p, data]; updateLocalCache("types", () => n); return n; }); const r = await sbWrite("room_types", "POST", [{ id: data.id, name: data.name, base_price: data.base, high_price: data.high, capacity: data.cap, beds_plaza_media: data.beds15, beds_dos_plazas: data.beds2 }]); if (r === "queued") setPendingOps(loadQueue().length); }, [updateLocalCache]);
  const updateType = useCallback(async (id, data) => { setTypes((p) => { const n = p.map((t) => t.id === id ? { ...t, ...data } : t); updateLocalCache("types", () => n); return n; }); const r = await sbWrite("room_types", "PATCH", { name: data.name, base_price: data.base, high_price: data.high, capacity: data.cap, beds_plaza_media: data.beds15, beds_dos_plazas: data.beds2 }, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, [updateLocalCache]);
  const deleteType = useCallback(async (id) => { if (rooms.some((r) => r.type === id) || res.some((r) => r.roomType === id)) return alert("No se puede eliminar: tipo en uso."); setTypes((p) => { const n = p.filter((t) => t.id !== id); updateLocalCache("types", () => n); return n; }); const r = await sbWrite("room_types", "DELETE", null, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, [rooms, res, updateLocalCache]);
  const addHoliday = useCallback(async (data) => { setHols((p) => [...p, data]); const r = await sbWrite("holidays", "POST", [{ id: data.id, name: data.name, start_date: data.s, end_date: data.e, icon: data.icon }]); if (r === "queued") setPendingOps(loadQueue().length); }, []);
  const updateHoliday = useCallback(async (id, data) => { setHols((p) => p.map((h) => h.id === id ? { ...h, ...data } : h)); const r = await sbWrite("holidays", "PATCH", { name: data.name, start_date: data.s, end_date: data.e, icon: data.icon }, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, []);
  const deleteHoliday = useCallback(async (id) => { setHols((p) => p.filter((h) => h.id !== id)); const r = await sbWrite("holidays", "DELETE", null, "id=eq." + id); if (r === "queued") setPendingOps(loadQueue().length); }, []);
  const markCleaningDone = useCallback(async (key, roomId, by, userName) => { setClnOverrides((p) => ({ ...p, [key]: { key, roomId, status: "limpio", by, at: new Date().toISOString(), user: userName } })); const r = await sbWrite("cleaning_overrides", "POST", [{ override_key: key, room_id: roomId, status: "limpio", done_by: by, done_at: new Date().toISOString(), registered_by: userName }], "", "return=representation,resolution=merge-duplicates"); if (r === "queued") setPendingOps(loadQueue().length); }, []);
  const undoCleaningDone = useCallback(async (key) => { setClnOverrides((p) => { const n = { ...p }; delete n[key]; return n; }); const r = await sbWrite("cleaning_overrides", "DELETE", null, "override_key=eq." + key); if (r === "queued") setPendingOps(loadQueue().length); }, []);

  const conflicts = useMemo(() => {
    const result = []; const active = res.filter((r) => r.state !== "Cancelado" && r.state !== "Finalizado");
    for (let i = 0; i < active.length; i++) { for (let j = i + 1; j < active.length; j++) { const a = active[i], b = active[j]; if (a.roomId !== b.roomId) continue; if (toDS(a.checkin) < toDS(b.checkout) && toDS(b.checkin) < toDS(a.checkout)) result.push({ a, b, room: a.roomId }); } }
    return result;
  }, [res]);

  const nav = [
    { id: "reg", l: "Registro", i: "📋" },
    { id: "disp", l: "Disponibilidad", i: "📅" },
    { id: "hab", l: "Habitaciones", i: "🏨" },
    { id: "lim", l: "Limpieza", i: "🧹" },
    { id: "avisos", l: conflicts.length > 0 ? `Avisos (${conflicts.length})` : "Avisos", i: "⚠️" },
  ];

  if (loading) return (<div className="login-bg"><div className="login-card" style={{ textAlign: "center" }}><span style={{ fontSize: 48, display: "block", marginBottom: 16 }}>🏨</span><h2 style={{ fontFamily: "var(--FD)", fontSize: 18, color: "#6B3410", marginBottom: 8 }}>Tinoco Apart Hotel</h2><p style={{ fontSize: 13, color: "#888" }}>{connStatus === "waking" ? "⏳ Despertando base de datos..." : connStatus === "error" ? "⚠️ Intentando conectar..." : "Cargando datos..."}</p>{connStatus === "waking" && <p style={{ fontSize: 11, color: "#e67e22", marginTop: 8 }}>Supabase free se duerme tras inactividad. Espera ~30 seg...</p>}<div style={{ marginTop: 20 }}><div style={{ width: 40, height: 40, border: "4px solid #e0dcd6", borderTopColor: connStatus === "waking" ? "#e67e22" : connStatus === "error" ? "#c0392b" : "#8B4513", borderRadius: "50%", animation: "spin 1s linear infinite", margin: "0 auto" }} /></div>{connStatus === "error" && <button className="ba" style={{marginTop:16,fontSize:12}} onClick={()=>{setLoading(true);loadAll(true);}}>🔄 Reintentar</button>}</div></div>);
  if (!curUser) return (<LoginPage onLogin={handleLogin} />);

  return (
    <div className="app">
      <header className="hdr">
        <div className="hdr-l"><span className="hdr-ico">🏨</span><div><h1 className="hdr-t">Tinoco Apart Hotel</h1><p className="hdr-s">Sistema de Gestión — {!isOnline ? "📴 Sin internet" + (pendingOps > 0 ? ` (${pendingOps} pendiente${pendingOps>1?"s":""})` : " (modo local)") : connStatus === "ok" ? (pendingOps > 0 ? `⏳ Sincronizando ${pendingOps}...` : "En línea") : connStatus === "waking" ? "⏳ Reconectando..." : connStatus === "error" ? "⚠️ Sin conexión" : "Conectando..."}</p></div></div>
        <nav className="hdr-nav">
          {nav.map((n2) => (<button key={n2.id} className={"nv" + (pg === n2.id ? " ac" : "") + (n2.id === "avisos" && conflicts.length > 0 && pg !== "avisos" ? " nv-warn" : "")} onClick={() => setPg(n2.id)} style={n2.id === "avisos" && conflicts.length > 0 ? { color: "#ff6b6b" } : undefined}><span className="ni">{n2.i}</span>{n2.l}</button>))}
          <div className="hdr-user"><span className="hdr-uname">👤 {curUser.name}</span><span style={{ fontSize: 8, color: isOnline ? "#4caf50" : "#e67e22", marginLeft: 4 }}>●</span>{pendingOps>0&&<span style={{fontSize:10,background:"#e67e22",color:"#fff",padding:"1px 6px",borderRadius:10,marginLeft:4}}>{pendingOps}</span>}<button className="hdr-logout" onClick={()=>{flushQueue().then(()=>{setPendingOps(loadQueue().length);loadAll(true);});}} title="Sincronizar datos">🔄</button><a className="hdr-logout hdr-web" href="https://tinoco-hotel-convenciones.vercel.app" target="_blank" rel="noopener">Página web</a><button className="hdr-logout" onClick={handleLogout}>Salir</button></div>
        </nav>
      </header>
      <main className="cnt">
        {pg === "reg" && <PgReg res={res} resIndex={resIndex} deleteReservation={deleteReservation} rooms={rooms} types={types} setModal={setModal} curUser={curUser} />}
        {pg === "disp" && <PgDisp rooms={rooms} types={types} res={res} resIndex={resIndex} hols={hols} calD={calD} setCalD={setCalD} setModal={setModal} setPg={setPg} />}
        {pg === "hab" && <PgHab rooms={rooms} updateRoom={updateRoom} deleteRoom={deleteRoom} types={types} addType={addType} updateType={updateType} deleteType={deleteType} sel={selR} setSel={setSelR} setModal={setModal} />}
        {pg === "lim" && <PgLim rooms={rooms} types={types} res={res} cln={clnOverrides} markCleaningDone={markCleaningDone} undoCleaningDone={undoCleaningDone} curUser={curUser} users={users} />}
        {pg === "avisos" && <PgAvisos conflicts={conflicts} rooms={rooms} types={types} setModal={setModal} setPg={setPg} curUser={curUser} />}
      </main>
      {modal?.t === "res" && <MdlRes data={modal.d} rooms={rooms} types={types} curUser={curUser} users={users} onSave={(d) => { if (modal.d) updateReservation(modal.d.id, { ...modal.d, ...d }); else addReservation(d); setModal(null); }} onClose={() => setModal(null)} />}
      {modal?.t === "addRoom" && <MdlAddRm types={types} onSave={(d) => { addRoom(d); setModal(null); }} onClose={() => setModal(null)} />}
    </div>
  );
}

/* ============================================
   PgReg - Registro (con memo)
   ============================================ */
const PgReg = memo(function PgReg({ res, resIndex, deleteReservation, rooms, types, setModal, curUser }) {
  const [q, sQ] = useState(""); const [sf, sSf] = useState("all");
  const now = new Date();
  const [statsMonth, setStatsMonth] = useState(now.getMonth());
  const [statsYear, setStatsYear] = useState(now.getFullYear());
  const [showAvail, setShowAvail] = useState(false);
  const [availType, setAvailType] = useState("all");

  const todayAvail = useMemo(() => {
    const sorted = rooms.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return sorted.map(rm => {
      const { am, pm, ar, pr } = roomSt(rm.id, TODAY, res, resIndex);
      const tp = types.find(t => t.id === rm.type);
      const isFree = am === "free" && pm === "free";
      return { room: rm, tp, am, pm, ar, pr, isFree };
    });
  }, [rooms, res, resIndex, types]);
  const freeCount = todayAvail.filter(a => a.isFree).length;
  const occCount = todayAvail.filter(a => !a.isFree).length;

  const fl = useMemo(() => res.filter((r) => {
    /* Normalizar fechas siempre a través de toDS para comparación fiable */
    let ci = "";
    let co = "";
    try {
      if (r.checkin) ci = toDS(r.checkin);
      else if (r.ciDate) ci = toDS(r.ciDate + "T12:00:00");
    } catch { ci = ""; }
    try {
      if (r.checkout) co = toDS(r.checkout);
      else if (r.coDate) co = toDS(r.coDate + "T12:00:00");
    } catch { co = ""; }
    /* Validar que sean fechas reales (no NaN) */
    if (ci && ci.includes("NaN")) ci = "";
    if (co && co.includes("NaN")) co = "";
    const mStart = statsYear + "-" + String(statsMonth + 1).padStart(2, "0") + "-01";
    const mEnd = statsYear + "-" + String(statsMonth + 1).padStart(2, "0") + "-" + String(new Date(statsYear, statsMonth + 1, 0).getDate()).padStart(2, "0");
    /* Si no hay fechas válidas, incluir la reserva para que nunca se pierda */
    const inMonth = (!ci || !co) ? true : (ci <= mEnd && co >= mStart);
    if (!inMonth) return false;
    /* "Todos" muestra TODAS las reservas sin ocultar ningún estado */
    if (sf !== "all" && r.state !== sf) return false;
    if (q) { const s = q.toLowerCase(); return r.guest.toLowerCase().includes(s) || r.id.toLowerCase().includes(s) || r.doc.includes(s) || r.roomId.includes(s); }
    return true;
  }), [res, q, sf, statsMonth, statsYear]);

  const prevMonth = () => { if (statsMonth === 0) { setStatsMonth(11); setStatsYear(statsYear - 1); } else setStatsMonth(statsMonth - 1); };
  const nextMonth = () => { if (statsMonth === 11) { setStatsMonth(0); setStatsYear(statsYear + 1); } else setStatsMonth(statsMonth + 1); };
  const sl = (s) => (s === "occ" ? "Ocupado" : s === "res" ? "Reservado" : "Libre");

  return (
    <div className="fi">
      <div className="pt"><h2 className="ptt">Registro de Huéspedes</h2><div className="ptr"><div className="sb"><span className="si">🔍</span><input placeholder="Buscar..." value={q} onChange={(e) => sQ(e.target.value)} /></div><button className="ba" onClick={() => setModal({ t: "res", d: null })}>+ Nueva Reserva</button></div></div>
      <div className="stats-date-row">
        <span style={{ fontSize: 13, fontWeight: 600 }}>Estado al:</span>
        <button className="bc bsm" onClick={prevMonth}>◀</button>
        <span style={{ fontSize: 14, fontWeight: 700, color: "var(--ad)", minWidth: 140, textAlign: "center" }}>{MN[statsMonth]} {statsYear}</span>
        <button className="bc bsm" onClick={nextMonth}>▶</button>
        {(statsMonth !== now.getMonth() || statsYear !== now.getFullYear()) && <button className="bc bsm" onClick={() => { setStatsMonth(now.getMonth()); setStatsYear(now.getFullYear()); }}>Hoy</button>}
      </div>
      <div style={{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap"}}>
        <button className={showAvail?"bd":"ba"} style={{flex:1,minWidth:200,fontWeight:600}} onClick={()=>setShowAvail(!showAvail)}>🏨 Disponibilidad HOY — {freeCount} libres / {occCount} ocupadas</button>
      </div>
      {showAvail && (
        <div className="crd" style={{marginBottom:16}}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:8}}>
            <h4 style={{fontSize:14,color:"#6B3410",margin:0}}>📋 Disponibilidad Hoy — {new Date(TODAY+"T12:00:00").toLocaleDateString("es-PE",{weekday:"long",day:"numeric",month:"long",year:"numeric"})}</h4>
            <div style={{display:"flex",gap:8,alignItems:"center"}}>
              <select value={availType} onChange={e=>setAvailType(e.target.value)} style={{fontSize:12,padding:"4px 8px",width:"auto"}}>
                <option value="all">Todos los tipos</option>
                {types.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}
              </select>
              <button className="bc bsm" onClick={()=>setShowAvail(false)}>Cerrar ×</button>
            </div>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fill,minmax(140px,1fr))",gap:8}}>
            {todayAvail.filter(a => availType === "all" || a.room.type === availType).map(({room,tp,am,pm,ar,pr,isFree})=>{
              const bgColor = isFree ? "#e8f8ee" : (am==="occ"||pm==="occ") ? "#fde8e5" : "#fef3e2";
              const borderColor = isFree ? "#a5d6a7" : (am==="occ"||pm==="occ") ? "#f5c6cb" : "#ffe082";
              const stColor = isFree ? "#2e7d32" : (am==="occ"||pm==="occ") ? "#c0392b" : "#e67e22";
              return (
                <div key={room.id} style={{background:bgColor,border:"1px solid "+borderColor,borderRadius:8,padding:10,textAlign:"center"}}>
                  <div style={{fontFamily:"var(--FD)",fontSize:18,fontWeight:700,color:stColor}}>{room.name}</div>
                  <div style={{fontSize:10,color:"#666"}}>{tp?.name}</div>
                  {isFree ? <div style={{fontSize:11,fontWeight:600,color:"#2e7d32",marginTop:4}}>🟢 LIBRE</div> : (
                    am === pm ? <div style={{fontSize:10,color:stColor,marginTop:4,fontWeight:600}}>{sl(am)}{ar ? <div style={{fontWeight:400,fontSize:9,color:"#555"}}>{ar.guest.split(" ")[0]}</div> : null}</div> : (
                      <div style={{display:"flex",gap:2,marginTop:4,fontSize:9}}>
                        <div style={{flex:1,padding:2,borderRadius:4,background:am==="free"?"#e8f8ee":am==="occ"?"#fde8e5":"#fef3e2"}}><strong>AM</strong> {sl(am)}</div>
                        <div style={{flex:1,padding:2,borderRadius:4,background:pm==="free"?"#e8f8ee":pm==="occ"?"#fde8e5":"#fef3e2"}}><strong>PM</strong> {sl(pm)}</div>
                      </div>
                    )
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}
      <div className="fr">
        {["all", ...RSTATES].map((s) => (<button key={s} className={"fb" + (sf === s ? " ac" : "")} onClick={() => sSf(s)}>{s === "all" ? "Todos" : s}</button>))}
        <span style={{marginLeft:"auto",fontSize:11,color:"var(--mu)",fontStyle:"italic"}}>{fl.length} reserva{fl.length!==1?"s":""} en {MN[statsMonth]}</span>
      </div>
      {/* Desktop */}
      <div className="tw desk-only"><table className="tb"><thead><tr><th>ID</th><th>Huésped</th><th>DNI</th><th>Canal</th><th>Hab.</th><th>Check-in</th><th>Check-out</th><th>Estado</th><th>Total</th><th>Adelantos</th><th>Saldo</th><th>Pago</th><th>Conformidad</th><th></th></tr></thead><tbody>
        {fl.length === 0 && <tr><td colSpan={14} className="empty">No hay reservas en {MN[statsMonth]}</td></tr>}
        {fl.map((r) => (<tr key={r.id}><td className="tid">{r.id}</td><td className="tgst">{r.guest}</td><td>{r.doc}</td><td>{r.channel}</td><td className="trm">{r.roomId}</td><td>{fmtDT(r.checkin)}</td><td>{fmtDT(r.checkout)}</td><td><span className={"badge b-" + r.state.toLowerCase()}>{r.state}</span></td><td className="tmny">S/ {r.total}</td><td className="tmny">S/ {(r.advances || []).reduce((s2, a) => s2 + (Number(a.amount)||0), 0) || r.advance || 0}</td><td className={"tmny " + (r.balance > 0 ? "debt" : "paid")}>S/ {r.balance}</td><td>{r.payment}</td>
          <td style={{ fontSize: 11 }}>{(() => { const pA = (r.advances || []).some((a) => a.amount > 0 && !a.verifiedBy); const pC = r.state === "Finalizado" && !r.checkoutVerifiedBy; if (pA || pC) return <span style={{ color: "#e67e22", fontWeight: 600 }}>⚠️ Por validar</span>; if (r.state === "Finalizado" && r.checkoutVerifiedBy) return <span style={{ color: "#27ae60" }}>✅ {r.checkoutVerifiedBy}</span>; if ((r.advances || []).some((a) => a.verifiedBy)) return <span style={{ color: "#27ae60" }}>✅ Pagos OK</span>; return <span style={{ color: "#999" }}>—</span>; })()}</td>
          <td className="tact"><button className="ab" onClick={() => setModal({ t: "res", d: r })}>✏️</button><button className="ab" onClick={() => { if (confirm("¿Eliminar " + r.id + "?")) deleteReservation(r.id); }}>🗑️</button></td>
        </tr>))}
      </tbody></table></div>
      {/* Mobile */}
      <div className="mob-only">
        {fl.length === 0 && <div className="crd" style={{ textAlign: "center", color: "#999", padding: 24 }}>No hay reservas en {MN[statsMonth]}</div>}
        {fl.map((r) => { const tA = (r.advances || []).reduce((s2, a) => s2 + (Number(a.amount)||0), 0) || r.advance || 0; return (
          <div key={r.id} className="mob-card"><div className="mob-top"><span className="tid">{r.id}</span><span className={"badge b-" + r.state.toLowerCase()}>{r.state}</span></div><div className="mob-guest">{r.guest}</div>
            <div className="mob-row"><span>🏨 <strong>{r.roomId}</strong></span><span>👥 {r.persons}</span><span>📞 {r.channel}</span></div>
            <div className="mob-row"><span>📥 {fmtDT(r.checkin)}</span></div><div className="mob-row"><span>📤 {fmtDT(r.checkout)}</span></div>
            <div className="mob-money"><div><span className="mob-lbl">Total</span><span className="mob-val">S/ {r.total}</span></div><div><span className="mob-lbl">Adelantos</span><span className="mob-val" style={{color:"#27ae60"}}>S/ {tA}</span></div><div><span className="mob-lbl">Saldo</span><span className="mob-val" style={{color: r.balance > 0 ? "#c0392b" : "#27ae60"}}>S/ {r.balance}</span></div></div>
            {r.comments && <div style={{ fontSize: 11, color: "#666", marginTop: 4, fontStyle: "italic" }}>💬 {r.comments}</div>}
            <div className="mob-actions"><button className="ba bsm" style={{ flex: 1 }} onClick={() => setModal({ t: "res", d: r })}>✏️ Editar</button><button className="bd bsm" onClick={() => { if (confirm("¿Eliminar " + r.id + "?")) deleteReservation(r.id); }}>🗑️</button></div>
          </div>); })}
      </div>
    </div>
  );
});

/* ============================================
   MdlRes - Modal de Reserva
   ============================================ */
function MdlRes({ data, rooms, types, curUser, users, onSave, onClose }) {
  const AUTH_USERS = users || [];
  const initAdv = (d) => { if (d?.advances?.length > 0) return d.advances; if (d?.advance > 0) return [{ amount: d.advance, verifiedBy: "", verifiedUser: "", date: d.created || TODAY }]; return []; };
  const [f, sF] = useState(() => {
    const d = data || { guest:"",doc:"",phone:"",email:"",channel:"WhatsApp",roomType:types[0]?.id||"",roomId:rooms[0]?.id||"",persons:1,ciDate:"",ciTime:"13:00",coDate:"",coTime:"12:00",checkin:"",checkout:"",state:"Reservado",total:0,advance:0,balance:0,payment:"Efectivo",comments:"",checkoutVerifiedBy:"",checkoutVerifiedUser:"",advances:[],lastModBy:"" };
    if (d.checkin && !d.ciDate) { const p2 = d.checkin.split("T"); d.ciDate = p2[0]||""; d.ciTime = (p2[1]||"13:00").substring(0,5); }
    if (d.checkout && !d.coDate) { const p2 = d.checkout.split("T"); d.coDate = p2[0]||""; d.coTime = (p2[1]||"12:00").substring(0,5); }
    return { ...d, checkoutVerifiedBy: d.checkoutVerifiedBy||"", checkoutVerifiedUser: d.checkoutVerifiedUser||"" };
  });
  const [advs, setAdvs] = useState(() => initAdv(data));
  const [coV, setCoV] = useState({ by: data?.checkoutVerifiedBy||"", user: data?.checkoutVerifiedUser||"" });
  const [authM, setAuthM] = useState(null); const [authU, setAuthU] = useState(""); const [authP, setAuthP] = useState(""); const [authE, setAuthE] = useState("");
  const tAdv = advs.reduce((a2,a) => a2+(Number(a.amount)||0), 0);
  const bal = (Number(f.total)||0) - tAdv;
  const s = (k,v) => { const u = {...f,[k]:v}; if (k==="roomType"){const ar=rooms.filter(r=>r.type===v);if(ar.length)u.roomId=ar[0].id;} sF(u); };
  const addAdv = () => { if(advs.length>=4)return alert("Máximo 4"); setAdvs(p=>[...p,{amount:0,verifiedBy:"",verifiedUser:"",date:TODAY}]); };
  const updAdv = (i,k,v) => setAdvs(p=>p.map((a,j)=>j===i?{...a,[k]:v}:a));
  const rmAdv = (i) => setAdvs(p=>p.filter((_,j)=>j!==i));
  const startAuth = (type,index) => { setAuthM({type,index}); setAuthU(""); setAuthP(""); setAuthE(""); };
  const [authB, setAuthB] = useState(false);
  const confirmAuth = async () => {
    if(authB||!authU.trim()||!authP)return;
    setAuthB(true);setAuthE("");
    const r=await passwordLogin(authU,authP);
    if(!r.ok){setAuthE(authError(r));setAuthB(false);return;}
    const list=await sbRest("users","GET",null,"select=id,name,username&auth_id=eq."+r.data.user.id);
    authCall("logout?scope=local",null,r.data.access_token);
    setAuthB(false);
    if(!list||!list.length){setAuthE(list?"Ese usuario no tiene permiso.":"No hay conexión. Intenta de nuevo.");return;}
    const found=dbToUser(list[0]);
    if(authM.type==="checkout"){setCoV({by:found.name,user:found.user});}
    else{updAdv(authM.index,"verifiedBy",found.name);updAdv(authM.index,"verifiedUser",found.user);}
    setAuthM(null);
  };
  const sv = () => {
    if(!f.guest||!f.doc||!f.ciDate||!f.coDate)return alert("Completa campos obligatorios");
    const checkin=f.ciDate+"T"+(f.ciTime||"13:00"),checkout=f.coDate+"T"+(f.coTime||"12:00");
    if(f.state==="Finalizado"&&bal>0)return alert("Saldo pendiente S/ "+bal);
    onSave({...f,checkin,checkout,advances:advs.map(a=>({...a,amount:Number(a.amount)||0})),advance:tAdv,balance:bal,total:+f.total,lastModBy:curUser.name,checkoutVerifiedBy:coV.by,checkoutVerifiedUser:coV.user});
  };
  const frms=rooms.filter(r=>r.type===f.roomType);
  const roomOpts=frms.length?frms.map(r=>({v:r.id,l:r.name})):rooms.map(r=>({v:r.id,l:r.name}));
  const showCoV=f.state==="Finalizado";
  const isAuth=AUTH_USERS.some(au=>au.user===curUser.user);
  return (
    <div className="mbg" onClick={onClose}><div className="mdl" style={{position:"relative"}} onClick={e=>e.stopPropagation()}>
      <h3>{data?"Editar "+data.id:"Nueva Reserva"}</h3>
      <p style={{fontSize:11,color:"#888",marginBottom:12}}>Por: <strong>{data?.createdBy||curUser.name}</strong>{data?.lastModBy&&data.lastModBy!==data.createdBy&&<span> · Mod: <strong>{data.lastModBy}</strong></span>}</p>
      <div className="fg">
        <Fld label="Nombre *" value={f.guest} onChange={v=>s("guest",v)} /><Fld label="DNI *" value={f.doc} onChange={v=>s("doc",v)} /><Fld label="Teléfono" value={f.phone} onChange={v=>s("phone",v)} /><Fld label="Email" value={f.email} onChange={v=>s("email",v)} />
        <Fld label="Canal" type="select" opts={CHANNELS} value={f.channel} onChange={v=>s("channel",v)} /><Fld label="Tipo Hab." type="select" opts={types.map(t=>({v:t.id,l:t.name}))} value={f.roomType} onChange={v=>s("roomType",v)} />
        <Fld label="Habitación" type="select" opts={roomOpts} value={f.roomId} onChange={v=>s("roomId",v)} /><Fld label="Personas" type="number" min={1} value={f.persons} onChange={v=>s("persons",v)} />
        <Fld label="Fecha Check-in *" type="date" value={f.ciDate} onChange={v=>s("ciDate",v)} /><Fld label="Hora Check-in" type="time" value={f.ciTime} onChange={v=>s("ciTime",v)} />
        <Fld label="Fecha Check-out *" type="date" value={f.coDate} onChange={v=>s("coDate",v)} /><Fld label="Hora Check-out" type="time" value={f.coTime} onChange={v=>s("coTime",v)} />
        <Fld label="Estado" type="select" opts={RSTATES} value={f.state} onChange={v=>s("state",v)} /><Fld label="Pago" type="select" opts={PAYS} value={f.payment} onChange={v=>s("payment",v)} />
        {advs.some(a=>a.verifiedBy)&&!isAuth?<div className="fld"><label>Total S/ 🔒</label><input type="number" value={f.total} readOnly style={{background:"#f0f0f0",cursor:"not-allowed"}}/></div>:<Fld label="Total S/" type="number" min={0} value={f.total} onChange={v=>s("total",v)} />}
      </div>
      <div style={{marginTop:14,padding:12,background:"#f9f7f4",borderRadius:8,border:"1px solid #e0dcd6"}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:8,flexWrap:"wrap"}}><span style={{fontSize:12,fontWeight:700,color:"#6B3410"}}>💵 ADELANTOS ({advs.length}/4)</span>{advs.length<4&&<button className="ba bsm" onClick={addAdv}>+ Adelanto</button>}</div>
        {advs.length===0&&<p style={{fontSize:12,color:"#999"}}>Sin adelantos</p>}
        {advs.map((a,i)=>{const lk=a.verifiedBy&&!isAuth;return(
          <div key={i} className="adv-row" style={lk?{opacity:.85}:undefined}>
            <div className="adv-num">#{i+1}</div>
            <div className="fld" style={{flex:1}}><label>Monto S/{lk?" 🔒":""}</label><input type="number" min={0} value={a.amount} readOnly={lk} style={lk?{background:"#f0f0f0",cursor:"not-allowed"}:undefined} onChange={e=>updAdv(i,"amount",e.target.value)}/></div>
            <div style={{flex:1.3,display:"flex",flexDirection:"column",gap:3}}><label style={{fontSize:11,fontWeight:600,color:"#666",textTransform:"uppercase",letterSpacing:".3px"}}>Conformidad</label>
              {a.verifiedBy?<span style={{fontSize:12,color:"#27ae60",fontWeight:600,padding:"7px 0"}}>✅ {a.verifiedBy}</span>:Number(a.amount)>0?<button className="bc bsm" style={{fontSize:11}} onClick={()=>startAuth("adv",i)}>🔐 Validar</button>:<span style={{fontSize:11,color:"#999",padding:"7px 0"}}>—</span>}
            </div>
            {lk?<span style={{marginTop:16,fontSize:10,color:"#999",width:24,textAlign:"center"}}>🔒</span>:<button className="ab" style={{marginTop:16}} onClick={()=>rmAdv(i)}>🗑️</button>}
          </div>);})}
        <div style={{display:"flex",gap:16,marginTop:8,fontSize:13,fontWeight:600,flexWrap:"wrap"}}><span>Adelantos: <span style={{color:"#27ae60"}}>S/ {tAdv}</span></span><span>Saldo: <span style={{color:bal>0?"#c0392b":"#27ae60"}}>S/ {bal}</span></span></div>
      </div>
      {showCoV&&<div style={{marginTop:14,background:coV.by?"#e8f5e9":"#fff8e1",padding:12,borderRadius:8,border:"1px solid "+(coV.by?"#a5d6a7":"#ffe082")}}><span style={{fontSize:12,fontWeight:700,color:coV.by?"#2e7d32":"#e65100"}}>{coV.by?"✅ CHECKOUT VERIFICADO":"⚠️ VERIFICACIÓN"}</span>{coV.by?<p style={{fontSize:12,color:"#2e7d32",marginTop:4}}>Por: <strong>{coV.by}</strong></p>:<div style={{marginTop:8}}><button className="bc bsm" onClick={()=>startAuth("checkout")}>🔐 Validar checkout</button></div>}</div>}
      <div className="fld fw" style={{marginTop:10}}><label>Comentarios</label><textarea value={f.comments} onChange={e=>s("comments",e.target.value)}/></div>
      <div className="mf"><button className="bc" onClick={onClose}>Cancelar</button><button className="ba" onClick={sv}>{data?"Guardar":"Crear"}</button></div>
      {authM&&<div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.6)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:2000,padding:16}}><div style={{background:"#fff",padding:24,borderRadius:12,width:"100%",maxWidth:340,boxShadow:"0 8px 24px rgba(0,0,0,.3)"}} onClick={e=>e.stopPropagation()}>
        <h4 style={{fontSize:14,marginBottom:4,color:"#6B3410"}}>🔐 Validar {authM.type==="checkout"?"Checkout":"Adelanto #"+(authM.index+1)}</h4>
        <p style={{fontSize:11,color:"#888",marginBottom:12}}>Ingresa tus credenciales</p>
        <div className="fld"><label>Usuario</label><input value={authU} onChange={e=>{setAuthU(e.target.value);setAuthE("");}} placeholder="usuario" autoComplete="off"/></div>
        <div className="fld" style={{marginTop:8}}><label>Contraseña</label><input type="password" value={authP} onChange={e=>{setAuthP(e.target.value);setAuthE("");}} placeholder="contraseña" onKeyDown={e=>e.key==="Enter"&&confirmAuth()} autoComplete="off"/></div>
        {authE&&<p style={{color:"#c0392b",fontSize:11,marginTop:6}}>{authE}</p>}
        <div style={{display:"flex",gap:8,marginTop:14}}><button className="ba bsm" onClick={confirmAuth} disabled={authB}>{authB?"Revisando...":"Confirmar"}</button><button className="bc bsm" onClick={()=>setAuthM(null)}>Cancelar</button></div>
      </div></div>}
    </div></div>
  );
}

/* ============================================
   PgDisp - Disponibilidad (con memo + resIndex)
   ============================================ */
const PgDisp = memo(function PgDisp({ rooms, types, res, resIndex, hols, calD, setCalD, setModal, setPg }) {
  const isMobile = useIsMobile();
  const bef = isMobile ? 2 : 3, aft = isMobile ? 2 : 4;
  const days = useMemo(() => { const r = []; for (let i = -bef; i <= aft; i++) r.push(addD(calD, i)); return r; }, [calD, bef, aft]);
  const [dispInput, setDispInput] = useState(() => { const p = calD.split("-"); return p[2]+"/"+p[1]+"/"+p[0]; });
  const [tt, sTt] = useState(null);
  const [filtRoom, setFiltRoom] = useState("all"); const [filtType, setFiltType] = useState("all");
  const sl = (s) => (s === "occ" ? "OCUP." : s === "res" ? "RESERV." : "LIBRE");
  const sc = (s) => (s === "occ" ? "co" : s === "res" ? "cr" : "cf");
  const filteredRooms = useMemo(() => { let fr = rooms; if (filtType !== "all") fr = fr.filter(r => r.type === filtType); if (filtRoom !== "all") fr = fr.filter(r => r.id === filtRoom); return fr.slice().sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })); }, [rooms, filtType, filtRoom]);
  const applyDate = (val) => { setDispInput(val); const m = val.match(/^(\d{2})\/(\d{2})\/(\d{4})$/); if (m) setCalD(m[3]+"-"+m[2]+"-"+m[1]); };
  const onDateBlur = () => { const p = calD.split("-"); setDispInput(p[2]+"/"+p[1]+"/"+p[0]); };
  const navDate = (off) => { const nd = addD(calD, off); setCalD(nd); const p = nd.split("-"); setDispInput(p[2]+"/"+p[1]+"/"+p[0]); };

  return (
    <div className="fi">
      <div className="pt"><h2 className="ptt">Disponibilidad</h2><div className="ptr"><span style={{fontSize:13,color:"#666"}}>Fecha:</span><input className="di" value={dispInput} onChange={e=>applyDate(e.target.value)} onBlur={onDateBlur} placeholder="dd/mm/yyyy" style={{width:120,textAlign:"center"}}/></div></div>
      <div className="lr"><span className="li"><span className="ld dg"/>Libre</span><span className="li"><span className="ld dor"/>Reservado</span><span className="li"><span className="ld dr"/>Ocupado</span><span className="lnfo">{isMobile?"2 días antes/después":"3 antes, 4 después"}</span></div>
      <div style={{display:"flex",gap:10,marginBottom:12,flexWrap:"wrap",alignItems:"center"}}>
        <div className="fld" style={{width:isMobile?"100%":180}}><label>Tipo</label><select value={filtType} onChange={e=>{setFiltType(e.target.value);setFiltRoom("all");}}><option value="all">Todos</option>{types.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        <div className="fld" style={{width:isMobile?"100%":180}}><label>Habitación</label><select value={filtRoom} onChange={e=>setFiltRoom(e.target.value)}><option value="all">Todas</option>{(filtType!=="all"?rooms.filter(r=>r.type===filtType):rooms).slice().sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})).map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></div>
        {(filtType!=="all"||filtRoom!=="all")&&<button className="bc bsm" style={{marginTop:isMobile?0:16}} onClick={()=>{setFiltType("all");setFiltRoom("all");}}>Limpiar</button>}
      </div>
      <div className="as">
        <div className="anb apl" onClick={()=>navDate(isMobile?-3:-7)}>‹</div><div className="anb anr" onClick={()=>navDate(isMobile?3:7)}>›</div>
        <table className="at"><thead><tr><th className="ath-r">Hab.</th><th className="ath-t desk-only">Tipo</th>
          {days.map(d=>(<th key={d} className={"ath-d"+(d===TODAY?" aty":"")+(d===calD?" aty":"")+(isHol(d,hols)?" athol":"")}><span className="adw">{dwk(d)}</span><span className="adn">{String(dnum(d)).padStart(2,"0")}/{msh(d)}</span></th>))}
        </tr></thead><tbody>
          {filteredRooms.map(rm=>{const tp=types.find(t=>t.id===rm.type);return(<tr key={rm.id}><td className="avr">{rm.name}</td><td className="avt desk-only">{tp?.name}</td>
            {days.map(d=>{const{am,pm,ar,pr}=roomSt(rm.id,d,res,resIndex);const spl=am!==pm||(ar&&pr&&ar.id!==pr.id);
              const mE=e=>{const rc=e.currentTarget.getBoundingClientRect();let tx="Hab. "+rm.name+" — "+d;if(spl){tx+="\nAM: "+sl(am)+(ar?" — "+ar.guest:"");tx+="\nPM: "+sl(pm)+(pr?" — "+pr.guest:"");if(ar||pr)tx+="\n🖱️ Clic para ver reserva";}else{tx+="\n"+sl(am);if(ar)tx+="\n"+ar.guest+"\n"+fmtDT(ar.checkin)+" → "+fmtDT(ar.checkout)+"\n🖱️ Clic para ver reserva";}sTt({x:rc.left+rc.width/2,y:rc.top-4,tx});};
              const cellClick=(r)=>{if(r&&setModal){setModal({t:"res",d:r});}};
              if(spl)return(<td key={d} className="avsp" onMouseEnter={mE} onMouseLeave={()=>sTt(null)}><div className="spw"><div className={"sph "+sc(am)+(ar?" sph-click":"")} onClick={()=>cellClick(ar)}><span className="cl">{sl(am)}</span>{ar&&<span className="cgs">{ar.guest.split(" ")[0]}</span>}</div><div className={"sph "+sc(pm)+(pr?" sph-click":"")} onClick={()=>cellClick(pr)}><span className="cl">{sl(pm)}</span>{pr&&<span className="cgs">{pr.guest.split(" ")[0]}</span>}</div></div></td>);
              return(<td key={d} className={"avc "+sc(am)+(ar?" avc-click":"")} onClick={()=>cellClick(ar)} onMouseEnter={mE} onMouseLeave={()=>sTt(null)}><span className="cl">{sl(am)}</span>{ar&&<span className="cgs">{ar.guest.split(" ")[0]}</span>}</td>);
            })}
          </tr>);})}
        </tbody></table>
      </div>
      {tt&&<div className="ttp" style={{left:tt.x,top:tt.y}}>{tt.tx.split("\n").map((l,i)=><div key={i}>{l}</div>)}</div>}
    </div>
  );
});

/* ============================================
   PgHab - Habitaciones (con memo)
   ============================================ */
const PgHab = memo(function PgHab({ rooms, updateRoom, deleteRoom, types, addType, updateType, deleteType, sel, setSel, setModal }) {
  const [ob, sOb] = useState(""); const fr = useRef();
  const s = rooms.find(r => r.id === sel); const tp = s ? types.find(t => t.id === s.type) : null;
  const [showTypes, setShowTypes] = useState(false);
  const [edType, setEdType] = useState(null);
  const [typeFm, setTypeFm] = useState({ name: "", base: 100, high: 150, beds15: 1, beds2: 0 });
  const [edTar, sEdTar] = useState(false);
  const [tarFm, sTarFm] = useState({});
  const [zoomImg, setZoomImg] = useState(null);
  const typeCap = (typeFm.beds15||0)+2*(typeFm.beds2||0);
  const aO = () => { if(!ob.trim()||!sel)return; const rm=rooms.find(r=>r.id===sel); updateRoom(sel,{...rm,obs:[...rm.obs,{text:ob.trim(),date:TODAY}]}); sOb(""); };
  const hP = (e) => { const f2=e.target.files[0]; if(!f2||!sel)return; const rd=new FileReader(); rd.onload=async(ev)=>{const url=await achicarFoto(ev.target.result);const rm=rooms.find(r=>r.id===sel);updateRoom(sel,{...rm,photos:[...rm.photos,{id:Date.now(),url}]});}; rd.readAsDataURL(f2); e.target.value=""; };
  const saveType = () => { if(!typeFm.name)return alert("Nombre requerido"); const cap=(Number(typeFm.beds15)||0)+2*(Number(typeFm.beds2)||0); if(edType==="new")addType({id:typeFm.name.toLowerCase().replace(/\s+/g,"_")+"_"+Date.now(),name:typeFm.name,base:+typeFm.base,high:+typeFm.high,beds15:+typeFm.beds15,beds2:+typeFm.beds2,cap}); else updateType(edType,{name:typeFm.name,base:+typeFm.base,high:+typeFm.high,beds15:+typeFm.beds15,beds2:+typeFm.beds2,cap}); setEdType(null); };

  return (
    <div className="fi">
      <div className="pt"><h2 className="ptt">Habitaciones & Tarifario</h2><div className="ptr"><button className="ba" onClick={()=>setModal({t:"addRoom"})}>+ Habitación</button><button className="bc bsm" onClick={()=>setShowTypes(!showTypes)}>{showTypes?"Ocultar":"Gestionar"} Tipos ({types.length})</button></div></div>
      {showTypes&&(<div className="crd" style={{marginBottom:16}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12}}><h4 style={{fontSize:15,color:"#6B3410",margin:0}}>🏷️ Tipos ({types.length})</h4><button className="ba bsm" onClick={()=>{setEdType("new");setTypeFm({name:"",base:100,high:150,beds15:1,beds2:0});}}>+ Nuevo</button></div>
        {edType&&(<div style={{background:"#f9f7f4",padding:16,borderRadius:8,marginBottom:12,border:"1px solid #e0dcd6"}}><h4 style={{fontSize:14,marginBottom:10}}>{edType==="new"?"Nuevo Tipo":"Editar"}</h4><div className="fg"><Fld label="Nombre" value={typeFm.name} onChange={v=>setTypeFm({...typeFm,name:v})}/><Fld label="Normal S/" type="number" min={0} value={typeFm.base} onChange={v=>setTypeFm({...typeFm,base:v})}/><Fld label="Alta S/" type="number" min={0} value={typeFm.high} onChange={v=>setTypeFm({...typeFm,high:v})}/><Fld label="Camas 1½" type="number" min={0} value={typeFm.beds15} onChange={v=>setTypeFm({...typeFm,beds15:+v})}/><Fld label="Camas 2P" type="number" min={0} value={typeFm.beds2} onChange={v=>setTypeFm({...typeFm,beds2:+v})}/><div className="fld"><label>Cap.</label><input type="number" value={typeCap} readOnly style={{opacity:.6,background:"#f0f0f0"}}/></div></div><div style={{display:"flex",gap:8,marginTop:12}}><button className="ba bsm" onClick={saveType}>Guardar</button><button className="bc bsm" onClick={()=>setEdType(null)}>Cancelar</button></div></div>)}
        <div className="tw"><table className="tb"><thead><tr><th>Nombre</th><th>Normal</th><th>Alta</th><th>1½</th><th>2P</th><th>Cap.</th><th>Hab.</th><th></th></tr></thead><tbody>
          {types.length===0&&<tr><td colSpan={8} className="empty">Sin tipos</td></tr>}
          {types.map(t=>{const cnt=rooms.filter(r=>r.type===t.id).length;return(<tr key={t.id}><td style={{fontWeight:600}}>{t.name}</td><td>S/ {t.base}</td><td>S/ {t.high}</td><td>{t.beds15||0}</td><td>{t.beds2||0}</td><td>{t.cap}</td><td>{cnt}</td><td className="tact"><button className="ab" onClick={()=>{setEdType(t.id);setTypeFm({name:t.name,base:t.base,high:t.high,beds15:t.beds15||0,beds2:t.beds2||0});}}>✏️</button><button className="ab" onClick={()=>{if(confirm("¿Eliminar \""+t.name+"\"?"))deleteType(t.id);}}>🗑️</button></td></tr>);})}
        </tbody></table></div>
      </div>)}
      <div className="rg">{rooms.slice().sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})).map(r=>{const t2=types.find(t=>t.id===r.type);return(<div key={r.id} className={"rc"+(sel===r.id?" ac":"")} onClick={()=>{setSel(r.id);sEdTar(false);}}><div className="rn">{r.name}</div><div className="rtl">{t2?.name}</div><div className="rmeta">Piso {r.floor}</div></div>);})}</div>
      {s&&(<div className="hab-detail"><div className="hab-left">
        <div className="crd"><h4 style={{fontSize:15,marginBottom:10,color:"#6B3410"}}>📸 Fotos — {s.name}</h4><input type="file" accept="image/*" ref={fr} style={{display:"none"}} onChange={hP}/><div className="phg">{s.photos.map(p2=>(<div key={p2.id} className="pht"><img src={p2.url} alt="" style={{cursor:"pointer"}} onClick={()=>setZoomImg(p2.url)}/><button className="phr" onClick={()=>{const rm=rooms.find(r=>r.id===sel);updateRoom(sel,{...rm,photos:rm.photos.filter(x=>x.id!==p2.id)});}}>×</button></div>))}<div className="pha" onClick={()=>fr.current?.click()}>📷 Subir</div></div></div>
        <div className="crd"><h4 style={{fontSize:15,marginBottom:10,color:"#6B3410"}}>📝 Observaciones</h4><div style={{display:"flex",gap:8}}><input value={ob} onChange={e=>sOb(e.target.value)} placeholder="Ej: Enchufe suelto..." onKeyDown={e=>e.key==="Enter"&&aO()} style={{flex:1}}/><button className="ba bsm" onClick={aO}>Agregar</button></div><div className="obl">{s.obs.map((o,i)=>(<div key={i} className="obi"><span style={{flex:1}}>{o.text}</span><span style={{fontSize:11,color:"#aaa"}}>{o.date}</span><button className="ab" onClick={()=>{const rm=rooms.find(r=>r.id===sel);updateRoom(sel,{...rm,obs:rm.obs.filter((_,j)=>j!==i)});}}>×</button></div>))}{s.obs.length===0&&<p style={{color:"#aaa",fontSize:13,marginTop:8}}>Sin observaciones</p>}</div></div>
      </div>
      <div className="hab-right"><div className="crd">
        <h4 style={{fontSize:15,marginBottom:10,color:"#6B3410"}}>🏷️ Tipo & Tarifa — {s.name}</h4>
        <div className="fld" style={{marginBottom:10}}><label>Tipo</label><select value={s.type} onChange={e=>updateRoom(sel,{...s,type:e.target.value})}>{types.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></div>
        {edTar?(<div><p style={{fontSize:11,color:"#e67e22",marginBottom:8}}>⚠️ Editar tipo "{tp?.name}" afecta todas sus hab.</p><div className="fg"><Fld label="Nombre" value={tarFm.name} onChange={v=>sTarFm({...tarFm,name:v})}/><Fld label="Normal S/" type="number" value={tarFm.base} onChange={v=>sTarFm({...tarFm,base:v})}/><Fld label="Alta S/" type="number" value={tarFm.high} onChange={v=>sTarFm({...tarFm,high:v})}/><Fld label="Camas 1½" type="number" min={0} value={tarFm.beds15} onChange={v=>sTarFm({...tarFm,beds15:+v})}/><Fld label="Camas 2P" type="number" min={0} value={tarFm.beds2} onChange={v=>sTarFm({...tarFm,beds2:+v})}/><div className="fld"><label>Cap.</label><input type="number" value={(tarFm.beds15||0)+2*(tarFm.beds2||0)} readOnly style={{opacity:.6,background:"#f0f0f0"}}/></div></div><div style={{display:"flex",gap:8,marginTop:10}}><button className="ba bsm" onClick={()=>{const cap=(+tarFm.beds15||0)+2*(+tarFm.beds2||0);updateType(tp.id,{...tp,name:tarFm.name,base:+tarFm.base,high:+tarFm.high,beds15:+tarFm.beds15,beds2:+tarFm.beds2,cap});sEdTar(false);}}>Guardar</button><button className="bc bsm" onClick={()=>sEdTar(false)}>Cancelar</button></div></div>):(
          <div><div className="tp-row"><div className="tp-n"><div className="tp-l">Normal</div><div className="tp-v">S/{tp?.base}</div><div className="tp-s">por noche</div></div><div className="tp-h"><div className="tp-l">Alta</div><div className="tp-v">S/{tp?.high}</div><div className="tp-s">por noche</div></div></div><div style={{fontSize:12,color:"#888",marginTop:8}}><p>🛏️ 1½: <strong>{tp?.beds15||0}</strong> · 2P: <strong>{tp?.beds2||0}</strong> · Cap: <strong>{tp?.cap}</strong></p></div><button className="btn-et" onClick={()=>{sEdTar(true);sTarFm({...tp});}}>✏️ Editar tarifa</button></div>
        )}
        <div style={{borderTop:"1px solid var(--bd)",marginTop:12,paddingTop:12}}><p style={{fontSize:12,color:"#666"}}>Hab. <strong>{s.name}</strong> — Piso {s.floor}</p><button className="bd bsm" style={{marginTop:8}} onClick={()=>{if(confirm("¿Eliminar "+s.name+"?")){deleteRoom(sel);setSel(null);}}}>🗑️ Eliminar</button></div>
      </div></div></div>)}
      {zoomImg&&<div style={{position:"fixed",inset:0,background:"rgba(0,0,0,.7)",display:"flex",alignItems:"center",justifyContent:"center",zIndex:2000,cursor:"pointer"}} onClick={()=>setZoomImg(null)}><img src={zoomImg} alt="" style={{maxWidth:"75vw",maxHeight:"75vh",objectFit:"contain",borderRadius:8}}/><button style={{position:"absolute",top:20,right:20,background:"rgba(255,255,255,.9)",border:"none",borderRadius:"50%",width:36,height:36,fontSize:20,cursor:"pointer",display:"flex",alignItems:"center",justifyContent:"center"}} onClick={()=>setZoomImg(null)}>×</button></div>}
    </div>
  );
});

/* ============================================
   MdlAddRm
   ============================================ */
function MdlAddRm({ types, onSave, onClose }) {
  const [f, sF] = useState({ id: "", name: "", type: types[0]?.id || "", floor: 1 });
  return (<div className="mbg" onClick={onClose}><div className="mdl ms" onClick={e=>e.stopPropagation()}><h3>Agregar Habitación</h3><div className="fg"><Fld label="Número" value={f.id} onChange={v=>sF({...f,id:v,name:v})}/><Fld label="Tipo" type="select" opts={types.map(t=>({v:t.id,l:t.name}))} value={f.type} onChange={v=>sF({...f,type:v})}/><Fld label="Piso" type="number" min={1} value={f.floor} onChange={v=>sF({...f,floor:+v})}/></div><div className="mf"><button className="bc" onClick={onClose}>Cancelar</button><button className="ba" onClick={()=>{if(!f.id)return alert("Ingresa número");onSave(f);}}>Agregar</button></div></div></div>);
}

/* ============================================
   PgLim - Limpieza + Toallas (con memo)
   ============================================ */
const PgLim = memo(function PgLim({ rooms, types, res, cln, markCleaningDone, undoCleaningDone, curUser, users }) {
  const [rn, sRn] = useState({}); const getRn = (k) => rn[k]||""; const setRn = (k,v) => sRn(p=>({...p,[k]:v}));
  const [invData, setInvData] = useState(() => {
    const saved = loadInventory();
    if (saved) { const d = {...saved}; INV_ITEMS.forEach(k => { if (!d[k]) d[k] = INV_DEFAULT(); }); return d; }
    const d = {}; INV_ITEMS.forEach(k => { d[k] = INV_DEFAULT(); }); return d;
  });
  const [activeInv, setActiveInv] = useState("toallas");
  const [newDel, setNewDel] = useState({ roomId: "", qty: "", size: "", registeredBy: "" });
  const [newIng, setNewIng] = useState({ qty: "", size: "", note: "", registeredBy: "" });
  const [stockBy, setStockBy] = useState("");
  useEffect(() => { saveInventory(invData); }, [invData]);

  const hasSizes = !!INV_HAS_SIZES[activeInv];
  const cur = invData[activeInv] || INV_DEFAULT();
  const setCur = (fn) => setInvData(p => ({ ...p, [activeInv]: typeof fn === "function" ? fn(p[activeInv] || INV_DEFAULT()) : fn }));

  const cleanList = useMemo(() => {
    const result = []; const hr = new Date().getHours();
    for (const room of rooms) { for (const r of res) {
      if (r.roomId !== room.id || (r.state !== "Hospedado" && r.state !== "Reservado")) continue;
      const ci = toDS(r.checkin), co = toDS(r.checkout); let status = null;
      if (TODAY > ci && TODAY < co) status = "parcial";
      if (TODAY === co && hr >= 6) status = "general";
      if (TODAY === co && hr < 6) status = "parcial";
      if (status) result.push({ room, res: r, status, type: types.find(t => t.id === room.type) });
    }}
    return result;
  }, [rooms, res, types]);

  const verifyList = useMemo(() => {
    const result = [];
    for (const room of rooms) { for (const r of res) {
      if (r.roomId !== room.id || (r.state !== "Hospedado" && r.state !== "Reservado")) continue;
      if (toDS(r.checkin) === TODAY) result.push({ room, res: r, type: types.find(t => t.id === room.type) });
    }}
    return result;
  }, [rooms, res, types]);

  const itemNeeds = useMemo(() => {
    const needs = []; const seen = new Set();
    for (const cl of cleanList) { if (cl.status === "parcial") { needs.push({ roomId: cl.room.id, roomName: cl.room.name, persons: Number(cl.res.persons)||1, reason: "Limpieza parcial", guest: cl.res.guest }); seen.add(cl.room.id); } }
    for (const v of verifyList) { if (!seen.has(v.room.id)) { needs.push({ roomId: v.room.id, roomName: v.room.name, persons: Number(v.res.persons)||1, reason: "Ingreso hoy", guest: v.res.guest }); } }
    return needs;
  }, [cleanList, verifyList]);

  const itemAlerts = useMemo(() => {
    return itemNeeds.map(n => {
      const del = cur.deliveries.filter(d => d.roomId === n.roomId).reduce((s, d) => s + d.qty, 0);
      const missing = n.persons - del;
      return { ...n, delivered: del, missing };
    }).filter(a => a.missing > 0);
  }, [itemNeeds, cur.deliveries]);

  const totalDel = cur.deliveries.reduce((s, d) => s + d.qty, 0);
  const totalIng = (cur.ingresos || []).reduce((s, d) => s + d.qty, 0);
  const totalStock = hasSizes ? (cur.stock15||0) + (cur.stock2||0) : cur.stock;
  const getEff = (roomId, autoSt) => { const ov = cln[roomId]; if (ov && ov.status === "limpio" && toDS(ov.at) === TODAY) return { status: "limpio", by: ov.by, user: ov.user||"" }; return { status: autoSt, by: null, user: "" }; };
  const markClean = (roomId) => { const name = getRn("c_"+roomId).trim(); if (!name) return alert("Nombre requerido"); markCleaningDone(roomId, roomId, name, curUser.name); setRn("c_"+roomId, ""); };
  const undoClean = (roomId) => { if (confirm("¿Desmarcar limpieza de esta habitación?")) undoCleaningDone(roomId); };
  const markVerify = (roomId) => { const name = getRn("v_"+roomId).trim(); if (!name) return alert("Nombre requerido"); markCleaningDone(roomId+"_verify", roomId, name, curUser.name); setRn("v_"+roomId, ""); };
  const undoVerify = (roomId) => { if (confirm("¿Desmarcar verificación?")) undoCleaningDone(roomId+"_verify"); };
  const stInfo = { limpio: { label: "Limpio", color: "#27ae60", icon: "🟢" }, parcial: { label: "Parcial", color: "#e67e22", icon: "🟠" }, general: { label: "General", color: "#3498db", icon: "🔵" } };

  const confirmStock = () => { if (!stockBy.trim()) return alert("Indica quién confirma"); setCur(p => ({ ...p, confirmedBy: stockBy.trim() })); setStockBy(""); };
  const addDelivery = () => { const qty = Number(newDel.qty); if (!newDel.roomId || !qty || qty <= 0) return alert("Completa hab. y cantidad"); if (hasSizes && !newDel.size) return alert("Selecciona tamaño"); if (!newDel.registeredBy.trim()) return alert("Indica quién registra"); setCur(p => ({ ...p, deliveries: [...p.deliveries, { roomId: newDel.roomId, qty, size: newDel.size||"", registeredBy: newDel.registeredBy.trim(), time: new Date().toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }) }] })); setNewDel({ roomId: "", qty: "", size: "", registeredBy: "" }); };
  const rmDelivery = (i) => setCur(p => ({ ...p, deliveries: p.deliveries.filter((_, j) => j !== i) }));
  const addIngreso = () => { const qty = Number(newIng.qty); if (!qty || qty <= 0) return alert("Ingresa cantidad"); if (hasSizes && !newIng.size) return alert("Selecciona tamaño"); if (!newIng.registeredBy.trim()) return alert("Indica quién registra"); setCur(p => ({ ...p, ingresos: [...(p.ingresos||[]), { qty, size: newIng.size||"", note: newIng.note, registeredBy: newIng.registeredBy.trim(), time: new Date().toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }) }] })); setNewIng({ qty: "", size: "", note: "", registeredBy: "" }); };
  const rmIngreso = (i) => setCur(p => ({ ...p, ingresos: (p.ingresos||[]).filter((_, j) => j !== i) }));
  const invLabel = INV_LABELS[activeInv] || activeInv;

  return (
    <div className="fi">
      <div className="pt"><h2 className="ptt">Control de Limpieza</h2></div>
      <div className="sr">{Object.entries(stInfo).map(([k, v]) => { const c = cleanList.filter(cr => getEff(cr.room.id, cr.status).status === k).length; return <div key={k} className="sc"><div className="sn">{c}</div><div className="sl">{v.icon} {v.label}</div></div>; })}</div>
      <div className="lr"><span className="li"><span className="ld" style={{background:"#e67e22"}}/>Parcial</span><span className="li"><span className="ld" style={{background:"#3498db"}}/>General</span><span className="li"><span className="ld" style={{background:"#27ae60"}}/>Limpio</span></div>

      {cleanList.length===0?<div className="crd" style={{textAlign:"center",padding:40,color:"#999"}}>No hay limpieza hoy</div>:(
        <div className="tw"><table className="tb"><thead><tr><th>Hab.</th><th>Tipo</th><th>Huésped</th><th>Check-out</th><th>Estado</th><th>Resp.</th><th>Acción</th></tr></thead><tbody>
          {cleanList.map(({room,res:rv,status,type:tp2})=>{const eff=getEff(room.id,status);const inf=stInfo[eff.status];return(
            <tr key={room.id}><td className="trm">{room.name}</td><td>{tp2?.name}</td><td className="tgst">{rv.guest}</td><td>{fmtDT(rv.checkout)}</td><td><span className="lim-badge" style={{background:inf.color+"22",color:inf.color,borderColor:inf.color+"44"}}>{inf.icon} {inf.label}</span></td><td style={{fontSize:12}}>{eff.by?<span>✅ {eff.by}</span>:"—"}</td><td>{eff.status!=="limpio"?(<div style={{display:"flex",gap:4,alignItems:"center"}}><input style={{width:100,fontSize:11,padding:"4px 6px"}} placeholder="Responsable..." value={getRn("c_"+room.id)} onChange={e=>setRn("c_"+room.id,e.target.value)} onKeyDown={e=>e.key==="Enter"&&markClean(room.id)}/><button className="ba bsm" onClick={()=>markClean(room.id)}>✓</button></div>):(<div style={{display:"flex",gap:4,alignItems:"center"}}><span style={{color:"#27ae60",fontWeight:600,fontSize:12}}>✅</span><button className="ab" style={{fontSize:11}} onClick={()=>undoClean(room.id)} title="Deshacer">↩️</button></div>)}</td></tr>
          );})}
        </tbody></table></div>
      )}

      {verifyList.length>0&&(<div className="crd" style={{marginTop:20}}>
        <h3 style={{fontSize:15,marginBottom:12,color:"#6B3410"}}>🔍 Verificar — Ingresos hoy</h3>
        <div className="tw"><table className="tb"><thead><tr><th>Hab.</th><th>Tipo</th><th>Huésped</th><th>Check-in</th><th>Estado</th><th>Resp.</th><th>Acción</th></tr></thead><tbody>
          {verifyList.map(({room,res:rv,type:tp2})=>{const ov=cln[room.id+"_verify"];const ok=ov&&ov.status==="limpio"&&toDS(ov.at)===TODAY;return(
            <tr key={room.id}><td className="trm">{room.name}</td><td>{tp2?.name}</td><td className="tgst">{rv.guest}</td><td>{fmtDT(rv.checkin)}</td><td>{ok?<span style={{color:"#27ae60",fontWeight:600,fontSize:12}}>🟢 OK</span>:<span style={{color:"#e67e22",fontWeight:600,fontSize:12}}>⚠️ Pendiente</span>}</td><td style={{fontSize:12}}>{ok?<span>✅ {ov.by}</span>:"—"}</td><td>{!ok?(<div style={{display:"flex",gap:4,alignItems:"center"}}><input style={{width:100,fontSize:11,padding:"4px 6px"}} placeholder="Responsable..." value={getRn("v_"+room.id)} onChange={e=>setRn("v_"+room.id,e.target.value)} onKeyDown={e=>e.key==="Enter"&&markVerify(room.id)}/><button className="ba bsm" onClick={()=>markVerify(room.id)}>✓</button></div>):(<div style={{display:"flex",gap:4,alignItems:"center"}}><span style={{color:"#27ae60",fontWeight:600,fontSize:12}}>✅</span><button className="ab" style={{fontSize:11}} onClick={()=>undoVerify(room.id)} title="Deshacer">↩️</button></div>)}</td></tr>
          );})}
        </tbody></table></div>
      </div>)}

      {/* INVENTARIO */}
      <div className="crd" style={{marginTop:20}}>
        <h3 style={{fontSize:15,marginBottom:12,color:"#6B3410"}}>📦 Inventario — Hoy</h3>
        <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
          {INV_ITEMS.map(k=>(<button key={k} onClick={()=>{setActiveInv(k);setNewDel({roomId:"",qty:"",size:"",registeredBy:""});setNewIng({qty:"",size:"",note:"",registeredBy:""});}} style={{padding:"6px 14px",borderRadius:20,border:activeInv===k?"2px solid #6B3410":"1px solid #ccc",background:activeInv===k?"#6B3410":"#fff",color:activeInv===k?"#fff":"#333",fontSize:12,fontWeight:activeInv===k?700:400,cursor:"pointer",transition:"all .15s"}}>{INV_LABELS[k]}</button>))}
        </div>

        {/* STOCK INICIAL - sin autenticación */}
        <div style={{background:cur.confirmedBy?"#e8f5e9":"#fff8e1",padding:12,borderRadius:8,border:"1px solid "+(cur.confirmedBy?"#a5d6a7":"#ffe082"),marginBottom:12}}>
          <div style={{fontSize:13,fontWeight:600,marginBottom:8}}>Stock inicial ({invLabel}):</div>
          {hasSizes ? (
            <div style={{display:"flex",gap:12,flexWrap:"wrap",alignItems:"flex-end",marginBottom:8}}>
              <div className="fld" style={{width:120}}><label>1½ Plaza</label><input type="number" min={0} value={cur.stock15||0} onChange={e=>setCur(p=>({...p,stock15:Number(e.target.value)||0}))} /></div>
              <div className="fld" style={{width:120}}><label>2 Plazas</label><input type="number" min={0} value={cur.stock2||0} onChange={e=>setCur(p=>({...p,stock2:Number(e.target.value)||0}))} /></div>
              <span style={{fontSize:13,fontWeight:700,color:"#6B3410",paddingBottom:6}}>Total: {(cur.stock15||0)+(cur.stock2||0)}</span>
            </div>
          ) : (
            <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:8}}>
              <input type="number" min={0} value={cur.stock} onChange={e=>setCur(p=>({...p,stock:Number(e.target.value)||0}))} style={{width:80}}/>
            </div>
          )}
          {cur.confirmedBy ? (
            <div style={{display:"flex",gap:8,alignItems:"center"}}>
              <span style={{fontSize:12,color:"#2e7d32",fontWeight:600}}>✅ Confirmado por {cur.confirmedBy}</span>
              <button className="bc bsm" style={{fontSize:11}} onClick={()=>setCur(p=>({...p,confirmedBy:""}))}>✏️ Modificar</button>
            </div>
          ) : (
            <div style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
              <input value={stockBy} onChange={e=>setStockBy(e.target.value)} placeholder="¿Quién confirma?" style={{width:150,fontSize:12,padding:"5px 8px"}}/>
              <button className="ba bsm" onClick={confirmStock}>✅ Confirmar stock</button>
            </div>
          )}
        </div>

        {/* INGRESOS DEL DÍA */}
        <div style={{background:"#e3f2fd",padding:12,borderRadius:8,border:"1px solid #90caf9",marginBottom:12}}>
          <h4 style={{fontSize:13,fontWeight:700,marginBottom:8,color:"#1565c0"}}>📥 Ingresos del Día</h4>
          <div style={{display:"flex",gap:8,marginBottom:8,flexWrap:"wrap",alignItems:"flex-end"}}>
            <div className="fld" style={{width:70}}><label>Cant.</label><input type="number" min={1} value={newIng.qty} onChange={e=>setNewIng(p=>({...p,qty:e.target.value}))}/></div>
            {hasSizes&&<div className="fld" style={{width:100}}><label>Tamaño</label><select value={newIng.size} onChange={e=>setNewIng(p=>({...p,size:e.target.value}))}><option value="">—</option><option value="1.5">1½ Plaza</option><option value="2">2 Plazas</option></select></div>}
            <div className="fld" style={{flex:1,minWidth:90}}><label>Nota</label><input value={newIng.note} onChange={e=>setNewIng(p=>({...p,note:e.target.value}))} placeholder="Opcional"/></div>
            <div className="fld" style={{width:110}}><label>Registra</label><input value={newIng.registeredBy} onChange={e=>setNewIng(p=>({...p,registeredBy:e.target.value}))} placeholder="¿Quién?"/></div>
            <button className="ba bsm" onClick={addIngreso}>+</button>
          </div>
          {cur.ingresos&&cur.ingresos.length>0?(
            <div className="tw" style={{marginBottom:8}}><table className="tb"><thead><tr><th>Cant.</th>{hasSizes&&<th>Tamaño</th>}<th>Nota</th><th>Registró</th><th>Hora</th><th></th></tr></thead><tbody>{cur.ingresos.map((ing,i)=>(<tr key={i}><td style={{fontWeight:700,color:"#1565c0"}}>{ing.qty}</td>{hasSizes&&<td style={{fontSize:11}}>{ing.size==="1.5"?"1½P":ing.size==="2"?"2P":"—"}</td>}<td style={{fontSize:11}}>{ing.note||"—"}</td><td style={{fontSize:11}}>{ing.registeredBy||"—"}</td><td style={{fontSize:11}}>{ing.time}</td><td><button className="ab" onClick={()=>rmIngreso(i)}>🗑️</button></td></tr>))}</tbody></table></div>
          ):(<p style={{fontSize:12,color:"#999",marginBottom:4}}>Sin ingresos aún</p>)}
          <div style={{fontSize:12,fontWeight:600,color:"#1565c0"}}>Total ingresos: {totalIng}</div>
        </div>

        {/* ENTREGAS */}
        <h4 style={{fontSize:13,fontWeight:700,marginBottom:8}}>📦 Entregas — {invLabel}</h4>
        <div style={{display:"flex",gap:8,marginBottom:10,flexWrap:"wrap",alignItems:"flex-end"}}>
          <div className="fld" style={{width:110}}><label>Hab.</label><select value={newDel.roomId} onChange={e=>setNewDel(p=>({...p,roomId:e.target.value}))}><option value="">—</option>{rooms.slice().sort((a,b)=>a.name.localeCompare(b.name,undefined,{numeric:true})).map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select></div>
          <div className="fld" style={{width:70}}><label>Cant.</label><input type="number" min={1} value={newDel.qty} onChange={e=>setNewDel(p=>({...p,qty:e.target.value}))}/></div>
          {hasSizes&&<div className="fld" style={{width:100}}><label>Tamaño</label><select value={newDel.size} onChange={e=>setNewDel(p=>({...p,size:e.target.value}))}><option value="">—</option><option value="1.5">1½ Plaza</option><option value="2">2 Plazas</option></select></div>}
          <div className="fld" style={{width:110}}><label>Registra</label><input value={newDel.registeredBy} onChange={e=>setNewDel(p=>({...p,registeredBy:e.target.value}))} placeholder="¿Quién?"/></div>
          <button className="ba bsm" onClick={addDelivery}>+</button>
        </div>
        {cur.deliveries.length>0&&(<div className="tw" style={{marginBottom:12}}><table className="tb"><thead><tr><th>Hab.</th><th>Cant.</th>{hasSizes&&<th>Tamaño</th>}<th>Registró</th><th>Hora</th><th></th></tr></thead><tbody>{cur.deliveries.map((d,i)=>(<tr key={i}><td className="trm">{d.roomId}</td><td>{d.qty}</td>{hasSizes&&<td style={{fontSize:11}}>{d.size==="1.5"?"1½P":d.size==="2"?"2P":"—"}</td>}<td style={{fontSize:11}}>{d.registeredBy||"—"}</td><td style={{fontSize:11}}>{d.time}</td><td><button className="ab" onClick={()=>rmDelivery(i)}>🗑️</button></td></tr>))}</tbody></table></div>)}
        {cur.deliveries.length===0&&<p style={{fontSize:12,color:"#999",marginBottom:12}}>Sin entregas aún</p>}

        {/* RESUMEN */}
        <div style={{background:"#f9f7f4",padding:10,borderRadius:8,border:"1px solid #e0dcd6",marginBottom:12,fontSize:12}}>
          <div style={{display:"flex",gap:16,flexWrap:"wrap",fontWeight:600}}>
            <span>📦 Stock: {totalStock}</span>
            <span style={{color:"#1565c0"}}>📥 Ingresos: +{totalIng}</span>
            <span style={{color:"#c0392b"}}>📤 Entregadas: -{totalDel}</span>
            <span style={{color: (totalStock+totalIng-totalDel)>=0?"#2e7d32":"#c0392b"}}>🧮 Disponibles: {totalStock + totalIng - totalDel}</span>
          </div>
        </div>

        {/* ALERTAS */}
        <div style={{background:itemAlerts.length>0?"#fde8e5":"#e8f5e9",padding:12,borderRadius:8,border:"1px solid "+(itemAlerts.length>0?"#f5c6cb":"#a5d6a7")}}>
          <h4 style={{fontSize:13,fontWeight:700,color:itemAlerts.length>0?"#c0392b":"#2e7d32",marginBottom:8}}>{itemAlerts.length>0?`⚠️ Faltan en ${itemAlerts.length} hab.`:`✅ ${invLabel} completas`}</h4>
          {itemAlerts.map((a,i)=>(<div key={i} style={{display:"flex",gap:8,alignItems:"center",padding:"4px 0",flexWrap:"wrap",fontSize:12}}><strong style={{color:"#c0392b"}}>{a.roomName}</strong><span>{a.guest} ({a.reason})</span><span>Necesita: {a.persons} · Entregadas: {a.delivered}</span><span style={{color:"#c0392b",fontWeight:700}}>Faltan: {a.missing}</span></div>))}
          {itemAlerts.length===0&&itemNeeds.length>0&&<div style={{fontSize:12,color:"#2e7d32"}}>{itemNeeds.map((n,i)=>(<div key={i}>✅ {n.roomName} — {n.guest} — {n.persons} ud.</div>))}</div>}
          {itemNeeds.length===0&&<p style={{fontSize:12,color:"#888"}}>No hay hab. que requieran {activeInv} hoy</p>}
        </div>
      </div>
    </div>
  );
});


/* ============================================
   PgAvisos - Conflicts + Notes (con memo)
   ============================================ */
const PgAvisos = memo(function PgAvisos({ conflicts, rooms, types, setModal, setPg, curUser }) {
  const [notes, setNotes] = useState(() => loadNotes());
  const [newNote, setNewNote] = useState("");
  const [editIdx, setEditIdx] = useState(null);
  const [editText, setEditText] = useState("");
  useEffect(() => { saveNotes(notes); }, [notes]);

  const addNote = () => { if (!newNote.trim()) return; setNotes(p => [{ text: newNote.trim(), done: false, by: curUser.name, time: new Date().toLocaleTimeString("es-PE", { hour: "2-digit", minute: "2-digit" }), date: TODAY }, ...p]); setNewNote(""); };
  const toggleNote = (i) => setNotes(p => p.map((n, j) => j === i ? { ...n, done: !n.done } : n));
  const deleteNote = (i) => setNotes(p => p.filter((_, j) => j !== i));
  const startEdit = (i) => { setEditIdx(i); setEditText(notes[i].text); };
  const saveEdit = () => { if (!editText.trim()) return; setNotes(p => p.map((n, j) => j === editIdx ? { ...n, text: editText.trim() } : n)); setEditIdx(null); };

  return (
    <div className="fi">
      <div className="pt"><h2 className="ptt">⚠️ Avisos</h2></div>

      {/* NOTES SECTION */}
      <div className="crd" style={{ marginBottom: 20 }}>
        <h3 style={{ fontSize: 15, marginBottom: 12, color: "#6B3410" }}>📝 Anotaciones del Día</h3>
        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          <input value={newNote} onChange={e => setNewNote(e.target.value)} placeholder="Ej: Cuarto 212 pidió agua hervida..." onKeyDown={e => e.key === "Enter" && addNote()} style={{ flex: 1 }} />
          <button className="ba bsm" onClick={addNote}>+ Agregar</button>
        </div>
        {notes.length === 0 && <p style={{ color: "#999", fontSize: 13, textAlign: "center", padding: 16 }}>Sin anotaciones</p>}
        {notes.map((n, i) => (
          <div key={i} style={{ display: "flex", gap: 8, alignItems: "flex-start", padding: "8px 10px", background: n.done ? "#f0f0f0" : "#f9f7f4", borderRadius: 8, marginBottom: 6, border: "1px solid #e8e4de" }}>
            <button onClick={() => toggleNote(i)} style={{ background: "none", border: n.done ? "2px solid #27ae60" : "2px solid #ccc", borderRadius: 4, width: 22, height: 22, minWidth: 22, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", marginTop: 2, fontSize: 12, color: "#27ae60" }}>
              {n.done ? "✓" : ""}
            </button>
            <div style={{ flex: 1, minWidth: 0 }}>
              {editIdx === i ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <input value={editText} onChange={e => setEditText(e.target.value)} onKeyDown={e => e.key === "Enter" && saveEdit()} style={{ flex: 1, fontSize: 13 }} />
                  <button className="ba bsm" onClick={saveEdit}>✓</button>
                  <button className="bc bsm" onClick={() => setEditIdx(null)}>×</button>
                </div>
              ) : (
                <span style={{ fontSize: 13, textDecoration: n.done ? "line-through" : "none", color: n.done ? "#999" : "var(--tx)", wordBreak: "break-word" }}>{n.text}</span>
              )}
              <div style={{ fontSize: 10, color: "#aaa", marginTop: 2 }}>{n.by} · {n.time} · {n.date}</div>
            </div>
            {editIdx !== i && (
              <div style={{ display: "flex", gap: 2 }}>
                <button className="ab" style={{ fontSize: 13 }} onClick={() => startEdit(i)}>✏️</button>
                <button className="ab" style={{ fontSize: 13 }} onClick={() => deleteNote(i)}>🗑️</button>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* CONFLICTS */}
      <h3 style={{ fontSize: 15, marginBottom: 12, color: "#6B3410" }}>🔴 Interferencias de Reservas</h3>
      {conflicts.length === 0 ? (
        <div className="crd" style={{ textAlign: "center", padding: 30 }}>
          <span style={{ fontSize: 40, display: "block", marginBottom: 8 }}>✅</span>
          <p style={{ fontSize: 15, fontWeight: 600, color: "#27ae60" }}>Sin interferencias</p>
          <p style={{ fontSize: 12, color: "#888" }}>Todas las reservas activas son compatibles.</p>
        </div>
      ) : (
        <>
          <div className="sr"><div className="sc" style={{ borderTopColor: "#c0392b" }}><div className="sn">{conflicts.length}</div><div className="sl">⚠️ Interferencias</div></div></div>
          {conflicts.map((c, idx) => {
            const rm = rooms.find(r => r.id === c.room); const tp2 = rm ? types.find(t => t.id === rm.type) : null;
            return (
              <div key={idx} className="crd" style={{ borderLeft: "4px solid #c0392b", marginBottom: 12 }}>
                <span style={{ fontSize: 14, fontWeight: 700, color: "#c0392b" }}>⚠️ Hab. {c.room} {tp2 ? "(" + tp2.name + ")" : ""}</span>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginTop: 8 }} className="conflict-grid">
                  {[c.a, c.b].map((r, ri) => (
                    <div key={ri} style={{ background: "#fef3e2", padding: 10, borderRadius: 8, border: "1px solid #ffe0b2" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                        <span className="tid">{r.id}</span>
                        <span className={"badge b-" + r.state.toLowerCase()} style={{ fontSize: 10 }}>{r.state}</span>
                      </div>
                      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>{r.guest}</div>
                      <div style={{ fontSize: 12, color: "#555" }}><div>📥 {fmtDT(r.checkin)}</div><div>📤 {fmtDT(r.checkout)}</div></div>
                      <button className="bc bsm" style={{ marginTop: 8, width: "100%" }} onClick={() => setModal({ t: "res", d: r })}>✏️ Editar</button>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </>
      )}
    </div>
  );
});









