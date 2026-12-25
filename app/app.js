// app.js — Pulse phone app on top of whoop.js. AGPL-3.0, like the rest of this repository.
import { WhoopStrap } from '../whoop.js';
import * as S from './scores.js';
import * as A from './age.js';
import { svg } from './icons.js';
import { openDeep, METRICS, ORDER, value as ddValue } from './deep.js';
import { makeBackup, saveFile, restoreBackup } from './backup.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('pulse.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('pulse.' + k, JSON.stringify(v)); } catch {} },
};
const hm = (min) => `${Math.floor(min / 60)}:${String(Math.round(min % 60)).padStart(2, '0')}`;
const clock = (sec) => new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const logLines = [];
const log = (m) => { logLines.unshift(`${new Date().toLocaleTimeString()}  ${m}`); $('log').textContent = logLines.slice(0, 200).join('\n'); };

const SPORTS = [['walk', 'Walking'], ['run', 'Running'], ['gym', 'Gym'], ['golf', 'Golf'], ['bike', 'Cycling'], ['tennis', 'Tennis']];
const short = (l) => ({ Walking: 'Walk', Running: 'Run', Cycling: 'Cycle' })[l] || l;
const sportName = (k) => (SPORTS.find((s) => s[0] === k) || [k, 'Activity'])[1];
const icon = (k, size = 24) => svg(k, size);
const TABS = [['home', 'Home'], ['sleep', 'Sleep'], ['strain', 'Strain'], ['trends', 'Trends'], ['journal', 'Journal']];
const JOURNAL = [['alc', 'Alcohol'], ['caf', 'Caffeine after 14:00'], ['late', 'Meal within 2 h of bed'], ['screen', 'Screen in bed'], ['mag', 'Magnesium'], ['sick', 'Feeling ill']];

const liveMin = new Map();
const st = { tab: 'home', off: 0, ring: 'rec', metric: 'rec', minutes: [], nights: [], live: null, loading: true };

// ── Storage (same database as the strap test page) ─────────────────────────
const dbp = new Promise((res, rej) => {
  const r = indexedDB.open('strap', 2);
  r.onupgradeneeded = () => {
    const db = r.result;
    if (db.objectStoreNames.contains('records')) db.deleteObjectStore('records');
    db.createObjectStore('records', { keyPath: 'key' });
    if (!db.objectStoreNames.contains('raw')) db.createObjectStore('raw', { autoIncrement: true });
  };
  r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
});
// Resolves only after the transaction completes, rejects on any error (required before the strap may delete).
const syncSpan = { first: null, last: null };
async function saveBatch(recs, frames) {
  for (const r of recs) { if (syncSpan.first == null || r.time < syncSpan.first) syncSpan.first = r.time; if (syncSpan.last == null || r.time > syncSpan.last) syncSpan.last = r.time; }
  const db = await dbp;
  await new Promise((res, rej) => {
    const tx = db.transaction(['records', 'raw'], 'readwrite');
    const os = tx.objectStore('records');
    for (const r of recs) os.put({ key: `${r.ts}-${r.counter}`, time: r.time, ts: r.ts, counter: r.counter, hr: r.hr, rr: r.rr, gravity: r.gravity, version: r.version });
    tx.objectStore('raw').add({ saved: Date.now(), frames });
    tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('save aborted'));
  });
}
function fromCache() {
  const c = store.get('cache', null);
  if (!c) return false;
  st.minutes = c.minutes; st.nights = c.nights; st.records = c.records; st.learnedMax = c.learnedMax || null; st.age = c.age || null; st.loading = false; st.animate = true;
  return true;
}
async function loadAll() {
  if (!st.minutes.length) { st.loading = true; render(); }
  st.refreshing = true; setStatus();
  const db = await dbp, b = new S.MinuteBuilder();
  let n = 0;
  await new Promise((res, rej) => {
    const req = db.transaction('records').objectStore('records').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return res();
      b.add(c.value); n++;
      if (n % 100000 === 0) $('status').textContent = `Reading ${Math.round(n / 3600)} h…`;
      c.continue();
    };
    req.onerror = () => rej(req.error);
  });
  st.records = n;
  st.minutes = b.finish();
  st.learnedMax = S.learnedMaxHr(st.minutes);
  st.nights = S.enrichNights(S.nights(S.findSleeps(st.minutes)), st.minutes, maxHr());
  const measured = !!settings().maxhr || (st.learnedMax || 0) > S.maxHrFor(settings().age || 35);
  try { st.age = A.fitnessAgeFromData(st.minutes, st.nights, profile(), maxHr(), measured); } catch (e) { st.age = null; log(`Fitness age failed: ${e.message}`); }
  st.loading = false; st.refreshing = false; st.animate = true;
  const since = Date.now() / 1000 - 3 * 86400;
  store.set('cache', { records: n, nights: st.nights.slice(-60), learnedMax: st.learnedMax, age: st.age,
    minutes: st.minutes.filter((m) => m.t > since).map((m) => ({ t: m.t, hr: m.hr, motion: m.motion, n: m.n, rr: [] })) });
  $('storeInfo').textContent = `${(n / 3600).toFixed(1)} hours, ${st.nights.length} night${st.nights.length === 1 ? '' : 's'}`;
  setStatus();
  render();
}

// ── Settings ───────────────────────────────────────────────────────────────
// v2: full sync (free strap memory after a verified save) is the default since the first phone ack sync passed on 2026-12-21.
const settings = () => { const x = store.get('settings', { age: 35, maxhr: null, ack: true }); if (!x.v) { x.ack = true; x.v = 2; store.set('settings', x); } return x; };
// Max HR: the entered value, else the higher of the age formula and the highest clean minute seen (v0.2).
const maxHr = () => settings().maxhr || Math.max(S.maxHrFor(settings().age || 35), st.learnedMax || 0);
const profile = () => { const s = settings(); return { sex: s.sex || null, weight: s.weight || null, height: s.height || null, age: s.age || 35 }; };
$('appVer').textContent = window.__appVersion ? new Date(window.__appVersion).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'offline copy';
$('btnSettings').onclick = () => { const s = settings(); $('age').value = s.age ?? ''; $('sex').value = s.sex || ''; $('weight').value = s.weight ?? ''; $('height').value = s.height ?? ''; $('maxhr').value = s.maxhr ?? ''; $('maxhr').placeholder = String(Math.max(S.maxHrFor(s.age || 35), st.learnedMax || 0)); $('ack').checked = !!s.ack; $('settings').showModal(); };
// First tap prepares the file. If the share sheet still accepts that tap, it opens at once;
// otherwise the row turns into "Tap to save" and the next tap shares the prepared file.
// A backup counts as saved only when the share sheet reports success.
let prepared = null;
$('btnBackup').onclick = async () => {
  const info = $('backupInfo'), title = $('btnBackup').querySelector('span');
  const finish = (how, b) => {
    if (how === 'needs-tap') { prepared = b; title.firstChild.textContent = 'Tap to save backup'; info.textContent = `${b.file.name} · ${(b.file.size / 1e6).toFixed(1)} MB ready`; return; }
    prepared = null; title.firstChild.textContent = 'Save backup';
    if (how === 'shared') { store.set('lastBackup', Math.round(Date.now() / 1000)); info.textContent = `Saved ${b.file.name} · ${(b.file.size / 1e6).toFixed(1)} MB · ${b.records.toLocaleString()} records`; }
    else if (how === 'downloaded') info.textContent = `Download started: ${b.file.name}. Check that it is in your Files app.`;
    else info.textContent = 'Not saved (cancelled)';
    log(`Backup ${how}: ${b.file.name}, ${b.records} records, ${b.keys} settings/journal entries`);
  };
  try {
    if (prepared) return finish(await saveFile(prepared.file, true), prepared);
    info.textContent = 'Preparing…';
    const b = await makeBackup(await dbp);
    finish(await saveFile(b.file), b);
  } catch (e) { prepared = null; info.textContent = `Backup failed: ${e.message}`; log(`Backup failed: ${e.message}`); }
};
$('restoreFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (!confirm(`Restore ${f.name}? Its data is added to what is on this phone, and its settings, journal and tags replace the current ones.`)) return;
  try {
    const r = await restoreBackup(await dbp, await f.text(), (n, t) => { $('backupInfo').textContent = `Restoring ${Math.round(n / t * 100)}%`; });
    $('backupInfo').textContent = `Restored ${r.records.toLocaleString()} records from ${new Date(r.created).toLocaleString()}`;
    log(`Restored ${f.name}: ${r.records} records, ${r.keys} entries`);
    await loadAll();
  } catch (err) { $('backupInfo').textContent = `Restore failed: ${err.message}`; log(`Restore failed: ${err.message}`); }
};
$('closeSettings').onclick = () => {
  const before = JSON.stringify(settings());
  store.set('settings', { v: 2, age: +$('age').value || 35, sex: $('sex').value || null, weight: +$('weight').value || null, height: +$('height').value || null, maxhr: +$('maxhr').value || null, ack: $('ack').checked });
  $('settings').close();
  // age and max HR change strain, and strain changes sleep need: recompute the nights
  if (before !== JSON.stringify(settings()) && st.records) loadAll().catch(() => render()); else render();
};

// ── Strap connection ───────────────────────────────────────────────────────
const strap = new WhoopStrap();
let stopLive = null;
function setStatus(msg) {
  if (!msg && !WhoopStrap.isSupported()) msg = 'Open in Bluefy to connect';
  if (msg) { $('status').textContent = msg; statusPre(); return; }
  const last = store.get('lastSync', null);
  const when = last ? (S.dayKey(last) === S.dayKey(Date.now() / 1000) ? clock(last) : new Date(last * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })) : null;
  statusPre();
  $('status').textContent = (st.refreshing ? 'Updating…' : strap.connected ? `Connected${when ? ' · synced ' + when : ''}` : when ? `Synced ${when}` : 'Not synced yet');
}
// Strap battery: last known level, read after connect and sync (needs strap.readBattery from whoop.js).
// Top right shows the strap battery: green live, grey last known, red at 20% or below.
function battery() {
  const b = store.get('battery', null);
  if (!b || b.percent == null) return null;
  const p = Math.round(b.percent);
  return { p, icon: b.charging ? 'batcharge' : p > 75 ? 'bat4' : p > 50 ? 'bat3' : p > 20 ? 'bat2' : 'bat1', low: p <= 20 && !b.charging, at: b.at };
}
function statusPre() { $('statusPre').innerHTML = ''; } // live HR no longer in the header (green battery shows live)
async function readBattery() {
  try {
    const r = await strap.readBattery?.();
    if (r && r.percent != null) { store.set('battery', { ...r, at: Math.round(Date.now() / 1000) }); syncButton(); }
  } catch (e) { log(`Battery read failed: ${e.message}`); }
}
strap.addEventListener('battery', (e) => { if (e.detail?.percent != null) { store.set('battery', { ...e.detail, at: Math.round(Date.now() / 1000) }); syncButton(); } });
// Top right: a sync button of its own, and the strap battery beside it (green live,
// grey last known, red at 20% or below). Tapping either syncs.
function syncButton() {
  const b = $('btnSync'), bat = battery(), bb = $('btnBatt');
  if (st.busy) { b.className = 'chip sync busy'; b.innerHTML = `${svg('sync', 16, 2.2)}<span>${esc(st.eta || 'Syncing')}</span>`; b.setAttribute('aria-label', 'Syncing'); }
  else if (strap.connected || bat) { b.className = 'chip sync icon'; b.innerHTML = svg('sync', 18, 2.2); b.setAttribute('aria-label', strap.connected ? 'Sync again' : 'Connect and sync'); }
  else { b.className = 'chip sync'; b.innerHTML = `${svg('sync', 16, 2.2)}<span>Connect</span>`; b.removeAttribute('aria-label'); }
  b.disabled = bb.disabled = !!st.busy;
  if (bat) {
    const on = strap.connected;
    bb.hidden = false;
    bb.className = 'chip batt ' + (bat.low ? 'low' : on ? 'on' : 'off');
    bb.innerHTML = `${svg(bat.icon, 18, 2)}<span class="num">${bat.p}%</span>`;
    bb.title = on ? `Strap battery ${bat.p}%${bat.low ? ' (low)' : ''}, live` : `Strap battery ${bat.p}% at ${clock(bat.at)}, not connected`;
    bb.setAttribute('aria-label', bb.title);
  } else bb.hidden = true;
  statusPre();
}
$('btnBatt').onclick = () => $('btnSync').click();
// Keep the screen on during a sync: Bluefy's own switch, else the Wake Lock API.
let wake = null;
async function keepAwake(on) {
  try { navigator.bluetooth?.setScreenDimEnabled?.(!on); } catch {}
  try {
    if (on && navigator.wakeLock && !wake) wake = await navigator.wakeLock.request('screen');
    if (!on && wake) { await wake.release(); wake = null; }
  } catch { wake = null; }
}
$('btnSync').onclick = async () => {
  if (!WhoopStrap.isSupported()) { setStatus('This browser has no Bluetooth. On iPhone, open this page in Bluefy.'); return; }
  st.busy = true; st.eta = null; syncButton(); keepAwake(true);
  const t0 = Date.now() / 1000, expect = Math.max(600, t0 - (store.get('lastDataT', null) || store.get('lastSync', null) || t0 - 86400));
  try {
    if (!strap.connected) {
      setStatus('Choose your strap…');
      await strap.connect((m) => { log(m); const k = m.match(/^Step (\d)\/5/); if (k) setStatus(['', 'Choose your strap', 'Connecting…', 'Connecting…', 'Pairing…', 'Connected'][+k[1]]); });
    }
    if (stopLive) { await stopLive(); stopLive = null; }
    const ack = !!settings().ack;
    syncSpan.first = syncSpan.last = null;
    setStatus('Downloading from strap…');
    const res = await strap.syncHistory({ ack, onBatch: saveBatch, log,
      onProgress: (p) => {
        // Time left: about one record per second has piled up since the last data we got.
        const el = Date.now() / 1000 - t0, left = p.records > 200 && el > 3 ? Math.max(0, (expect - p.records) / (p.records / el)) : null;
        st.eta = left == null ? 'Syncing' : left < 60 ? '<1 min' : `≤${Math.ceil(left / 60)} min`; syncButton(); // an upper bound: the strap may hold less (e.g. after nights on another app)
        setStatus(`Downloading · ${(p.records / 3600).toFixed(1)} h${left != null ? ` · at most ${st.eta.replace('≤', '')} left` : ''}`); log(`Batch ${p.batches}: ${p.records} records`);
      } });
    if (syncSpan.last) store.set('lastDataT', Math.round(syncSpan.last));
    store.set('clockBad', !res.clockOk);
    await loadAll();
    // One summary line on top of the log: what came in, the clock, and hours per day now stored.
    const when = (t) => new Date(t * 1000).toLocaleString([], { weekday: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const perDay = []; for (let i = 2; i >= 0; i--) { const d = new Date(); d.setDate(d.getDate() - i); const k = S.dayKey(d.getTime() / 1000); perDay.push(`${d.toLocaleDateString([], { weekday: 'short' })} ${(S.dayMinutes(st.minutes, k).length / 60).toFixed(1)} h`); }
    const lastN = st.nights[st.nights.length - 1];
    log(`Sync done: ${res.records} records${syncSpan.first ? ` from ${when(syncSpan.first)} to ${when(syncSpan.last)}` : ''} · clock ${res.clockOffsetS == null ? 'UNREADABLE' : `offset ${res.clockOffsetS} s`}${res.clockOk ? ' OK' : ', NOT set'} · ${res.stopReason} · stored: ${perDay.join(', ')} · last night found: ${lastN ? `${when(lastN.start)} to ${when(lastN.end)}` : 'none'}`);
    store.set('readOnly', /read-only/.test(res.stopReason));
    store.set('lastSync', Math.round(Date.now() / 1000));
    stopLive = await strap.startLive(onLive);
  } catch (e) {
    log(`Failed: ${e.message}`);
    setStatus(/cancel/i.test(e.message) ? 'Cancelled' : 'Sync failed · see Settings › log');
  }
  st.busy = false; st.eta = null; syncButton(); keepAwake(false);
  if (!/failed|Cancelled/.test($('status').textContent)) setStatus();
  if (strap.connected) readBattery(); // after the sync, so it never competes with the clock read
};
strap.addEventListener('disconnected', () => { st.live = null; stopLive = null; syncButton(); setStatus(); log('Strap disconnected'); });

// Live samples (1/s) fill today's minutes while connected, so today's numbers move without a sync.
let lastLiveRender = 0;
function onLive(s) {
  st.live = s; syncButton();
  const t = Math.floor(s.time / 60) * 60;
  let e = liveMin.get(t);
  if (!e) { e = { t, hrSum: 0, n: 0, rr: [] }; liveMin.set(t, e); }
  e.hrSum += s.hr; e.n++; if (s.rr?.length) e.rr.push(...s.rr);
  if (Date.now() - lastLiveRender > 15000 && !document.querySelector('dialog[open]')) { lastLiveRender = Date.now(); render(); }
}
function withLive(mins) {
  if (!liveMin.size) return mins;
  const have = new Set(mins.map((m) => m.t));
  const extra = [...liveMin.values()].filter((e) => !have.has(e.t)).map((e) => ({ t: e.t, hr: e.hrSum / e.n, rr: e.rr, motion: null, n: e.n }));
  return [...mins, ...extra].sort((a, b) => a.t - b.t);
}

// ── Derived numbers for the selected day ───────────────────────────────────
// A tag sticks to its activity even if a later sync moves the detected start a little.
function tagNear(tags, a) {
  const k = Object.keys(tags).map(Number).find((t) => t >= a.start - 600 && t < a.end);
  return k != null ? tags[k] : null;
}
function dayInfo() {
  const d = new Date(); d.setDate(d.getDate() - st.off);
  const day = S.dayKey(d.getTime() / 1000);
  const idx = st.nights.findIndex((n) => n.day === day);
  const night = idx >= 0 ? st.nights[idx] : null;
  const earlier = st.nights.filter((n) => n.day < day);
  const rec = S.recovery(night, earlier);
  const rhrs = st.nights.map((n) => n.rhr).filter(Boolean);
  const rhr = night?.rhr || (rhrs.length ? rhrs.sort((a, b) => a - b)[rhrs.length >> 1] : 60);
  const mins = S.dayMinutes(st.off === 0 ? withLive(st.minutes) : st.minutes, day);
  const str = S.strain(mins, rhr, maxHr());
  const manual = store.get('acts', []).filter((a) => S.dayKey(a.start) === day);
  const tags = store.get('tags', {});
  const detected = S.detectActivities(mins, rhr, maxHr()).filter((a) => !manual.some((m) => m.start < a.end && m.end > a.start))
    .map((a) => ({ ...a, type: tags[a.start] || tagNear(tags, a) }));
  const acts = [...manual.map((m) => {
    const w = mins.filter((x) => x.t >= m.start && x.t < m.end);
    const s = S.strain(w, rhr, maxHr());
    return { ...m, manual: true, strain: w.length ? s.strain : null, avgHr: w.length ? Math.round(w.reduce((a, x) => a + x.hr, 0) / w.length) : null };
  }), ...detected].sort((a, b) => a.start - b.start);
  const cal = S.calories(mins, profile(), rhr, maxHr(), st.nights);
  const stress = S.stressDay(st.minutes, mins, st.nights);
  const vo2 = S.vo2max(st.nights.filter((x) => x.day <= day), maxHr());
  return { day, night, earlier, rec, rhr, mins, str, acts, cal, stress, vo2 };
}
const recColor = (v) => v == null ? '#2a2a2e' : v >= 67 ? 'var(--good)' : v >= 34 ? 'var(--mid)' : 'var(--low)';
// Tiny trend line for a metric tile: last 7 nights, current one highlighted.
function spark(vals, color) {
  const v = vals.filter((x) => x != null);
  if (v.length < 2) return '<svg class="spark" viewBox="0 0 100 28" aria-hidden="true"></svg>';
  const lo = Math.min(...v), hi = Math.max(...v), r = hi - lo || 1;
  const pts = vals.map((x, i) => x == null ? null : [i / (vals.length - 1) * 96 + 2, 24 - (x - lo) / r * 20]).filter(Boolean);
  const last = pts[pts.length - 1];
  return `<svg class="spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true"><polyline points="${pts.map((p) => p.map((n) => n.toFixed(1)).join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke" opacity=".85"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2.4" fill="${color}"/></svg>`;
}
function tile(label, value, unit, sub, sparkSvg, subColor, dd) {
  const tag = dd ? 'button' : 'div';
  return `<${tag} class="tile"${dd ? ` data-dd="${dd}" aria-label="${esc(label)} history"` : ''}><div class="tl">${label}${dd ? `<span class="chev">${svg('right', 14, 2)}</span>` : ''}</div><div class="tv"><b>${esc(value)}</b><span>${esc(unit)}</span></div>${sparkSvg || ''}<div class="ts" ${subColor ? `style="color:${subColor}"` : ''}>${esc(sub)}</div></${tag}>`;
}
// Deep dive context: the sheet reads state and settings through this.
const ddCtx = { st, maxHr: () => maxHr(), profile: () => profile(), day: () => st.I?.day || S.dayKey(Date.now() / 1000) };

// ── Views ──────────────────────────────────────────────────────────────────
function ring(key, label, value, frac, color) {
  const C = 2 * Math.PI * 44, on = st.ring === key;
  return `<button class="ring" data-ring="${key}" aria-pressed="${on}"><span class="r">
    <svg viewBox="0 0 104 104" aria-hidden="true"><circle cx="52" cy="52" r="44" fill="none" stroke="#1a1a1e" stroke-width="10"/>
    <circle class="p${st.animate ? ' anim' : ''}" style="--c:${C.toFixed(1)}" cx="52" cy="52" r="44" fill="none" stroke="${color}" stroke-width="10" stroke-linecap="round" stroke-dasharray="${(C * Math.max(0, Math.min(1, frac))).toFixed(1)} ${C.toFixed(1)}"/></svg>
    <span class="v num"${String(value).length > 3 ? ' style="font-size:22px"' : ''}>${esc(value)}</span></span><span class="l">${label}</span></button>`;
}
function actRow(a, i) {
  const name = a.type ? sportName(a.type) : a.light ? 'Movement' : 'Workout';
  const meta = `${clock(a.start)} · ${Math.round((a.end - a.start) / 60)} min${a.avgHr ? ' · ' + a.avgHr + ' bpm' : ''}`;
  return `<button class="act" data-act="${i}"><span class="ico">${icon(a.type || 'other', 26)}</span>
    <span style="flex:1"><b style="display:block">${esc(name)}${a.type ? '' : '<span class="tag">Tag</span>'}</b><span class="meta">${esc(meta)}</span></span>
    <span class="s num"><b>${a.strain ?? '–'}</b><span class="meta">strain</span></span></button>`;
}
function home(I) {
  const r = I.rec.score, n = I.night;
  const recTxt = r != null ? `Recovery ${r}%` : 'Recovery';
  const detail = {
    rec: [recTxt, recColor(r), r != null ? `HRV ${n.hrv} ms vs ${I.rec.hrvAvg} average, resting HR ${n.rhr} vs ${I.rec.rhrAvg}. ${r >= 67 ? 'Good day to push.' : r >= 34 ? 'Moderate day, train with care.' : 'Take it easy today.'}`
      : n ? `Calibrating: ${I.rec.calibrating} of 4 earlier nights recorded. Keep wearing the strap at night.` : 'No sleep found for this night yet. Wear the strap overnight and sync in the morning.'],
    strain: [`Strain ${I.str.strain} of 21`, 'var(--coral)', I.acts.length ? `${I.acts.length} activit${I.acts.length > 1 ? 'ies' : 'y'} so far. Strain counts time above 30% of your heart-rate reserve (max HR ${maxHr()}).` : 'No workouts detected yet. Strain counts time above 30% of your heart-rate reserve.'],
    sleep: [n ? `Sleep performance ${Math.round(n.perf * 100)}%` : 'Sleep', 'var(--violet)', n ? `${hm(n.asleep)} asleep of ${hm(n.need)} needed, ${clock(n.start)} to ${clock(n.end)}.${n.consistency != null ? ` Consistency ${n.consistency}%,` : ''} efficiency ${Math.round(n.efficiency * 100)}%.` : 'No sleep found for this night yet.'],
  }[st.ring];
  const running = store.get('running', null);
  const welcome = !st.records ? `<div class="welcome"><h2>Welcome to Pulse</h2><div class="meta">Your strap talks to this page directly. No other app needed.</div><ol><li>Wear the strap tonight.</li><li>In the morning, tap <b>Connect</b> at the top and pick your strap.</li><li>Recovery appears after 4 nights, when your own baseline is set.</li></ol></div>` : '';
  const clk = store.get('clockBad', false) ? `<div class="card" style="background:#2a1214"><h3 style="color:var(--low)">Strap clock not set</h3><div class="meta" style="color:var(--ink2)">The strap only records while its clock is set, and any data it can't date stays on it. Close this page in Bluefy, open it again and tap the battery to reconnect and sync. If this card stays, send the log from Settings.</div></div>` : '';
  const ro = store.get('readOnly', false) && !settings().ack ? `<div class="card" style="background:#2a2410"><h3 style="color:var(--amber)">Your strap still holds newer data</h3><div class="meta" style="color:var(--ink2)">While "Free strap memory" is off, each sync only reads the oldest stored batch, so last night and today don't arrive. Today's numbers still move live while connected. Turn it on in Settings once the test sync has worked.</div></div>` : '';
  return `${welcome}${clk}${ro}<div class="rings">${ring('rec', 'RECOVERY', r != null ? r + '%' : '–', (r || 0) / 100, recColor(r))}
    ${ring('strain', 'STRAIN', I.str.strain.toFixed(1), I.str.strain / 21, 'var(--coral)')}
    ${ring('sleep', 'SLEEP', n ? Math.round(n.perf * 100) + '%' : '–', n?.perf || 0, 'var(--violet)')}</div>
  <div class="card"><h3 style="color:${detail[1]}">${esc(detail[0])}</h3><div>${esc(detail[2])}</div><button class="more" data-dd="${{ rec: 'rec', strain: 'strain', sleep: 'perf' }[st.ring]}">See history${svg('right', 14, 2)}</button></div>
  ${running ? `<div class="timer"><span class="ico">${icon(running.type, 26)}</span><span style="flex:1"><b class="num" id="timer">0:00</b><div class="meta">${esc(sportName(running.type))} running since ${clock(running.start)}</div></span><button class="btn" id="stopAct" style="width:auto;display:flex;gap:6px;align-items:center">${svg('stop', 18, 2)}Stop</button></div>` : ''}
  <div class="sec">Activities<small>${(() => { const u = I.acts.filter((x) => !x.manual && !x.type).length; return u ? `${u} to label · ${I.acts.length}` : I.acts.length; })()}</small></div>
  ${I.acts.length ? I.acts.map(actRow).join('') : '<div class="empty">Nothing yet. Workouts and walks are found automatically after a sync, or start one below.</div>'}
  ${running || st.off ? '' : `<div class="sec">Start an activity</div><div class="sports">${SPORTS.map(([k, l]) => `<button data-start="${k}" aria-label="Start ${l}">${icon(k)}<span>${short(l)}</span></button>`).join('')}</div>`}
  <div class="sec">Key metrics<small>last 7 nights</small></div>
  <div class="tiles">${(() => {
    const upto = st.nights.filter((x) => x.day <= I.day).slice(-7);
    const dir = (a, b, better) => a == null || b == null ? '' : a === b ? 'at average' : `${Math.abs(a - b)} ${a > b ? 'above' : 'below'} average`;
    const good = (a, b, higherIsBetter) => a == null || b == null || a === b ? null : (a > b) === higherIsBetter ? 'var(--good)' : 'var(--low)';
    const maxToday = I.mins.length ? Math.round(Math.max(...I.mins.map((m) => m.hr))) : null;
    return [
      tile('HRV', n?.hrv ?? '–', 'ms', dir(n?.hrv, I.rec.hrvAvg) || 'needs 4 nights for average', spark(upto.map((x) => x.hrv), 'var(--ink2)'), good(n?.hrv, I.rec.hrvAvg, true), 'hrv'),
      tile('Resting HR', n?.rhr ?? '–', 'bpm', dir(n?.rhr, I.rec.rhrAvg) || 'needs 4 nights for average', spark(upto.map((x) => x.rhr), 'var(--ink2)'), good(n?.rhr, I.rec.rhrAvg, false), 'rhr'),
      tile('Sleep', n ? hm(n.asleep) : '–', 'h', n ? `need ${hm(n.need)}` : 'no night yet', spark(upto.map((x) => x.asleep), 'var(--violet)'), null, 'sleep'),
      tile('Respiratory rate', n?.resp ?? '–', '/min', n?.resp ? (I.rec.respAvg ? `${Math.abs(n.resp - I.rec.respAvg).toFixed(1)} ${n.resp >= I.rec.respAvg ? 'above' : 'below'} average` : 'needs 4 nights for average') : 'needs still sleep with clean beats', spark(upto.map((x) => x.resp), 'var(--ink2)'), n?.resp && I.rec.respAvg && n.resp - I.rec.respAvg >= 1 ? 'var(--low)' : null, 'resp'),
      tile('Calories', I.cal ? I.cal.total.toLocaleString() : '–', 'kcal', I.cal ? `${I.cal.active} active` : 'add weight, height, sex in Settings', '', null, 'cal'),
      tile('Stress', I.stress?.avg != null ? I.stress.avg.toFixed(1) : '–', 'of 3', I.stress ? (I.stress.avg != null ? `${I.stress.high} min high · still, awake time only` : 'no still, awake time yet on this day') : 'needs 2 h of still, awake time first', '', null, 'stress'),
      tile('VO2 max', I.vo2 ?? '–', 'ml/kg/min', I.vo2 ? `range ${Math.round(I.vo2 - 5)} to ${Math.round(I.vo2 + 5)} · ${settings().maxhr ? 'entered' : 'estimated'} max HR` : 'needs 3 nights', '', null, 'vo2'),
      st.off === 0 && st.live?.hr && strap.connected
        ? tile('Heart rate', st.live.hr, 'bpm', `live · max today ${maxToday ?? '–'}`, '', 'var(--coral2)', 'maxhr')
        : tile('Max HR today', maxToday ?? '–', 'bpm', `${Math.round(maxToday ? maxToday / maxHr() * 100 : 0)}% of max ${maxHr()}`, '', null, 'maxhr'),
    ].join('');
  })()}</div>
  ${ageCard()}
  <div class="meta">Our own models: recovery ${S.MODEL.recovery}, strain ${S.MODEL.strain}, sleep ${S.MODEL.sleep}, respiration ${S.MODEL.resp}, VO2 max ${S.MODEL.vo2}, calories ${S.MODEL.calories}, stress ${S.MODEL.stress}. Estimates, not medical advice.</div>`;
}
function ageCard() {
  const a = st.age;
  if (!a) return '';
  let body;
  if (a.status === 'profile') body = '<div class="meta">Add sex, height and weight in Settings to see it.</div>';
  else if (a.status === 'calibrating') body = `<div class="meta">Collecting data: ${a.nights} of ${a.need[0]} nights and ${a.days} of ${a.need[1]} full days (16 h worn). A first, preliminary number follows; the full one after 14 of each.</div>`;
  else {
    const band = a.band68 * (a.level === 'prelim' ? 1.5 : 1), p = a.parts;
    const part = (l, y) => `<div class="row" style="display:flex;justify-content:space-between"><span>${l}</span><b class="num" style="white-space:nowrap;margin-left:12px;color:${y > 0.05 ? 'var(--low)' : y < -0.05 ? 'var(--good)' : 'var(--ink2)'}">${y > 0 ? '+' : ''}${y.toFixed(1)} y</b></div>`;
    body = `<div><span class="num" style="font-size:44px;line-height:1">${a.fitnessAge.toFixed(1)}</span> <span class="meta">years · ±${band.toFixed(1)} · you are ${a.input.age}${a.level === 'prelim' ? ' · preliminary' : ''}${a.lowConfidence ? ' · low confidence' : ''}</span></div>
    ${part(`Fitness · VO2 ${a.vo2.toFixed(1)} vs ${a.vo2Exp.toFixed(1)}`, p.crf)}${part(`Activity · ${a.input.metHoursWeek.toFixed(0)} MET-h/week`, p.act * A.C.W.act)}${part(`Sleep length · ${a.input.sleepHours.toFixed(1)} h`, p.sleep)}${part(`Regularity · SRI ${Math.round(a.input.sri)}`, p.sri)}`;
  }
  return `<div class="sec">Fitness age<small>model v0.1</small></div><div class="card">${body}</div>`;
}
function sleepView(I) {
  const n = I.night;
  if (!n) return '<div class="card empty">No sleep found for this night. Wear the strap overnight, then tap Connect in the morning.</div>';
  const span = n.end - n.start, col = { awake: '#9aa3ae', rem: '#b3a9ff', light: '#8f80ff', deep: '#4b3cc4' };
  const lanes = ['awake', 'rem', 'light', 'deep'].map((k) => `<div class="lane"><span>${k === 'rem' ? 'REM' : k[0].toUpperCase() + k.slice(1)}</span><div>${n.stages.filter((s) => s[0] === k).map((s) => `<i style="left:${((s[1] - n.start) / span * 100).toFixed(2)}%;width:${((s[2] - s[1]) / span * 100).toFixed(2)}%;background:${col[k]}"></i>`).join('')}</div></div>`).join('');
  return `<div class="card" style="background:#1b1830"><h3 style="color:var(--violet)">${clock(n.start)} to ${clock(n.end)}</h3>
    <div><span class="num" style="font-size:52px;line-height:1">${hm(n.asleep)}</span> <span class="meta">asleep · performance ${Math.round(n.perf * 100)}%</span></div><button class="more" data-dd="sleep">See history${svg('right', 14, 2)}</button></div>
  <div class="list">${[
    ['Sleep need', hm(n.need), n.needBase != null ? `7:30 base${n.needBase > 450 ? ` + ${hm(n.needBase - 450)} for strain` : ''}${n.need > n.needBase ? ` + ${hm(n.need - n.needBase)} for debt` : ''}` : ''],
    ['Sufficiency', Math.round((n.sufficiency ?? n.perf) * 100) + '%', 'asleep vs need'],
    ['Consistency', n.consistency != null ? n.consistency + '%' : '–', n.consistency != null ? 'bed and wake time vs last 4 nights' : 'needs 2 earlier nights'],
    ['Efficiency', Math.round(n.efficiency * 100) + '%', 'asleep vs in bed'],
    ['Wake-ups', n.wakeups ?? '–', '2 min or longer'],
    ['Sleep debt', n.debt != null ? hm(n.debt) : '–', 'last 7 nights'],
    ['Respiratory rate', n.resp ? n.resp + ' /min' : '–', n.resp ? 'from heartbeat rhythm' : 'not enough clean beats'],
  ].map(([a, v, m]) => `<div class="row"><span>${a}${m ? `<span class="meta" style="display:block">${esc(m)}</span>` : ''}</span><b class="num">${esc(v)}</b></div>`).join('')}</div>
  <div class="card"><h3>Stages<span class="badge">unreliable</span></h3><div class="meta" style="color:var(--ink2);margin-bottom:8px">Deep and REM are guessed from heart rate and movement only. They don't track real sleep stages yet, so don't read anything into them. Time asleep and awake above is reliable.</div><div class="unrel">${lanes}</div></div>
  <div class="list unrel">${[['Deep (unreliable)', n.counts.deep], ['REM (unreliable)', n.counts.rem], ['Light (unreliable)', n.counts.light], ['Awake in bed', n.counts.awake]].map(([a, m]) => `<div class="row"><span>${a}</span><span><b class="num">${hm(m)}</b> <span class="meta">${a.startsWith('Awake') ? '' : Math.round(m / n.asleep * 100) + '%'}</span></span></div>`).join('')}</div>`;
}
function strainView(I) {
  const z = I.str.zones, zmax = Math.max(1, ...z), mh = maxHr();
  return `<div class="card" style="background:#24140f"><h3 style="color:var(--coral2)">Day strain</h3>
    <div><span class="num" style="font-size:52px;line-height:1">${I.str.strain.toFixed(1)}</span> <span class="meta">of 21 · max HR ${mh}${I.cal ? ` · ${I.cal.total.toLocaleString()} kcal` : ''}</span></div><button class="more" data-dd="strain">See history${svg('right', 14, 2)}</button></div>
  <div class="card"><h3>Heart-rate zones</h3><div class="meta" style="margin:-4px 0 8px">Steps of 10% of your heart-rate reserve, from 50%</div>${z.map((m, i) => `<div class="zone"><span>Z${i + 1} · ${Math.round(I.rhr + (mh - I.rhr) * (0.5 + i / 10))}+ bpm</span><div><i style="width:${Math.round(m / zmax * 100)}%"></i></div><b>${m} min</b></div>`).join('')}</div>
  <div class="sec">Activities<small>${I.acts.length}</small></div>
  ${I.acts.length ? I.acts.map(actRow).join('') : '<div class="empty">No activities on this day.</div>'}`;
}
// Trends: every metric with its last 14 days; tap one for the full history.
function trendsView(I) {
  if (!st.nights.length && !st.minutes.length) return '<div class="card empty">Trends appear after the first sync.</div>';
  const days = Array.from({ length: 14 }, (_, i) => { const d = new Date(I.day.replace(/-/g, '/')); d.setDate(d.getDate() - 13 + i); return S.dayKey(d.getTime() / 1000); });
  const groups = [['Scores', ['rec', 'strain', 'perf']], ['Heart', ['hrv', 'rhr', 'resp', 'maxhr', 'vo2']], ['Sleep', ['sleep', 'eff', 'cons', 'debt']], ['Day', ['cal', 'stress']]];
  const row = (k) => {
    const M = METRICS[k], v = days.map((d) => ddValue(ddCtx, k, d)), ok = v.filter((x) => x != null), last = [...v].reverse().find((x) => x != null);
    const f = (x) => x == null ? '–' : M.fmt ? M.fmt(x) : (+x).toFixed(M.dec);
    return `<button class="mrow" data-dd="${k}"><span class="ml"><b>${esc(M.label)}</b><span class="meta">${ok.length ? `${ok.length} of 14 days` : esc(M.need)}</span></span>${spark(v, k === 'rec' ? 'var(--good)' : M.color)}<span class="mv num">${esc(f(last))}<small>${esc(M.unit === 'h' ? '' : M.unit === 'ml/kg/min' ? '' : M.unit)}</small></span>${svg('right', 16, 2)}</button>`;
  };
  return `<div class="meta" style="margin:0 2px 4px">Last 14 days up to ${I.day === S.dayKey(Date.now() / 1000) ? 'today' : esc(I.day)}. Tap a metric for 30, 90 days or all.</div>` +
    groups.map(([g, ks]) => `<div class="sec">${g}</div><div class="mlist">${ks.map(row).join('')}</div>`).join('');
}
function journalView(I) {
  const all = store.get('journal', {}), ans = all[I.day] || {};
  const impacts = JOURNAL.map(([k, l]) => {
    const yes = [], no = [];
    for (const n of st.nights) {
      const prev = new Date(n.end * 1000); prev.setDate(prev.getDate() - 1);
      const j = all[S.dayKey(prev.getTime() / 1000)]; if (!j || !(k in j)) continue;
      const r = S.recovery(n, st.nights.filter((x) => x.day < n.day)).score; if (r == null) continue;
      (j[k] ? yes : no).push(r);
    }
    if (yes.length < 3 || no.length < 3) return null;
    const avg = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    return [l, Math.round(avg(yes) - avg(no)), yes.length];
  }).filter(Boolean);
  return `<div class="meta">${st.off ? 'This day' : 'Today'}: answer for the evening, it affects the next night.</div>
  ${JOURNAL.map(([k, l]) => `<button class="q" data-j="${k}" aria-pressed="${!!ans[k]}"><span>${l}</span><b>${k in ans ? (ans[k] ? 'Yes' : 'No') : '–'}</b></button>`).join('')}
  <div class="card"><h3>What moves your recovery</h3>${impacts.length ? impacts.map(([l, d, n]) => `<div class="row" style="display:flex;justify-content:space-between"><span>${l}</span><b style="color:${d < 0 ? 'var(--red)' : 'var(--blue)'}">${d > 0 ? '+' : ''}${d} <span class="meta">(${n} nights)</span></b></div>`).join('') : '<div class="empty">Shows once an answer has at least 3 yes and 3 no nights with a recovery score.</div>'}</div>`;
}

function render() {
  $('tabs').innerHTML = TABS.map(([k, l]) => `<button data-tab="${k}" ${st.tab === k ? 'aria-current="page"' : ''}>${svg(k, 24, st.tab === k ? 2.2 : 1.8)}${l}</button>`).join('');
  $('dayLabel').textContent = st.off === 0 ? 'Today' : st.off === 1 ? 'Yesterday' : (() => { const d = new Date(); d.setDate(d.getDate() - st.off); return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }); })();
  $('next').disabled = st.off === 0;
  if (st.loading) { $('view').innerHTML = `<div class="rings">${'<div class="skel" style="height:136px"></div>'.repeat(3)}</div><div class="skel" style="height:92px"></div><div class="skel" style="height:68px"></div><div class="skel" style="height:68px"></div>`; return; }
  const I = dayInfo(); st.I = I;
  $('view').innerHTML = { home, sleep: sleepView, strain: strainView, trends: trendsView, journal: journalView }[st.tab](I);
  $('view').classList.toggle('fade', !!st.fade);
  st.fade = false; st.animate = false;
  tick();
}

// ── Events ─────────────────────────────────────────────────────────────────
$('prev').onclick = () => { st.off++; st.fade = st.animate = true; render(); };
$('next').onclick = () => { st.off = Math.max(0, st.off - 1); st.fade = st.animate = true; render(); };
$('tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b && b.dataset.tab !== st.tab) { st.tab = b.dataset.tab; st.fade = true; st.animate = st.tab === 'home'; render(); $('view').scrollTop = 0; } };
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', (e) => { if (e.target === d) d.close(); });
for (const e of document.querySelectorAll('[data-i]')) e.outerHTML = svg(e.dataset.i, 22, 2);
$('view').onclick = (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.dd) { openDeep(t.dataset.dd, ddCtx); }
  else if (t.dataset.ring) { st.ring = t.dataset.ring; render(); }
  else if (t.dataset.metric) { st.metric = t.dataset.metric; render(); }
  else if (t.dataset.start) { store.set('running', { type: t.dataset.start, start: Math.round(Date.now() / 1000) }); render(); }
  else if (t.id === 'stopAct') {
    const r = store.get('running', null);
    if (r) store.set('acts', [...store.get('acts', []), { ...r, end: Math.round(Date.now() / 1000) }]);
    store.set('running', null); render();
  } else if (t.dataset.j) {
    const all = store.get('journal', {}), a = all[st.I.day] || {}, k = t.dataset.j;
    a[k] = !(k in a) ? true : a[k] ? false : undefined;
    if (a[k] === undefined) delete a[k];
    all[st.I.day] = a; store.set('journal', all); render();
  } else if (t.dataset.act) {
    const a = st.I.acts[+t.dataset.act]; if (a.manual) return;
    st.tagging = a; showTagger();
  }
};
function showTagger() {
  const a = st.tagging, d = document.createElement('dialog'); d.className = 'sheet';
  d.innerHTML = `<div class="grab"></div><h2>What was this?</h2><div class="meta" style="margin-bottom:12px">${clock(a.start)} · ${Math.round((a.end - a.start) / 60)} min</div>
    <div class="sports">${SPORTS.map(([k, l]) => `<button data-tag="${k}" aria-label="${l}">${icon(k)}<span>${short(l)}</span></button>`).join('')}</div>
    <button class="btn sec2" style="margin-top:14px" data-tag="">Cancel</button>`;
  document.body.append(d); d.showModal();
  d.onclick = (e) => { const b = e.target.closest('[data-tag]'); if (!b) return; if (b.dataset.tag) { const tags = store.get('tags', {}); tags[a.start] = b.dataset.tag; store.set('tags', tags); } d.close(); d.remove(); render(); };
}
let timerI = null;
function tick() {
  clearInterval(timerI);
  const r = store.get('running', null); if (!r || !$('timer')) return;
  const f = () => { const s = Math.round(Date.now() / 1000) - r.start; $('timer') && ($('timer').textContent = `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ':' : ''}${String(Math.floor(s / 60) % 60).padStart(Math.floor(s / 3600) ? 2 : 1, '0')}:${String(s % 60).padStart(2, '0')}`); };
  f(); timerI = setInterval(f, 1000);
}

navigator.storage?.persist?.().then((ok) => log(`Storage kept by browser: ${ok ? 'yes' : 'not guaranteed, export raw data on the test page after each sync'}`));
if (!WhoopStrap.isSupported()) setStatus('No Bluetooth here. On iPhone, open this page in Bluefy.');
fromCache(); render(); syncButton(); setStatus();
loadAll().catch((e) => { st.loading = false; setStatus(`Could not read stored data: ${e.message}`); render(); });
