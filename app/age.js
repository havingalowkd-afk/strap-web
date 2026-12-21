// age.js — fitness age, our own stand-in for a "physiological age". AGPL-3.0, like the rest of this repository.
// Port of the spec "Fitness age calculation spec" (v0.1, 2026-12-21) and its reference fitness_age.js.
// Fitness age = age + years of mortality risk implied by estimated VO2 max, activity volume, sleep
// duration and sleep regularity, each against published hazard ratios (Gompertz: risk doubles every 8 years).
import { STILL, dayKey } from './scores.js';

// Constants. The three marked CHOICE are judgement calls, kept as recommended by Fabian on 2026-12-21.
export const C = {
  K: Math.LN2 / 8,
  RHR_AWAKE_OFFSET: 7,           // CHOICE: bpm added to night RHR (lowest 5-min mean in still sleep); Fenland study, set 2026-12-21
  HUNT: {                        // Nes 2011, BMI model
    m: { b0: 92.05, age: 0.327, bmi: 0.933, rhr: 0.167, pa: 0.257 },
    f: { b0: 70.77, age: 0.244, bmi: 0.749, rhr: 0.107, pa: 0.213 },
  },
  UTH: 15.3,                     // Uth 2004
  NORM_AGE: [25, 35, 45, 55, 65, 75],
  NORM: { m: [54.4, 49.1, 47.2, 42.6, 39.2, 35.3], f: [43.0, 40.0, 38.4, 34.4, 31.1, 28.3] }, // Loe 2013
  HR_PER_MET: 0.87,              // Kodama 2009
  ACT_X: [0, 3.75, 11.25, 18.75, 31.25, 40], ACT_HR: [1.00, 0.80, 0.69, 0.63, 0.61, 0.61], ACT_REF: 0.714, // Arem 2015
  SLEEP_SHORT: 1.06, SLEEP_LONG: 1.13, SLEEP_LO: 7,
  SLEEP_HI: 9,                   // CHOICE: long-sleep threshold, hours
  SRI_X: [64, 75.1, 80.9, 85.2, 90], SRI_HR: [1.00, 0.80, 0.75, 0.72, 0.70], SRI_REF: 0.794, // Windred 2024
  W: { crf: 1.0, act: 0.5, sleep: 1.0, sri: 1.0 }, // CHOICE: act weight
  CAP: { crf: 8, act: 4, sleep: 3, sri: 3, total: 12 },
  SIGMA_VO2: 6.5,
  NEED: { full: [14, 14], prelim: [5, 5] }, // [valid nights, valid days]
};

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length % 2 ? s[s.length >> 1] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2; };
function interp(xs, ys, x) {
  if (x <= xs[0]) return ys[0];
  for (let i = 1; i < xs.length; i++) if (x <= xs[i]) return ys[i - 1] + (ys[i] - ys[i - 1]) * (x - xs[i - 1]) / (xs[i] - xs[i - 1]);
  return ys[ys.length - 1];
}
function interpExtrap(xs, ys, x) {
  const n = xs.length;
  if (x < xs[0]) return ys[0] + (ys[1] - ys[0]) * (x - xs[0]) / (xs[1] - xs[0]);
  if (x > xs[n - 1]) return ys[n - 1] + (ys[n - 1] - ys[n - 2]) * (x - xs[n - 1]) / (xs[n - 1] - xs[n - 2]);
  return interp(xs, ys, x);
}
const years = (hr) => Math.log(hr) / C.K;

export function paIndex(sessions, weeks) {
  if (!sessions.length) return 0;
  const perWeek = sessions.length / weeks;
  const f = perWeek < 1 ? 0 : perWeek < 2 ? 1 : perWeek < 4 ? 2 : 3;
  const i = mean(sessions.map((s) => (s.minVigPlus >= 10 ? 10 : s.minModPlus >= 10 ? 5 : 0)));
  const d = mean(sessions.map((s) => (s.minutes >= 30 ? 1.5 : 1)));
  return f * i * d;
}

// p: {age, sex, heightCm, weightKg, rhrNight, rhrAwake?, hrMax?, hrMaxMeasured?, paIndex, metHoursWeek, sleepHours, sri}
export function fitnessAge(p) {
  const rhr = p.rhrAwake ?? (p.rhrNight + C.RHR_AWAKE_OFFSET);
  const hrMax = p.hrMax ?? (211 - 0.64 * p.age);
  const h = C.HUNT[p.sex];
  const bmi = p.weightKg / Math.pow(p.heightCm / 100, 2);
  const vo2Hunt = h.b0 - h.age * p.age - h.bmi * bmi - h.rhr * rhr + h.pa * p.paIndex;
  const vo2Uth = C.UTH * hrMax / rhr;
  const wUth = p.sex === 'f' ? 0 : p.hrMaxMeasured ? 0.5 : 0.25;
  const vo2 = (1 - wUth) * vo2Hunt + wUth * vo2Uth;
  const vo2Exp = interpExtrap(C.NORM_AGE, C.NORM[p.sex], p.age);
  const yrPerMl = -years(C.HR_PER_MET) / 3.5;
  const d = {
    crf: clamp(-(vo2 - vo2Exp) * yrPerMl, -C.CAP.crf, C.CAP.crf),
    act: clamp(years(interp(C.ACT_X, C.ACT_HR, p.metHoursWeek) / C.ACT_REF), -C.CAP.act, C.CAP.act),
    sleep: clamp(years(p.sleepHours < C.SLEEP_LO ? Math.pow(C.SLEEP_SHORT, C.SLEEP_LO - p.sleepHours)
      : p.sleepHours > C.SLEEP_HI ? Math.pow(C.SLEEP_LONG, p.sleepHours - C.SLEEP_HI) : 1), 0, C.CAP.sleep),
    sri: clamp(years(interp(C.SRI_X, C.SRI_HR, p.sri) / C.SRI_REF), -C.CAP.sri, C.CAP.sri),
  };
  const delta = clamp(C.W.crf * d.crf + C.W.act * d.act + C.W.sleep * d.sleep + C.W.sri * d.sri, -C.CAP.total, C.CAP.total);
  const band = Math.sqrt(Math.pow(C.SIGMA_VO2 * yrPerMl, 2) + 1.0);
  return { fitnessAge: p.age + delta, delta, parts: d, vo2, vo2Hunt, vo2Uth, vo2Exp, band68: band,
    lowConfidence: p.sex !== 'f' && Math.abs(vo2Hunt - vo2Uth) > 10 };
}

// Inputs from stored data. minutes: full minute list; nights: enriched main sleeps; profile: {age, sex, height, weight};
// hrMax + measured: the app's max HR and whether it was entered or learned above the formula.
export function fitnessAgeFromData(minutes, nights, profile, hrMax, measured) {
  if (!profile.sex || !profile.height || !profile.weight || !minutes.length) return { status: 'profile' };
  const end = minutes[minutes.length - 1].t, span = end - minutes[0].t;
  const win = span >= 90 * 86400 ? 90 : 28, from = end - win * 86400;
  const mins = minutes.filter((m) => m.t >= from);
  // valid days: 16 h or more of HR samples
  const perDay = new Map();
  for (const m of mins) { const k = dayKey(m.t); perDay.set(k, (perDay.get(k) || 0) + m.n); }
  const validDays = new Set([...perDay].filter(([, n]) => n >= 16 * 3600).map(([k]) => k));
  const vNights = nights.filter((n) => n.end >= from && n.rhr);
  const nd = [vNights.length, validDays.size];
  const level = nd[0] >= C.NEED.full[0] && nd[1] >= C.NEED.full[1] ? 'full' : nd[0] >= C.NEED.prelim[0] && nd[1] >= C.NEED.prelim[1] ? 'prelim' : null;
  if (!level) return { status: 'calibrating', nights: nd[0], days: nd[1], need: C.NEED.prelim };
  // activity volume and sessions on valid days
  const dm = mins.filter((m) => validDays.has(dayKey(m.t)));
  let mod = 0, vig = 0;
  const sessions = [];
  let cur = null;
  const flush = () => { if (cur && cur.minutes >= 10) sessions.push(cur); cur = null; };
  for (const m of dm) {
    const pct = m.hr / hrMax, moving = m.motion != null && m.motion >= STILL;
    if (moving && pct >= 0.77) vig++; else if (moving && pct >= 0.64) mod++;
    if (moving && pct >= 0.60) {
      if (cur && m.t - cur.last <= 180) { cur.minutes += (m.t - cur.last) / 60; }
      else { flush(); cur = { minutes: 1, minModPlus: 0, minVigPlus: 0 }; }
      cur.last = m.t;
      if (pct >= 0.64) cur.minModPlus++;
      if (pct >= 0.77) cur.minVigPlus++;
    }
  }
  flush();
  const vd = validDays.size;
  const input = {
    age: profile.age, sex: profile.sex, heightCm: profile.height, weightKg: profile.weight,
    rhrNight: median(vNights.map((n) => n.rhr)), hrMax, hrMaxMeasured: !!measured,
    paIndex: paIndex(sessions, vd / 7), metHoursWeek: (3 * mod + 6 * vig) / 60 / vd * 7,
    sleepHours: mean(vNights.map((n) => n.asleep)) / 60, sri: sri(mins, vNights),
  };
  return { status: 'ok', level, input, ...fitnessAge(input) };
}

// Sleep Regularity Index: share of minute pairs 24 h apart (both with data) in the same sleep/wake state,
// rescaled to -100..100. Uses the main sleeps only; naps are not detected yet.
export function sri(minutes, nights) {
  const asleep = new Set();
  for (const n of nights) for (const s of n.stages || []) if (s[0] !== 'awake') for (let t = s[1]; t < s[2]; t += 60) asleep.add(t);
  const have = new Set(minutes.map((m) => m.t));
  let same = 0, pairs = 0;
  for (const t of have) {
    if (!have.has(t + 86400)) continue;
    pairs++;
    if (asleep.has(t) === asleep.has(t + 86400)) same++;
  }
  return pairs ? -100 + 200 * same / pairs : 80;
}
