// scores.js — first-version scores computed in the browser from stored strap records.
// Every number here is our own estimate, not Whoop's. Tune the constants below.
// AGPL-3.0, like the rest of this repository.

export const MODEL = { recovery: 'v0.1', strain: 'v0.1', sleep: 'v0.1' };
export const STILL = 0.012;       // mean |Δgravity| per second (g) below which a minute counts as still
export const MIN_SLEEP_MIN = 120; // shortest sleep period we report
export const SLEEP_NEED_MIN = 450;// 7:30 baseline need
export const STRAIN_K = 160;      // TRIMP that maps to strain ≈ 13

const DAY = 86400;
export const dayKey = (sec) => { const d = new Date(sec * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const pct = (arr, p) => { if (!arr.length) return NaN; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;

// Collect 1-per-second records into minutes: { t, hr, rr:[], motion, n }.
export class MinuteBuilder {
  constructor() { this.m = new Map(); }
  add(r) {
    const t = Math.floor(r.time / 60) * 60;
    let e = this.m.get(t);
    if (!e) { e = { t, hrSum: 0, n: 0, rr: [], g: [] }; this.m.set(t, e); }
    e.hrSum += r.hr; e.n++;
    if (r.rr?.length) e.rr.push(...r.rr);
    if (r.gravity) e.g.push([r.time, r.gravity]);
  }
  finish() {
    const out = [];
    for (const e of this.m.values()) {
      e.g.sort((a, b) => a[0] - b[0]);
      let d = 0;
      for (let i = 1; i < e.g.length; i++) {
        const a = e.g[i - 1][1], b = e.g[i][1];
        d += Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
      }
      out.push({ t: e.t, hr: e.hrSum / e.n, rr: e.rr, motion: e.g.length > 1 ? d / (e.g.length - 1) : 0, n: e.n });
    }
    return out.sort((a, b) => a.t - b.t);
  }
}

function rmssd(rrLists) {
  const d2 = [];
  for (const rr of rrLists) for (let i = 1; i < rr.length; i++) {
    const d = rr[i] - rr[i - 1];
    if (Math.abs(d) < 0.2 * rr[i - 1]) d2.push(d * d);
  }
  return d2.length >= 30 ? Math.sqrt(mean(d2)) : NaN;
}

// Main sleep periods: runs of still, low-HR minutes, tolerating short wake-ups and data gaps.
export function findSleeps(minutes) {
  if (!minutes.length) return [];
  const hrLow = pct(minutes.map((m) => m.hr), 0.3) + 15;
  const still = (m) => m.motion < STILL && m.hr < hrLow;
  const periods = [];
  let cur = null, lastStill = null;
  for (const m of minutes) {
    if (still(m)) {
      if (cur && m.t - lastStill.t <= 20 * 60) cur.mins.push(m);
      else { if (cur) periods.push(cur); cur = { mins: [m] }; }
      lastStill = m;
    } else if (cur && m.t - lastStill.t <= 20 * 60) cur.mins.push(m);
  }
  if (cur) periods.push(cur);
  return periods.map((p) => {
    // trim trailing wake minutes
    while (p.mins.length && !still(p.mins[p.mins.length - 1])) p.mins.pop();
    return p;
  }).filter((p) => p.mins.length && p.mins[p.mins.length - 1].t - p.mins[0].t >= MIN_SLEEP_MIN * 60)
    .map((p) => analyseSleep(p.mins, still));
}

function analyseSleep(mins, still) {
  const start = mins[0].t, end = mins[mins.length - 1].t + 60;
  const sl = mins.filter(still);
  const hrs = sl.map((m) => m.hr);
  const p25 = pct(hrs, 0.25), p65 = pct(hrs, 0.65);
  const third = start + (end - start) / 3;
  const stages = []; // [stage, startSec, endSec]
  const counts = { awake: 0, light: 0, deep: 0, rem: 0 };
  let t = start;
  const byT = new Map(mins.map((m) => [m.t, m]));
  for (; t < end; t += 60) {
    const m = byT.get(t);
    let s = 'awake';
    if (m && still(m)) s = m.hr <= p25 && m.motion < STILL / 2 ? 'deep' : m.hr >= p65 && t > third ? 'rem' : 'light';
    counts[s]++;
    const last = stages[stages.length - 1];
    if (last && last[0] === s) last[2] = t + 60; else stages.push([s, t, t + 60]);
  }
  const deepRR = sl.filter((m) => m.hr <= p25).map((m) => m.rr);
  let hrv = rmssd(deepRR);
  if (!Number.isFinite(hrv)) hrv = rmssd(sl.map((m) => m.rr));
  let rhr = Infinity;
  for (let i = 0; i + 5 <= sl.length; i++) rhr = Math.min(rhr, mean(sl.slice(i, i + 5).map((m) => m.hr)));
  const asleep = counts.light + counts.deep + counts.rem;
  return { start, end, day: dayKey(end), asleep, inBed: Math.round((end - start) / 60), counts, stages,
    hrv: Number.isFinite(hrv) ? Math.round(hrv) : null, rhr: Number.isFinite(rhr) ? Math.round(rhr) : null,
    perf: Math.min(1, asleep / SLEEP_NEED_MIN), need: SLEEP_NEED_MIN };
}

// One sleep per morning: the longest period that ends on that day.
export function nights(sleeps) {
  const by = new Map();
  for (const s of sleeps) { const b = by.get(s.day); if (!b || s.asleep > b.asleep) by.set(s.day, s); }
  return [...by.values()].sort((a, b) => a.end - b.end);
}

// Recovery 1–99 against the person's own baseline. Needs 4 earlier nights.
export function recovery(night, earlier) {
  const base = earlier.filter((n) => n.hrv && n.rhr).slice(-30);
  if (!night?.hrv || !night?.rhr || base.length < 4) return { score: null, calibrating: base.length };
  const h = base.map((n) => n.hrv), r = base.map((n) => n.rhr);
  const sd = (a) => Math.sqrt(mean(a.map((x) => (x - mean(a)) ** 2)));
  const zH = (night.hrv - mean(h)) / Math.max(sd(h), 0.08 * mean(h));
  const zR = (night.rhr - mean(r)) / Math.max(sd(r), 2);
  const score = Math.round(Math.max(1, Math.min(99, 55 + 18 * zH - 12 * zR + 40 * (night.perf - 0.85))));
  return { score, hrvAvg: Math.round(mean(h)), rhrAvg: Math.round(mean(r)), calibrating: 0 };
}

export const maxHrFor = (age) => Math.round(208 - 0.7 * age);

// Strain 0–21 from heart-rate reserve (Banister TRIMP), counting minutes above 30% reserve.
export function strain(minutes, rhr, maxHr) {
  let trimp = 0;
  const zones = [0, 0, 0, 0, 0];
  for (const m of minutes) {
    const hrr = (m.hr - rhr) / (maxHr - rhr);
    const pm = m.hr / maxHr;
    if (pm >= 0.5) zones[Math.min(4, Math.floor((pm - 0.5) * 10))]++;
    if (hrr >= 0.3) trimp += (m.n / 60) * hrr * 0.64 * Math.exp(1.92 * Math.min(1, hrr));
  }
  return { strain: Math.round(21 * (1 - Math.exp(-trimp / STRAIN_K)) * 10) / 10, trimp, zones };
}

// Workouts: ≥10 min above 40% heart-rate reserve, gaps up to 3 min allowed.
export function detectActivities(minutes, rhr, maxHr) {
  const hot = (m) => (m.hr - rhr) / (maxHr - rhr) >= 0.4;
  const out = [];
  let cur = null;
  for (const m of minutes) {
    if (hot(m)) {
      if (cur && m.t - cur.last <= 180) { cur.mins.push(m); cur.last = m.t; }
      else { if (cur) out.push(cur); cur = { mins: [m], last: m.t }; }
    }
  }
  if (cur) out.push(cur);
  return out.filter((a) => a.mins.length >= 10).map((a) => {
    const s = strain(a.mins, rhr, maxHr);
    return { start: a.mins[0].t, end: a.last + 60, avgHr: Math.round(mean(a.mins.map((m) => m.hr))),
      maxHr: Math.round(Math.max(...a.mins.map((m) => m.hr))), strain: s.strain };
  });
}

export function dayMinutes(minutes, day) {
  const [y, mo, d] = day.split('-').map(Number);
  const s = new Date(y, mo - 1, d).getTime() / 1000;
  return minutes.filter((m) => m.t >= s && m.t < s + DAY);
}
