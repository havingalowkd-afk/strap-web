// app.js — Pulse phone app on top of whoop.js. AGPL-3.0, like the rest of this repository.
import { WhoopStrap } from '../whoop.js';
import * as S from './scores.js';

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

const ICONS = {
  walk: 'M13 3.5a1.5 1.5 0 1 0 0.01 0M12 8l-2 6 3 3v4M12 8l3 4 3 1M10 14l-2 7M12 8l-4 3v3',
  run: 'M14.5 3.5a1.5 1.5 0 1 0 0.01 0M6 11l3-3h4l2 4 3 1M11 8l-2 6 4 2-1 5M9 14l-4 4',
  gym: 'M2.5 10v4M5.5 7.5v9M18.5 7.5v9M21.5 10v4M5.5 12h13',
  golf: 'M8 21V3l9 3.5L8 10M5 21h7M17.5 17a1.5 1.5 0 1 0 0.01 0',
  bike: 'M5.5 17.5a3.5 3.5 0 1 0 0.01 0M18.5 17.5a3.5 3.5 0 1 0 0.01 0M5.5 17.5 9 10h6l3.5 7.5M12 17.5 9 10M15 10l-1.5-3H11M15.5 4.5a1.5 1.5 0 1 0 0.01 0',
  tennis: 'M14 3a6 6 0 1 0 0.01 0M14 3v12M8 9h12M9.8 13.2 4 19M19 17.5a1.5 1.5 0 1 0 0.01 0',
  other: 'M3 12h4l3-8 4 16 3-8h4',
};
const SPORTS = [['walk', 'Walking'], ['run', 'Running'], ['gym', 'Gym'], ['golf', 'Golf'], ['bike', 'Cycling'], ['tennis', 'Tennis']];
const sportName = (k) => (SPORTS.find((s) => s[0] === k) || [k, 'Activity'])[1];
const icon = (k, size = 24) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[k] || ICONS.other}"/></svg>`;
const TABS = [['home', 'Home', 'M3 11l9-7 9 7v9h-6v-6H9v6H3z'], ['sleep', 'Sleep', 'M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z'],
  ['strain', 'Strain', 'M13 2 4 14h7l-1 8 9-12h-7z'], ['trends', 'Trends', 'M3 20h18M6 16v-5M11 16V8M16 16v-8M21 16V4'], ['journal', 'Journal', 'M5 4h11l3 3v13H5zM9 10h6M9 14h6']];
const JOURNAL = [['alc', 'Alcohol'], ['caf', 'Caffeine after 14:00'], ['late', 'Meal within 2 h of bed'], ['screen', 'Screen in bed'], ['mag', 'Magnesium'], ['sick', 'Feeling ill']];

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
async function saveBatch(recs, frames) {
  const db = await dbp;
  await new Promise((res, rej) => {
    const tx = db.transaction(['records', 'raw'], 'readwrite');
    const os = tx.objectStore('records');
    for (const r of recs) os.put({ key: `${r.ts}-${r.counter}`, time: r.time, ts: r.ts, counter: r.counter, hr: r.hr, rr: r.rr, gravity: r.gravity, version: r.version });
    tx.objectStore('raw').add({ saved: Date.now(), frames });
    tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('save aborted'));
  });
}
async function loadAll() {
  st.loading = true; render();
  const db = await dbp, b = new S.MinuteBuilder();
  let n = 0;
  await new Promise((res, rej) => {
    const req = db.transaction('records').objectStore('records').openCursor();
    req.onsuccess = () => {
      const c = req.result;
      if (!c) return res();
      b.add(c.value); n++;
      if (n % 50000 === 0) $('status').textContent = `Reading ${n.toLocaleString()} stored seconds…`;
      c.continue();
    };
    req.onerror = () => rej(req.error);
  });
  st.records = n;
  st.minutes = b.finish();
  st.nights = S.nights(S.findSleeps(st.minutes));
  st.loading = false;
  $('storeInfo').textContent = `${n.toLocaleString()} seconds stored (${(n / 3600).toFixed(1)} h), ${st.nights.length} nights found.`;
  setStatus();
  render();
}

// ── Settings ───────────────────────────────────────────────────────────────
const settings = () => store.get('settings', { age: 35, maxhr: null, ack: false });
const maxHr = () => settings().maxhr || S.maxHrFor(settings().age || 35);
$('btnSettings').onclick = () => { const s = settings(); $('age').value = s.age ?? ''; $('maxhr').value = s.maxhr ?? ''; $('ack').checked = !!s.ack; $('settings').showModal(); };
$('closeSettings').onclick = () => {
  store.set('settings', { age: +$('age').value || 35, maxhr: +$('maxhr').value || null, ack: $('ack').checked });
  $('settings').close(); render();
};

// ── Strap connection ───────────────────────────────────────────────────────
const strap = new WhoopStrap();
let stopLive = null;
function setStatus(msg) {
  if (!msg && !WhoopStrap.isSupported()) msg = 'No Bluetooth here. On iPhone, open this page in Bluefy.';
  if (msg) { $('status').textContent = msg; return; }
  const last = store.get('lastSync', null);
  $('status').textContent = strap.connected ? `Strap connected${last ? ' · synced ' + clock(last) : ''}` : last ? `Last sync ${new Date(last * 1000).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : 'Not synced yet';
}
function syncButton() {
  const b = $('btnSync');
  if (st.live?.hr && strap.connected) { b.className = 'chip live'; b.innerHTML = `${icon('other', 16)}<span>${st.live.hr} bpm</span>`; b.setAttribute('aria-label', `Live heart rate ${st.live.hr}, tap to sync again`); }
  else { b.className = 'chip sync'; b.textContent = st.busy ? 'Syncing…' : strap.connected ? 'Sync' : 'Connect'; b.removeAttribute('aria-label'); }
  b.disabled = !!st.busy;
}
$('btnSync').onclick = async () => {
  if (!WhoopStrap.isSupported()) { setStatus('This browser has no Bluetooth. On iPhone, open this page in Bluefy.'); return; }
  st.busy = true; syncButton();
  try {
    if (!strap.connected) {
      setStatus('Choose your strap…');
      await strap.connect((m) => { log(m); setStatus(m.replace(/^Step \d\/5: /, '')); });
    }
    if (stopLive) { await stopLive(); stopLive = null; }
    const ack = !!settings().ack;
    setStatus('Downloading from strap…');
    const res = await strap.syncHistory({ ack, onBatch: saveBatch,
      onProgress: (p) => { setStatus(`Downloading… ${(p.records / 3600).toFixed(1)} h`); log(`Batch ${p.batches}: ${p.records} records`); } });
    log(`Sync done: ${res.records} records, ${res.stopReason}`);
    store.set('lastSync', Math.round(Date.now() / 1000));
    await loadAll();
    stopLive = await strap.startLive((s) => { st.live = s; syncButton(); });
  } catch (e) {
    log(`Failed: ${e.message}`);
    setStatus(/cancel/i.test(e.message) ? 'Connection cancelled' : `Sync failed: ${e.message}`);
  }
  st.busy = false; syncButton();
  if (!$('status').textContent.startsWith('Sync failed')) setStatus();
};
strap.addEventListener('disconnected', () => { st.live = null; stopLive = null; syncButton(); setStatus(); log('Strap disconnected'); });

// ── Derived numbers for the selected day ───────────────────────────────────
function dayInfo() {
  const d = new Date(); d.setDate(d.getDate() - st.off);
  const day = S.dayKey(d.getTime() / 1000);
  const idx = st.nights.findIndex((n) => n.day === day);
  const night = idx >= 0 ? st.nights[idx] : null;
  const earlier = st.nights.filter((n) => n.day < day);
  const rec = S.recovery(night, earlier);
  const rhrs = st.nights.map((n) => n.rhr).filter(Boolean);
  const rhr = night?.rhr || (rhrs.length ? rhrs.sort((a, b) => a - b)[rhrs.length >> 1] : 60);
  const mins = S.dayMinutes(st.minutes, day);
  const str = S.strain(mins, rhr, maxHr());
  const manual = store.get('acts', []).filter((a) => S.dayKey(a.start) === day);
  const tags = store.get('tags', {});
  const detected = S.detectActivities(mins, rhr, maxHr()).filter((a) => !manual.some((m) => m.start < a.end && m.end > a.start))
    .map((a) => ({ ...a, type: tags[a.start] || null }));
  const acts = [...manual.map((m) => {
    const w = mins.filter((x) => x.t >= m.start && x.t < m.end);
    const s = S.strain(w, rhr, maxHr());
    return { ...m, manual: true, strain: w.length ? s.strain : null, avgHr: w.length ? Math.round(w.reduce((a, x) => a + x.hr, 0) / w.length) : null };
  }), ...detected].sort((a, b) => a.start - b.start);
  return { day, night, earlier, rec, rhr, mins, str, acts };
}
const recColor = (v) => v == null ? '#3a414a' : v >= 67 ? 'var(--blue)' : v >= 34 ? 'var(--amber)' : 'var(--red)';

// ── Views ──────────────────────────────────────────────────────────────────
function ring(key, label, value, frac, color) {
  const C = 2 * Math.PI * 44, on = st.ring === key;
  return `<button class="ring" data-ring="${key}" aria-pressed="${on}"><span class="r">
    <svg viewBox="0 0 104 104" aria-hidden="true"><circle cx="52" cy="52" r="44" fill="none" stroke="#1d232b" stroke-width="9"/>
    <circle class="p" cx="52" cy="52" r="44" fill="none" stroke="${color}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(C * Math.max(0, Math.min(1, frac))).toFixed(1)} ${C.toFixed(1)}"/></svg>
    <span class="v num">${esc(value)}</span></span><span class="l">${label}</span></button>`;
}
function actRow(a, i) {
  const name = a.type ? sportName(a.type) : 'Activity';
  const meta = `${clock(a.start)} · ${Math.round((a.end - a.start) / 60)} min${a.avgHr ? ' · avg ' + a.avgHr + ' bpm' : ''}${!a.type ? ' · tap to tag' : ''}`;
  return `<button class="act" data-act="${i}"><span class="ico">${icon(a.type || 'other', 26)}</span>
    <span style="flex:1"><b style="display:block">${esc(name)}</b><span class="meta">${esc(meta)}</span></span>
    <span class="s num"><b>${a.strain ?? '–'}</b><span class="meta">strain</span></span></button>`;
}
function home(I) {
  const r = I.rec.score, n = I.night;
  const recTxt = r != null ? `Recovery ${r}%` : 'Recovery';
  const detail = {
    rec: [recTxt, recColor(r), r != null ? `HRV ${n.hrv} ms vs ${I.rec.hrvAvg} average, resting HR ${n.rhr} vs ${I.rec.rhrAvg}. ${r >= 67 ? 'Good day to push.' : r >= 34 ? 'Moderate day, train with care.' : 'Take it easy today.'}`
      : n ? `Calibrating: ${I.rec.calibrating} of 4 earlier nights recorded. Keep wearing the strap at night.` : 'No sleep found for this night yet. Wear the strap overnight and sync in the morning.'],
    strain: [`Strain ${I.str.strain} of 21`, 'var(--coral)', I.acts.length ? `${I.acts.length} activit${I.acts.length > 1 ? 'ies' : 'y'} so far. Strain counts time above 30% of your heart-rate reserve (max HR ${maxHr()}).` : 'No workouts detected yet. Strain counts time above 30% of your heart-rate reserve.'],
    sleep: [n ? `Sleep ${Math.round(n.perf * 100)}% of need` : 'Sleep', 'var(--violet)', n ? `${hm(n.asleep)} asleep of ${hm(n.need)} needed, ${clock(n.start)} to ${clock(n.end)}.` : 'No sleep found for this night yet.'],
  }[st.ring];
  const running = store.get('running', null);
  return `<div class="rings">${ring('rec', 'RECOVERY', r != null ? r + '%' : '–', (r || 0) / 100, recColor(r))}
    ${ring('strain', 'STRAIN', I.str.strain.toFixed(1), I.str.strain / 21, 'var(--coral)')}
    ${ring('sleep', 'SLEEP', n ? Math.round(n.perf * 100) + '%' : '–', n?.perf || 0, 'var(--violet)')}</div>
  <div class="card"><h3 style="color:${detail[1]}">${esc(detail[0])}</h3><div>${esc(detail[2])}</div></div>
  ${running ? `<div class="timer"><span class="ico">${icon(running.type, 26)}</span><span style="flex:1"><b class="num" id="timer">0:00</b><div class="meta">${esc(sportName(running.type))} running since ${clock(running.start)}</div></span><button class="btn" id="stopAct" style="width:auto">Stop</button></div>` : ''}
  <div class="sec">Activities<small>${I.acts.length}</small></div>
  ${I.acts.length ? I.acts.map(actRow).join('') : '<div class="empty">Nothing yet. Start one below or it shows up after a sync.</div>'}
  ${running || st.off ? '' : `<div class="sec">Start an activity</div><div class="sports">${SPORTS.map(([k, l]) => `<button data-start="${k}" aria-label="Start ${l}">${icon(k)}<span>${l.replace('Walking', 'Walk').replace('Running', 'Run').replace('Cycling', 'Cycle')}</span></button>`).join('')}</div>`}
  <div class="sec">Key metrics</div>
  <div class="list">${[['HRV', n?.hrv ? n.hrv + ' ms' : '–', I.rec.hrvAvg ? 'avg ' + I.rec.hrvAvg : ''], ['Resting heart rate', n?.rhr ? n.rhr + ' bpm' : '–', I.rec.rhrAvg ? 'avg ' + I.rec.rhrAvg : ''],
    ['Hours of sleep', n ? hm(n.asleep) : '–', n ? 'need ' + hm(n.need) : ''], ['Max heart rate today', I.mins.length ? Math.round(Math.max(...I.mins.map((m) => m.hr))) + ' bpm' : '–', '']]
    .map(([a, b, c]) => `<div class="row"><span>${a}</span><span><b class="num">${esc(b)}</b> <span class="meta">${esc(c)}</span></span></div>`).join('')}</div>
  <div class="meta">Our own models: recovery ${S.MODEL.recovery}, strain ${S.MODEL.strain}, sleep ${S.MODEL.sleep}. Estimates, not medical advice.</div>`;
}
function sleepView(I) {
  const n = I.night;
  if (!n) return '<div class="card empty">No sleep found for this night. Wear the strap overnight, then tap Connect in the morning.</div>';
  const span = n.end - n.start, col = { awake: '#9aa3ae', rem: '#b3a9ff', light: '#8f80ff', deep: '#4b3cc4' };
  const lanes = ['awake', 'rem', 'light', 'deep'].map((k) => `<div class="lane"><span>${k === 'rem' ? 'REM' : k[0].toUpperCase() + k.slice(1)}</span><div>${n.stages.filter((s) => s[0] === k).map((s) => `<i style="left:${((s[1] - n.start) / span * 100).toFixed(2)}%;width:${((s[2] - s[1]) / span * 100).toFixed(2)}%;background:${col[k]}"></i>`).join('')}</div></div>`).join('');
  return `<div class="card" style="background:#1b1830"><h3 style="color:var(--violet)">${clock(n.start)} to ${clock(n.end)}</h3>
    <div><span class="num" style="font-size:52px;line-height:1">${hm(n.asleep)}</span> <span class="meta">asleep · ${Math.round(n.perf * 100)}% of ${hm(n.need)} need</span></div></div>
  <div class="card"><h3>Stages (estimate)</h3>${lanes}</div>
  <div class="list">${[['Deep', n.counts.deep], ['REM', n.counts.rem], ['Light', n.counts.light], ['Awake in bed', n.counts.awake]].map(([a, m]) => `<div class="row"><span>${a}</span><span><b class="num">${hm(m)}</b> <span class="meta">${a.startsWith('Awake') ? '' : Math.round(m / n.asleep * 100) + '%'}</span></span></div>`).join('')}</div>
  <div class="meta">Stages come from movement and heart rate only, so treat them as a rough guide.</div>`;
}
function strainView(I) {
  const z = I.str.zones, zmax = Math.max(1, ...z), mh = maxHr();
  return `<div class="card" style="background:#24140f"><h3 style="color:var(--coral2)">Day strain</h3>
    <div><span class="num" style="font-size:52px;line-height:1">${I.str.strain.toFixed(1)}</span> <span class="meta">of 21 · max HR ${mh}</span></div></div>
  <div class="card"><h3>Heart-rate zones</h3>${z.map((m, i) => `<div class="zone"><span>Z${i + 1} · ${50 + i * 10}%+</span><div><i style="width:${Math.round(m / zmax * 100)}%"></i></div><b>${m} min</b></div>`).join('')}</div>
  <div class="sec">Activities<small>${I.acts.length}</small></div>
  ${I.acts.length ? I.acts.map(actRow).join('') : '<div class="empty">No activities on this day.</div>'}`;
}
function trendsView() {
  const last = st.nights.slice(-14);
  if (!last.length) return '<div class="card empty">Trends appear after the first nights are synced.</div>';
  const pick = { rec: ['Recovery', (n, i) => S.recovery(n, st.nights.slice(0, st.nights.indexOf(n))).score], hrv: ['HRV', (n) => n.hrv], rhr: ['RHR', (n) => n.rhr], sleep: ['Sleep', (n) => +(n.asleep / 60).toFixed(1)] };
  const vals = last.map(pick[st.metric][1]), ok = vals.filter((v) => v != null);
  const lo = Math.min(...ok), hi = Math.max(...ok);
  const color = (v) => st.metric === 'rec' ? recColor(v) : { hrv: 'var(--blue)', rhr: 'var(--coral)', sleep: 'var(--violet)' }[st.metric];
  return `<div class="pills">${Object.entries(pick).map(([k, [l]]) => `<button class="pill" data-metric="${k}" aria-pressed="${st.metric === k}">${l}</button>`).join('')}</div>
  <div class="card"><h3>Last ${last.length} nights${ok.length ? ' · average ' + (ok.reduce((a, b) => a + b, 0) / ok.length).toFixed(st.metric === 'sleep' ? 1 : 0) : ''}</h3>
    <div class="bars">${vals.map((v) => `<div>${v ?? '–'}<i style="height:${v == null ? 2 : Math.round(20 + (hi > lo ? (v - lo) / (hi - lo) : 0.5) * 70)}%;background:${v == null ? '#3a414a' : color(v)}"></i></div>`).join('')}</div>
    <div class="days">${last.map((n) => `<span>${+n.day.slice(8)}</span>`).join('')}</div></div>`;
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
  $('tabs').innerHTML = TABS.map(([k, l, p]) => `<button data-tab="${k}" ${st.tab === k ? 'aria-current="page"' : ''}><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${p}"/></svg>${l}</button>`).join('');
  $('dayLabel').textContent = st.off === 0 ? 'TODAY' : st.off === 1 ? 'YESTERDAY' : (() => { const d = new Date(); d.setDate(d.getDate() - st.off); return d.toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase(); })();
  $('next').disabled = st.off === 0;
  if (st.loading) { $('view').innerHTML = '<div class="empty" style="text-align:center;padding-top:40px">Loading your data…</div>'; return; }
  const I = dayInfo(); st.I = I;
  $('view').innerHTML = { home, sleep: sleepView, strain: strainView, trends: trendsView, journal: journalView }[st.tab](I);
  $('view').toggleAttribute('data-trends', st.tab === 'trends');
  tick();
}

// ── Events ─────────────────────────────────────────────────────────────────
$('prev').onclick = () => { st.off++; render(); };
$('next').onclick = () => { st.off = Math.max(0, st.off - 1); render(); };
$('tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) { st.tab = b.dataset.tab; render(); $('view').scrollTop = 0; } };
$('view').onclick = (e) => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.dataset.ring) { st.ring = t.dataset.ring; render(); }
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
  const a = st.tagging, d = document.createElement('dialog');
  d.innerHTML = `<h2 style="margin:0 0 12px;font-family:'Space Grotesk',sans-serif">What was this?</h2><div class="meta" style="margin-bottom:12px">${clock(a.start)} · ${Math.round((a.end - a.start) / 60)} min</div>
    <div class="sports">${SPORTS.map(([k, l]) => `<button data-tag="${k}" aria-label="${l}">${icon(k)}<span>${l.slice(0, 6)}</span></button>`).join('')}</div>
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
render(); syncButton();
loadAll().catch((e) => { st.loading = false; setStatus(`Could not read stored data: ${e.message}`); render(); });
