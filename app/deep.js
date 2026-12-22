// Deep dive: one metric's history as a graph, with 7 / 30 / 90 day / all ranges.
// Night metrics come from the computed nights; day metrics are recomputed per calendar day
// from the minute data and cached until the data changes. Days without data are gaps, never zeros.
import * as S from './scores.js';
import { svg } from './icons.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const hm = (min) => `${Math.floor(min / 60)}:${String(Math.round(min % 60)).padStart(2, '0')}`;
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const recColor = (v) => v == null ? '#3a3a40' : v >= 67 ? 'var(--good)' : v >= 34 ? 'var(--mid)' : 'var(--low)';
const DAY = 86400;

// kind: 'night' = value per night (keyed by wake-up day), 'day' = value per calendar day.
// better: +1 higher is better, -1 lower is better, 0 neutral. bars: daily totals drawn as bars.
export const METRICS = {
  rec:    { label: 'Recovery', unit: '%', kind: 'night', color: 'var(--good)', line: '#6b6b73', better: 1, dec: 0, need: 'Needs 4 earlier nights with HRV and resting HR.',
            about: 'How ready your body is, from last night\'s HRV, resting heart rate, breathing rate and sleep compared with your own last 30 nights.' },
  hrv:    { label: 'HRV', unit: 'ms', kind: 'night', color: 'var(--blue)', better: 1, dec: 0, need: 'Needs a night with clean, still heartbeats.',
            about: 'Heart-rate variability (RMSSD) in your last stretch of deep, still sleep. Higher than your usual usually means better recovered.' },
  rhr:    { label: 'Resting HR', unit: 'bpm', kind: 'night', color: 'var(--coral2)', better: -1, dec: 0, need: 'Needs a night of sleep.',
            about: 'Your lowest steady heart rate during sleep. A rise of 5 or more over your usual often comes with stress, alcohol or illness.' },
  resp:   { label: 'Respiratory rate', unit: '/min', kind: 'night', color: 'var(--blue)', better: 0, dec: 1, need: 'Needs still sleep with clean heartbeats.',
            about: 'Breaths per minute during sleep, read from the rhythm of your heartbeats. Usually very stable; a jump of 1 or more is worth noticing.' },
  sleep:  { label: 'Hours asleep', unit: 'h', kind: 'night', color: 'var(--violet)', better: 1, dec: 2, bars: true, fmt: (v) => hm(v * 60), need: 'Needs a night of sleep.',
            about: 'Time actually asleep, without time awake in bed.' },
  perf:   { label: 'Sleep performance', unit: '%', kind: 'night', color: 'var(--violet)', better: 1, dec: 0, need: 'Needs a night of sleep.',
            about: 'Hours asleep compared with what you needed that night (7:30 base, plus extra after high strain or sleep debt).' },
  eff:    { label: 'Sleep efficiency', unit: '%', kind: 'night', color: 'var(--violet)', better: 1, dec: 0, need: 'Needs a night of sleep.',
            about: 'Share of time in bed that you were asleep.' },
  cons:   { label: 'Sleep consistency', unit: '%', kind: 'night', color: 'var(--violet)', better: 1, dec: 0, need: 'Needs 2 earlier nights.',
            about: 'How close your bed and wake times were to the previous 4 nights.' },
  deep:   { label: 'Deep sleep', unit: 'h', kind: 'night', color: '#4b3cc4', better: 1, dec: 2, bars: true, fmt: (v) => hm(v * 60), need: 'Needs a night of sleep.',
            about: 'Estimated from movement and heart rate only, so treat it as a rough guide.' },
  rem:    { label: 'REM sleep', unit: 'h', kind: 'night', color: '#b3a9ff', better: 1, dec: 2, bars: true, fmt: (v) => hm(v * 60), need: 'Needs a night of sleep.',
            about: 'Estimated from movement and heart rate only, so treat it as a rough guide.' },
  debt:   { label: 'Sleep debt', unit: 'h', kind: 'night', color: 'var(--violet)', better: -1, dec: 2, fmt: (v) => hm(v * 60), need: 'Needs a night of sleep.',
            about: 'Sleep missed against your need over the last 7 nights.' },
  strain: { label: 'Strain', unit: 'of 21', kind: 'day', color: 'var(--coral)', better: 0, dec: 1, bars: true, need: 'Needs a day of heart-rate data.',
            about: 'Cardio load of the whole day, 0 to 21, from time above 30% of your heart-rate reserve.' },
  cal:    { label: 'Calories', unit: 'kcal', kind: 'day', color: 'var(--coral2)', better: 0, dec: 0, bars: true, need: 'Add weight, height and sex in Settings.',
            about: 'Resting burn from your body data plus heart-rate based burn during activity. Days not fully worn count resting burn for the gaps.' },
  stress: { label: 'Stress', unit: 'of 3', kind: 'day', color: 'var(--mid)', better: -1, dec: 1, need: 'Needs 2 h of still, awake time first.',
            about: 'Average stress level while still and awake, from heart rate above your calm baseline. Movement and sleep are left out.' },
  maxhr:  { label: 'Max HR', unit: 'bpm', kind: 'day', color: 'var(--coral)', better: 0, dec: 0, need: 'Needs a day of heart-rate data.',
            about: 'Highest one-minute heart rate of the day.' },
  vo2:    { label: 'VO2 max', unit: 'ml/kg/min', kind: 'night', color: 'var(--good)', better: 1, dec: 1, need: 'Needs 3 nights.',
            about: 'Estimate from max HR and resting HR over the last 7 nights (Uth method), ±5. It moves slowly; look at months, not days.' },
};
// Deep and REM stay defined but are not offered: the stage estimate is unreliable (review 2026-12-22).
export const ORDER = ['rec', 'strain', 'sleep', 'hrv', 'rhr', 'resp', 'perf', 'eff', 'cons', 'debt', 'cal', 'stress', 'maxhr', 'vo2'];

// ── Values ────────────────────────────────────────────────────────────────
let memo = { sig: null, v: {} }, byDay = null;
function sig(ctx) { const s = ctx.st; return `${s.records}|${s.minutes.length}|${s.nights.length}|${ctx.maxHr()}|${JSON.stringify(ctx.profile())}`; }
function minutesOf(ctx, day) {
  if (!byDay) {
    byDay = new Map();
    for (const m of ctx.st.minutes) { const k = S.dayKey(m.t); (byDay.get(k) || byDay.set(k, []).get(k)).push(m); }
  }
  return byDay.get(day) || [];
}
const dayStart = (day) => { const [y, mo, d] = day.split('-').map(Number); return new Date(y, mo - 1, d).getTime() / 1000; };

export function value(ctx, key, day) {
  const sg = sig(ctx);
  if (memo.sig !== sg) { memo = { sig: sg, v: {} }; byDay = null; }
  const id = key + day;
  if (id in memo.v) return memo.v[id];
  return (memo.v[id] = compute(ctx, key, day));
}
function compute(ctx, key, day) {
  const st = ctx.st, nights = st.nights, i = nights.findIndex((n) => n.day === day), n = i >= 0 ? nights[i] : null;
  const r1 = (x, d) => x == null || Number.isNaN(x) ? null : Math.round(x * 10 ** d) / 10 ** d;
  switch (key) {
    case 'rec': return n ? S.recovery(n, nights.slice(0, i)).score ?? null : null;
    case 'hrv': return n?.hrv || null;
    case 'rhr': return n?.rhr || null;
    case 'resp': return n?.resp || null;
    case 'sleep': return n ? r1(n.asleep / 60, 2) : null;
    case 'perf': return n ? Math.round(n.perf * 100) : null;
    case 'eff': return n?.efficiency != null ? Math.round(n.efficiency * 100) : null;
    case 'cons': return n?.consistency ?? null;
    case 'deep': return n?.counts ? r1(n.counts.deep / 60, 2) : null;
    case 'rem': return n?.counts ? r1(n.counts.rem / 60, 2) : null;
    case 'debt': return n?.debt != null ? r1(n.debt / 60, 2) : null;
    case 'vo2': { const upto = nights.filter((x) => x.day <= day); return upto.length && upto[upto.length - 1].day >= shift(day, -3) ? S.vo2max(upto, ctx.maxHr()) : null; }
  }
  const mins = minutesOf(ctx, day);
  if (mins.length < 60) return null; // under an hour worn: no honest day value
  const rhrs = nights.filter((x) => x.rhr && x.day <= day).slice(-7).map((x) => x.rhr).sort((a, b) => a - b);
  const rhr = n?.rhr || (rhrs.length ? rhrs[rhrs.length >> 1] : 60);
  switch (key) {
    case 'strain': return S.strain(mins, rhr, ctx.maxHr()).strain;
    case 'maxhr': return Math.round(Math.max(...mins.map((m) => m.hr)));
    case 'cal': { const s0 = dayStart(day); const c = S.calories(mins, ctx.profile(), rhr, ctx.maxHr(), nights.filter((x) => x.end > s0 - DAY && x.start < s0 + 2 * DAY), Math.min(Date.now() / 1000, s0 + DAY)); return c ? c.total : null; }
    case 'stress': {
      const s0 = dayStart(day), win = st.minutes.filter((m) => m.t > s0 - 15 * DAY && m.t < s0 + DAY);
      const r = S.stressDay(win, mins, nights.filter((x) => x.end > s0 - 16 * DAY && x.start < s0 + 2 * DAY));
      return r?.avg ?? null;
    }
  }
  return null;
}
function shift(day, d) { const t = new Date(dayStart(day) * 1000); t.setDate(t.getDate() + d); return S.dayKey(t.getTime() / 1000); }

// ── Sheet ─────────────────────────────────────────────────────────────────
const RANGES = [[7, '7D'], [30, '30D'], [90, '90D'], [0, 'All']];
let cur = null;

export function openDeep(key, ctx) {
  let d = document.getElementById('deep');
  if (!d) {
    d = document.createElement('dialog'); d.id = 'deep'; d.className = 'sheet deep';
    document.body.append(d);
    d.addEventListener('click', (e) => {
      if (e.target === d) return d.close();
      const b = e.target.closest('button'); if (!b) return;
      if (b.dataset.range) { cur.range = +b.dataset.range; draw(); }
      else if (b.dataset.dd) { cur.key = b.dataset.dd; cur.pick = null; draw(); d.scrollTop = 0; }
      else if (b.id === 'ddClose') d.close();
    });
    const pick = (e) => {
      const g = e.target.closest('.ddchart svg'); if (!g || !cur?.days) return;
      const r = g.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * W;
      const n = cur.days.length, idx = Math.max(0, Math.min(n - 1, Math.round((x - PL) / (W - PL - PR) * (n - 1))));
      if (cur.pick !== idx) { cur.pick = idx; draw(true); }
    };
    d.addEventListener('pointerdown', pick); d.addEventListener('pointermove', (e) => { if (e.buttons || e.pointerType === 'mouse') pick(e); });
  }
  cur = { key, ctx, range: cur?.range ?? 30, pick: null };
  draw();
  if (!d.open) d.showModal();
}

const W = 340, H = 170, PL = 6, PR = 34, PT = 12, PB = 22;
function draw(onlyChart) {
  const { key, ctx, range } = cur, M = METRICS[key], st = ctx.st;
  const endDay = ctx.day();
  const first = [st.nights[0]?.day, st.minutes[0] && S.dayKey(st.minutes[0].t)].filter(Boolean).sort()[0] || endDay;
  const total = Math.max(1, Math.round((dayStart(endDay) - dayStart(first)) / DAY) + 1);
  const len = range || Math.max(7, total);
  const days = Array.from({ length: len }, (_, i) => shift(endDay, i - len + 1));
  const vals = days.map((dy) => value(ctx, key, dy));
  cur.days = days; cur.vals = vals;
  const ok = vals.filter((v) => v != null);
  const prevVals = range ? days.map((dy) => value(ctx, key, shift(dy, -len))).filter((v) => v != null) : [];
  const fmt = (v) => v == null ? '–' : M.fmt ? M.fmt(v) : v.toLocaleString(undefined, { maximumFractionDigits: M.dec, minimumFractionDigits: key === 'resp' || key === 'stress' || key === 'strain' || key === 'vo2' ? M.dec : 0 });
  const pi = cur.pick ?? (vals[len - 1] != null ? len - 1 : vals.map((v, i) => v != null ? i : -1).filter((i) => i >= 0).pop() ?? len - 1);
  const pDate = new Date(dayStart(days[pi]) * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
  const colorOf = (v) => key === 'rec' ? recColor(v) : M.color;
  const head = `<div class="ddhead"><span class="num" style="color:${vals[pi] != null ? colorOf(vals[pi]) : 'var(--ink3)'}">${esc(fmt(vals[pi]))}</span><span class="meta">${esc(M.unit === 'h' ? 'h:mm' : M.unit)} · ${esc(pDate)}${M.kind === 'night' ? ' (night before)' : ''}</span></div>`;
  const chart = `<div class="ddchart">${chartSvg(vals, days, M, colorOf, pi, ok, fmt)}</div>`;
  if (onlyChart) { document.querySelector('#deep .ddtop').innerHTML = head + chart; return; }

  const need = Math.max(0, (key === 'rec' ? 5 : 2) - ok.length);
  let note = '';
  if (!ok.length) note = `<div class="ddnote">No ${esc(M.label.toLowerCase())} in this range yet. ${esc(M.need)}</div>`;
  else if (ok.length < 4) note = `<div class="ddnote">${ok.length} ${M.kind === 'night' ? 'night' : 'day'}${ok.length > 1 ? 's' : ''} so far. ${ok.length < 2 ? 'The line appears from 2, your' : 'Your'} usual range shows from 4.</div>`;
  const avg = ok.length ? mean(ok) : null, pavg = prevVals.length >= 3 && ok.length >= 3 ? mean(prevVals) : null;
  const ch = pavg != null ? avg - pavg : null;
  const chColor = ch == null || !M.better || Math.abs(ch) < 1e-9 ? 'var(--ink2)' : (ch > 0) === (M.better > 0) ? 'var(--good)' : 'var(--low)';
  const stat = (l, v, c) => `<div><span class="tl">${l}</span><b class="num"${c ? ` style="color:${c}"` : ''}>${v}</b></div>`;
  const stats = `<div class="ddstats">${stat('Average', esc(fmt(avg == null ? null : +avg.toFixed(M.dec))))}${stat('Low', esc(fmt(ok.length ? Math.min(...ok) : null)))}${stat('High', esc(fmt(ok.length ? Math.max(...ok) : null)))}${stat(range ? `vs prior ${len}d` : 'Days with data', range ? (ch == null ? '–' : `${ch > 0 ? '+' : ch < 0 ? '−' : ''}${esc(M.fmt ? M.fmt(Math.abs(ch)) : Math.abs(ch).toFixed(M.dec))}`) : `${ok.length}`, chColor)}</div>`;
  const list = ok.length ? `<div class="sec">Daily values<small>${ok.length} of ${len} days</small></div><div class="list">${days.map((dy, i) => [dy, vals[i]]).filter(([, v]) => v != null).reverse().slice(0, 30).map(([dy, v]) => `<div class="row"><span>${new Date(dayStart(dy) * 1000).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}</span><b class="num" style="color:${key === 'rec' ? recColor(v) : 'inherit'}">${esc(fmt(v))}</b></div>`).join('')}</div>` : '';
  const others = ORDER.filter((k) => k !== key).map((k) => `<button class="pill" data-dd="${k}">${esc(METRICS[k].label)}</button>`).join('');
  document.getElementById('deep').innerHTML = `<div class="grab"></div>
    <div class="ddbar"><h2>${esc(M.label)}</h2><button id="ddClose" class="avatar" aria-label="Close">${svg('close', 20, 2)}</button></div>
    <div class="pills ddrange">${RANGES.map(([n, l]) => `<button class="pill" data-range="${n}" aria-pressed="${range === n}">${l}</button>`).join('')}</div>
    <div class="ddtop">${head}${chart}</div>${note}${stats}
    <div class="meta" style="margin:10px 2px 0">${esc(M.about)}</div>${list}
    <div class="sec">Other metrics</div><div class="pills">${others}</div>`;
}

function chartSvg(vals, days, M, colorOf, pi, ok, fmt) {
  const n = vals.length, cw = W - PL - PR, chh = H - PT - PB;
  let lo = ok.length ? Math.min(...ok) : 0, hi = ok.length ? Math.max(...ok) : 1;
  if (M.bars) lo = 0;
  if (hi - lo < 1e-9) { const p = Math.max(1, Math.abs(hi) * 0.1); lo -= p; hi += p; }
  const pad = (hi - lo) * 0.12; if (!M.bars) lo -= pad; hi += pad;
  const X = (i) => PL + (n === 1 ? cw / 2 : i / (n - 1) * cw), Y = (v) => PT + (1 - (v - lo) / (hi - lo)) * chh;
  let g = '';
  // usual range: mean ± 1 SD once there are 4 values
  if (ok.length >= 4 && !M.bars) { const m = mean(ok), s = sd(ok); g += `<rect x="${PL}" width="${cw}" y="${Y(Math.min(hi, m + s)).toFixed(1)}" height="${Math.max(0, Y(Math.max(lo, m - s)) - Y(Math.min(hi, m + s))).toFixed(1)}" fill="#fff" opacity=".05"/><line x1="${PL}" x2="${PL + cw}" y1="${Y(m).toFixed(1)}" y2="${Y(m).toFixed(1)}" stroke="#fff" stroke-opacity=".18" stroke-dasharray="3 4"/>`; }
  // gridlines + right axis labels
  for (const f of [0, 0.5, 1]) { const v = lo + (hi - lo) * f, y = Y(v); g += `<line x1="${PL}" x2="${PL + cw}" y1="${y.toFixed(1)}" y2="${y.toFixed(1)}" stroke="#fff" stroke-opacity=".07"/><text x="${W - 2}" y="${(y + 3.5).toFixed(1)}" text-anchor="end">${esc(fmt(+v.toFixed(M.dec)))}</text>`; }
  // x labels: first, middle, last
  const lab = (i) => { const d = new Date(days[i].replace(/-/g, '/')); return n <= 7 ? d.toLocaleDateString([], { weekday: 'narrow' }) : d.toLocaleDateString([], { day: 'numeric', month: 'short' }); };
  const xs = n <= 7 ? [...Array(n).keys()] : [0, n >> 1, n - 1];
  g += xs.map((i) => `<text x="${X(i).toFixed(1)}" y="${H - 6}" text-anchor="${n > 7 && i === 0 ? 'start' : n > 7 && i === n - 1 ? 'end' : 'middle'}">${esc(lab(i))}</text>`).join('');
  // selected day marker
  g += `<line x1="${X(pi).toFixed(1)}" x2="${X(pi).toFixed(1)}" y1="${PT}" y2="${PT + chh}" stroke="#fff" stroke-opacity=".25"/>`;
  if (M.bars) {
    const bw = Math.max(1.5, Math.min(18, cw / n * 0.6));
    g += vals.map((v, i) => v == null ? `<rect x="${(X(i) - bw / 2).toFixed(1)}" y="${(PT + chh - 2).toFixed(1)}" width="${bw.toFixed(1)}" height="2" fill="#2a2a30"/>` : `<rect x="${(X(i) - bw / 2).toFixed(1)}" y="${Y(v).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, PT + chh - Y(v)).toFixed(1)}" rx="${Math.min(3, bw / 3).toFixed(1)}" fill="${colorOf(v)}" opacity="${i === pi ? 1 : .55}"/>`).join('');
  } else {
    let seg = [], path = '';
    const flush = () => { if (seg.length > 1) path += `<polyline points="${seg.join(' ')}" fill="none" stroke="${M.line || M.color}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>`; seg = []; };
    vals.forEach((v, i) => { if (v == null) flush(); else seg.push(`${X(i).toFixed(1)},${Y(v).toFixed(1)}`); }); flush();
    g += path + vals.map((v, i) => v == null ? '' : `<circle cx="${X(i).toFixed(1)}" cy="${Y(v).toFixed(1)}" r="${i === pi ? 5 : n > 45 ? 1.8 : 3}" fill="${colorOf(v)}"${i === pi ? ' stroke="#000" stroke-width="2"' : ''}/>`).join('');
  }
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(M.label)} over ${n} days">${g}</svg>`;
}
