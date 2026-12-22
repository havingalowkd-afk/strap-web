// scores.js — first-version scores computed in the browser from stored strap records.
// Every number here is our own estimate, not Whoop's. Tune the constants below.
// AGPL-3.0, like the rest of this repository.

export const MODEL = { recovery: 'v0.2', strain: 'v0.2', sleep: 'v0.2', resp: 'v0.1', vo2: 'v0.1', calories: 'v0.1', stress: 'v0.1' };
export const STILL = 0.012;       // mean |Δgravity| per second (g) below which a minute counts as still
export const MIN_SLEEP_MIN = 120; // shortest sleep period we report
export const SLEEP_NEED_MIN = 450;// 7:30 baseline need
export const STRAIN_K = 160;      // TRIMP that maps to strain ≈ 13

const DAY = 86400;
export const dayKey = (sec) => { const d = new Date(sec * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const pct = (arr, p) => { if (!arr.length) return NaN; const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
const sdev = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((x) => (x - m) ** 2))); };
const median = (a) => pct(a, 0.5);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));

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

// Respiratory rate from respiratory sinus arrhythmia (method as in Natarajan et al. 2021):
// per 5-minute block of still sleep, build the RR tachogram, resample at 2 Hz and take its spectrum;
// average the spectra over the night, then take the peak between 10 and 26 breaths/min if it stands
// at least 2.5× above the median background. Returns breaths/min or null.
const DF = 0.01, FREQS = []; for (let i = 5; i <= 60; i++) FREQS.push(i * DF);
const TRIG = new Map(); // cos/sin tables per sample count, so a night of blocks costs well under a second
function trig(n, fs) {
  if (!TRIG.has(n)) TRIG.set(n, FREQS.map((f) => { const c = new Float64Array(n), s = new Float64Array(n); for (let i = 0; i < n; i++) { const a = 2 * Math.PI * f * i / fs; c[i] = Math.cos(a); s[i] = Math.sin(a); } return [c, s]; }));
  return TRIG.get(n);
}
export function respSpectrum(rr) {
  const beats = [];
  for (let i = 0; i < rr.length; i++) if (i === 0 || Math.abs(rr[i] - rr[i - 1]) < 0.2 * rr[i - 1]) beats.push(rr[i]);
  const total = beats.reduce((a, b) => a + b, 0) / 1000;
  if (beats.length < 150 || total < 200) return null;
  const t = [], v = [];
  let acc = 0;
  for (const b of beats) { acc += b / 1000; t.push(acc); v.push(b); }
  const fs = 2, n = Math.min(600, Math.floor((t[t.length - 1] - t[0]) * fs));
  const x = new Float64Array(n);
  for (let i = 0, j = 0; i < n; i++) {
    const ti = t[0] + i / fs;
    while (j < t.length - 2 && t[j + 1] < ti) j++;
    x[i] = v[j] + (ti - t[j]) / (t[j + 1] - t[j]) * (v[j + 1] - v[j]);
  }
  const m = mean(x); // remove mean and linear drift, then Hann window
  let sxy = 0, sxx = 0;
  for (let i = 0; i < n; i++) { sxy += (i - n / 2) * (x[i] - m); sxx += (i - n / 2) ** 2; }
  const slope = sxy / sxx;
  for (let i = 0; i < n; i++) x[i] = (x[i] - m - slope * (i - n / 2)) * (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1)));
  const p = trig(n, fs).map(([c, s]) => {
    let re = 0, im = 0;
    for (let i = 0; i < n; i++) { re += x[i] * c[i]; im += x[i] * s[i]; }
    return re * re + im * im;
  });
  const tot = p.reduce((a, b) => a + b, 0);
  return tot > 0 ? p.map((y) => y / tot) : null;
}
export function respFromSpectra(spectra) {
  if (spectra.length < 6) return null;
  const avg = FREQS.map((_, i) => mean(spectra.map((s) => s[i])));
  let best = -1;
  FREQS.forEach((f, i) => { if (f >= 10 / 60 && f <= 26 / 60 && (best < 0 || avg[i] > avg[best])) best = i; });
  const noise = median(avg);
  if (!(noise > 0) || avg[best] / noise < 2.5) return null;
  // refine between bins with a parabola through the peak and its neighbours
  const [a, b, c] = [avg[best - 1], avg[best], avg[best + 1]];
  const off = a != null && c != null && a - 2 * b + c !== 0 ? 0.5 * (a - c) / (a - 2 * b + c) : 0;
  return Math.round((FREQS[best] + off * DF) * 600) / 10;
}
function respRate(sleepMins) {
  const blocks = new Map();
  for (const m of sleepMins) {
    const k = Math.floor(m.t / 300);
    if (!blocks.has(k)) blocks.set(k, []);
    blocks.get(k).push(m);
  }
  const spectra = [];
  for (const ms of blocks.values()) {
    if (ms.length < 4) continue;
    const sp = respSpectrum(ms.sort((a, b) => a.t - b.t).flatMap((m) => m.rr));
    if (sp) spectra.push(sp);
  }
  return respFromSpectra(spectra);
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
  const inBed = Math.round((end - start) / 60);
  return { start, end, day: dayKey(end), asleep, inBed, counts, stages,
    hrv: Number.isFinite(hrv) ? Math.round(hrv) : null, rhr: Number.isFinite(rhr) ? Math.round(rhr) : null,
    resp: respRate(sl), efficiency: asleep / inBed,
    wakeups: stages.filter((x) => x[0] === 'awake' && x[2] - x[1] >= 120).length,
    perf: Math.min(1, asleep / SLEEP_NEED_MIN), sufficiency: Math.min(1, asleep / SLEEP_NEED_MIN), need: SLEEP_NEED_MIN };
}

// One sleep per morning: the longest period that ends on that day.
export function nights(sleeps) {
  const by = new Map();
  for (const s of sleeps) { const b = by.get(s.day); if (!b || s.asleep > b.asleep) by.set(s.day, s); }
  return [...by.values()].sort((a, b) => a.end - b.end);
}

// Recovery 1–99 against the person's own baseline. Needs 4 earlier nights.
// v0.2: HRV up, resting HR down, respiratory rate down (when both night and baseline have it), sleep score.
export function recovery(night, earlier) {
  const base = earlier.filter((n) => n.hrv && n.rhr).slice(-30);
  if (!night?.hrv || !night?.rhr || base.length < 4) return { score: null, calibrating: base.length };
  const h = base.map((n) => n.hrv), r = base.map((n) => n.rhr), rs = base.map((n) => n.resp).filter(Boolean);
  const zH = (night.hrv - mean(h)) / Math.max(sdev(h), 0.08 * mean(h));
  const zR = (night.rhr - mean(r)) / Math.max(sdev(r), 2);
  const zB = night.resp && rs.length >= 4 ? (night.resp - mean(rs)) / Math.max(sdev(rs), 0.4) : 0;
  const score = Math.round(clamp(55 + 18 * zH - 12 * zR - 6 * Math.max(0, zB) + 40 * (night.perf - 0.85), 1, 99));
  return { score, hrvAvg: Math.round(mean(h)), rhrAvg: Math.round(mean(r)),
    respAvg: rs.length >= 4 ? Math.round(mean(rs) * 10) / 10 : null, calibrating: 0 };
}

export const maxHrFor = (age) => Math.round(208 - 0.7 * age);

// Strain 0–21 from heart-rate reserve (Banister TRIMP), counting minutes above 30% reserve.
// Zones (v0.2) are on heart-rate reserve (Karvonen): Z1 50–60%, Z2 60–70%, Z3 70–80%, Z4 80–90%, Z5 90%+.
export function strain(minutes, rhr, maxHr) {
  let trimp = 0;
  const zones = [0, 0, 0, 0, 0];
  for (const m of minutes) {
    const hrr = (m.hr - rhr) / (maxHr - rhr);
    if (hrr >= 0.5) zones[Math.min(4, Math.floor((hrr - 0.5) * 10))]++;
    if (hrr >= 0.3) trimp += (m.n / 60) * hrr * 0.64 * Math.exp(1.92 * Math.min(1, hrr));
  }
  return { strain: Math.round(21 * (1 - Math.exp(-trimp / STRAIN_K)) * 10) / 10, trimp, zones };
}

// Workouts: ≥10 min above 40% heart-rate reserve, gaps up to 3 min allowed (v0.1, unchanged).
// v0.2b: separately, ≥15 min of moving minutes (wrist motion ≥ MOVE, ≥20% reserve) that do not
// touch a workout count as light movement (walks, golf). They never extend a workout.
// MOVE is a first guess, to tune on real walks.
export const MOVE = 0.04;
function blocks(minutes, hot) {
  const out = []; let cur = null;
  for (const m of minutes) {
    if (!hot(m)) continue;
    if (cur && m.t - cur.last <= 180) { cur.mins.push(m); cur.last = m.t; }
    else { if (cur) out.push(cur); cur = { mins: [m], last: m.t }; }
  }
  if (cur) out.push(cur);
  return out;
}
export function detectActivities(minutes, rhr, maxHr) {
  const hrr = (m) => (m.hr - rhr) / (maxHr - rhr);
  const summary = (a, light) => ({ start: a.mins[0].t, end: a.last + 60, avgHr: Math.round(mean(a.mins.map((m) => m.hr))),
    maxHr: Math.round(Math.max(...a.mins.map((m) => m.hr))), strain: strain(a.mins, rhr, maxHr).strain, light });
  const work = blocks(minutes, (m) => hrr(m) >= 0.4).filter((a) => a.mins.length >= 10).map((a) => summary(a, false));
  const near = (m) => work.some((w) => m.t >= w.start - 600 && m.t < w.end + 600);
  const move = blocks(minutes, (m) => m.motion != null && m.motion >= MOVE && hrr(m) >= 0.2 && !near(m))
    .filter((a) => a.mins.length >= 15).map((a) => summary(a, true));
  return [...work, ...move].sort((a, b) => a.start - b.start);
}

export function dayMinutes(minutes, day) {
  const [y, mo, d] = day.split('-').map(Number);
  const s = new Date(y, mo - 1, d).getTime() / 1000;
  return minutes.filter((m) => m.t >= s && m.t < s + DAY);
}

// ── v0.2 additions ─────────────────────────────────────────────────────────

// Max HR learned from the data: the second-highest full minute (40+ samples) in the last 90 days,
// so a single artefact minute can't set it. Used only when it beats the age formula.
export function learnedMaxHr(minutes) {
  const since = (minutes.length ? minutes[minutes.length - 1].t : 0) - 90 * DAY;
  const top = minutes.filter((m) => m.t >= since && m.n >= 40).map((m) => m.hr).sort((a, b) => b - a);
  return top.length >= 2 ? Math.round(top[1]) : null;
}

// Sleep v0.2. Adds need, debt, consistency, efficiency and a performance score to each night, in date order.
// need = 7:30 + 3 min per strain point above 10 on the day before + a quarter of the 7-night debt (max +90 min).
// consistency = 100 minus the mean shift of bed and wake time against the 4 nights before (2 h shift = 0).
// score = 60% sufficiency + 25% consistency + 15% efficiency (weights re-spread while consistency is missing).
export function enrichNights(nights, minutes, maxHr) {
  const out = [];
  const rhrs = nights.map((n) => n.rhr).filter(Boolean);
  const rhrMed = rhrs.length ? median(rhrs) : 60;
  const clockMin = (sec) => { const d = new Date(sec * 1000); return ((d.getHours() * 60 + d.getMinutes()) - 18 * 60 + 1440) % 1440; };
  for (const n0 of nights) {
    const n = { ...n0 };
    const prevDay = dayKey(n.start - 6 * 3600);
    const pm = dayMinutes(minutes, prevDay);
    n.prevStrain = pm.length ? strain(pm, n.rhr || rhrMed, maxHr).strain : null;
    const prior = out.slice(-7);
    // debt counts against the base need (without the debt share itself), so it can't feed on itself
    n.debt = Math.round(prior.reduce((a, p) => a + Math.max(0, p.needBase - p.asleep), 0));
    n.needBase = Math.round(SLEEP_NEED_MIN + 3 * Math.max(0, (n.prevStrain ?? 0) - 10));
    n.need = Math.round(n.needBase + Math.min(90, n.debt / 4));
    n.sufficiency = Math.min(1, n.asleep / n.need);
    const ref = out.slice(-4);
    if (ref.length >= 2) {
      const dev = (Math.abs(clockMin(n.start) - mean(ref.map((p) => clockMin(p.start)))) + Math.abs(clockMin(n.end) - mean(ref.map((p) => clockMin(p.end))))) / 2;
      n.consistency = Math.round(clamp(100 - dev * 100 / 120, 0, 100));
    } else n.consistency = null;
    n.efficiency = n.asleep / n.inBed;
    const parts = [[0.6, n.sufficiency * 100], [0.15, n.efficiency * 100]];
    if (n.consistency != null) parts.push([0.25, n.consistency]);
    const w = parts.reduce((a, p) => a + p[0], 0);
    n.score = Math.round(parts.reduce((a, p) => a + p[0] * p[1], 0) / w);
    n.perf = n.score / 100;
    out.push(n);
  }
  return out;
}

// VO2 max by the heart-rate ratio method (Uth et al. 2004): 15.3 × max HR / resting HR, resting HR = 7-night median.
// Published single-person error is wide, so the app shows it with a ±5 range.
export function vo2max(nights, maxHr) {
  const r = nights.slice(-7).map((n) => n.rhr).filter(Boolean);
  if (r.length < 3) return null;
  return Math.round(15.3 * maxHr / median(r) * 10) / 10;
}

// Calories. Keytel et al. 2005 heart-rate equation for minutes above 30% of heart-rate reserve,
// Mifflin–St Jeor resting rate otherwise (×1.15 while awake), resting rate for minutes without data.
export function bmr({ sex, weight, height, age }) {
  if (!weight || !height || !age) return null;
  return 10 * weight + 6.25 * height - 5 * age + (sex === 'f' ? -161 : 5);
}
export function calories(dayMins, profile, rhr, maxHr, sleeps = [], upTo = null) {
  const b = bmr(profile);
  if (b == null) return null;
  const perMin = b / 1440, { sex, weight, age } = profile;
  const asleep = (t) => sleeps.some((s) => t >= s.start && t < s.end);
  let kcal = 0, active = 0;
  for (const m of dayMins) {
    const hrr = (m.hr - rhr) / (maxHr - rhr), frac = Math.min(1, m.n / 60);
    let k = perMin * (asleep(m.t) ? 1 : 1.15);
    if (hrr >= 0.3) {
      const kj = sex === 'f' ? -20.4022 + 0.4472 * m.hr - 0.1263 * weight + 0.074 * age : -55.0969 + 0.6309 * m.hr + 0.1988 * weight + 0.2017 * age;
      const ex = kj / 4.184;
      if (ex > k) { active += (ex - k) * frac; k = ex; }
    }
    kcal += k * frac + perMin * (1 - frac);
  }
  if (dayMins.length) {
    // fill minutes the strap missed (since midnight, up to now or the day's end) with resting rate
    const d0 = new Date(dayMins[0].t * 1000); d0.setHours(0, 0, 0, 0);
    const start = d0.getTime() / 1000, end = Math.min(upTo ?? Date.now() / 1000, start + DAY);
    kcal += perMin * Math.max(0, (end - start) / 60 - dayMins.length);
  }
  return { total: Math.round(kcal), active: Math.round(active) };
}

// Stress 0–3: heart rate while awake and still, against the person's own 14-day baseline for still waking
// minutes (lower quartile, scaled by the interquartile range). Moving minutes are skipped because RR and HR there reflect effort, not stress.
export function stressDay(minutes, dayMins, sleeps) {
  const asleep = (t) => sleeps.some((s) => t >= s.start - 600 && t < s.end + 600);
  const calm = (m) => m.motion != null && m.motion < STILL && !asleep(m.t);
  const end = dayMins.length ? dayMins[dayMins.length - 1].t : 0;
  const base = minutes.filter((m) => m.t > end - 14 * DAY && m.t <= end && calm(m)).map((m) => m.hr);
  if (base.length < 120) return null;
  const med = pct(base, 0.25), spread = Math.max(4, pct(base, 0.75) - med); // calm baseline = lower quartile
  const vals = dayMins.filter(calm).map((m) => ({ t: m.t, s: clamp((m.hr - med) / spread, 0, 3) }));
  if (!vals.length) return { avg: null, high: 0, last: null, lastT: null, calmMinutes: 0 };
  return { avg: Math.round(mean(vals.map((v) => v.s)) * 10) / 10, high: vals.filter((v) => v.s >= 2).length,
    last: vals[vals.length - 1].s, lastT: vals[vals.length - 1].t, calmMinutes: vals.length };
}
