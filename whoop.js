// whoop.js — Whoop 4.0 Bluetooth protocol for the browser (Web Bluetooth).
//
// JavaScript port of whoop_protocol.py, which is itself a port of the
// OpenStrap protocol package (https://github.com/OpenStrap/protocol, AGPL-3.0).
// This file is AGPL-3.0 as well.
//
// Works in browsers with Web Bluetooth: Chrome/Edge on desktop and Android,
// and the Bluefy browser on iPhone. Safari does not support it.
// Only the Whoop 4.0 envelope is implemented.

export const SERVICE = '61080001-8d6d-82b8-614a-1c8cb0f8dcc6';
export const CMD_TO_STRAP = '61080002-8d6d-82b8-614a-1c8cb0f8dcc6';
export const CMD_FROM_STRAP = '61080003-8d6d-82b8-614a-1c8cb0f8dcc6';
export const EVENTS_FROM_STRAP = '61080004-8d6d-82b8-614a-1c8cb0f8dcc6';
export const DATA_FROM_STRAP = '61080005-8d6d-82b8-614a-1c8cb0f8dcc6';

export const PacketType = {
  COMMAND: 0x23, COMMAND_RESPONSE: 0x24, REALTIME_DATA: 0x28, REALTIME_RAW_DATA: 0x2b,
  HISTORICAL_DATA: 0x2f, EVENT: 0x30, METADATA: 0x31,
};

export const Cmd = {
  TOGGLE_REALTIME_HR: 0x03, SET_CLOCK: 0x0a, GET_CLOCK: 0x0b, ABORT_HISTORICAL_TRANSMITS: 0x14,
  SEND_HISTORICAL_DATA: 0x16, HISTORICAL_DATA_RESULT: 0x17, GET_BATTERY_LEVEL: 0x1a,
  GET_DATA_RANGE: 0x22, GET_HELLO_HARVARD: 0x23, SEND_R10_R11_REALTIME: 0x3f,
  GET_ALARM_TIME: 0x43, GET_ADVERTISING_NAME_HARVARD: 0x4c,
};

// Opcodes that can erase data, change persistent settings, reboot or update
// firmware. buildCommand refuses them. (SET_CLOCK has its own builder.)
const DANGEROUS = new Set([0x0a, 0x0e, 0x0f, 0x19, 0x1d, 0x20, 0x21, 0x24, 0x25, 0x26, 0x2d, 0x4d,
  0x63, 0x77, 0x78, 0x7b, 0x8a, 0x8e, 0x8f, 0x90, 0x92, 0x94, 0x95, 0x99, 0x9a]);

export const EVENT_NAMES = {
  3: 'BATTERY_LEVEL', 7: 'CHARGING_ON', 8: 'CHARGING_OFF', 9: 'WRIST_ON', 10: 'WRIST_OFF',
  13: 'RTC_LOST', 14: 'DOUBLE_TAP', 15: 'BOOT', 16: 'SET_RTC', 31: 'BLE_BONDED',
  33: 'BLE_REALTIME_HR_ON', 34: 'BLE_REALTIME_HR_OFF',
};

const MIN_RR = 200, MAX_RR = 2500;
const PLAUSIBLE_UNIX_MIN = 1577836800; // 2020-01-01

// ── CRC + framing ──────────────────────────────────────────────────────────
export function crc8(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x07) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pad4(inner) {
  const out = new Uint8Array(inner.length + ((4 - (inner.length % 4)) % 4));
  out.set(inner);
  return out;
}

export function buildFrame(inner) {
  const p = pad4(inner);
  const declared = p.length + 4;
  const out = new Uint8Array(4 + p.length + 4);
  out[0] = 0xaa; out[1] = declared & 0xff; out[2] = (declared >> 8) & 0xff;
  out[3] = crc8([out[1], out[2]]);
  out.set(p, 4);
  new DataView(out.buffer).setUint32(4 + p.length, crc32(p), true);
  return out;
}

export function buildCommand(seq, opcode, payload = [0x00]) {
  if (DANGEROUS.has(opcode)) throw new Error(`refusing dangerous opcode 0x${opcode.toString(16)}`);
  return buildFrame(Uint8Array.from([PacketType.COMMAND, seq & 0xff, opcode & 0xff, ...payload]));
}

export function buildHistoryAck(seq, token) {
  if (token.length !== 8) throw new Error('history token must be 8 bytes');
  return buildFrame(Uint8Array.from([PacketType.COMMAND, seq & 0xff, Cmd.HISTORICAL_DATA_RESULT, 0x01, ...token]));
}

// SET_CLOCK in the exact 8-byte form verified on real Whoop 4.0 hardware.
export function buildSetClock(seq, unixMs) {
  const sec = Math.floor(unixMs / 1000);
  const sub = Math.floor(((unixMs % 1000) * 32768) / 1000);
  const body = new Uint8Array(8);
  const dv = new DataView(body.buffer);
  dv.setUint32(0, sec, true); dv.setUint16(4, sub, true);
  return buildFrame(Uint8Array.from([PacketType.COMMAND, seq & 0xff, Cmd.SET_CLOCK, ...body]));
}

// Length-based reassembler: notifications split frames anywhere, and payloads
// contain 0xAA, so never resync on 0xAA alone.
export class FrameReassembler {
  constructor() { this.buf = new Uint8Array(0); this.badFrames = 0; }

  feed(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf); merged.set(chunk, this.buf.length);
    let b = merged, s = 0;
    const out = [];
    const resync = () => {
      const n = b.indexOf(0xaa, s + 1);
      s = n < 0 ? b.length : n;
    };
    while (b.length - s >= 8) {
      if (b[s] !== 0xaa) { resync(); continue; }
      const declared = b[s + 1] | (b[s + 2] << 8);
      const total = 4 + declared;
      if (declared < 4 || total > 4096 || b[s + 3] !== crc8([b[s + 1], b[s + 2]])) { resync(); continue; }
      if (b.length - s < total) break;
      const inner = b.slice(s + 4, s + total - 4);
      const stored = new DataView(b.buffer, b.byteOffset + s + total - 4, 4).getUint32(0, true);
      const ok = stored === crc32(inner);
      out.push({ inner, ok });
      if (!ok) { this.badFrames++; resync(); continue; }
      s += total;
      while (s < b.length && b[s] === 0x00) s++;
    }
    this.buf = b.slice(s);
    if (this.buf.length > 8192) this.buf = new Uint8Array(0);
    return out;
  }
}

// ── Decoders ───────────────────────────────────────────────────────────────
const dv = (u8) => new DataView(u8.buffer, u8.byteOffset, u8.byteLength);

function rrSlots(inner, countOff, maxSlots) {
  if (inner.length <= countOff) return [];
  const n = inner[countOff];
  if (n === 0 || n > maxSlots) return [];
  const v = dv(inner), rr = [];
  for (let i = 0; i < n; i++) {
    const off = countOff + 1 + 2 * i;
    if (off + 2 > inner.length) break;
    const x = v.getInt16(off, true);
    if (x >= MIN_RR && x <= MAX_RR) rr.push(x);
  }
  return rr;
}

// 0x28 live packet, 1/s: { strapTs, hr, rr, wearing }
export function parseRealtimeHr(inner) {
  if (inner.length < 9 || inner[0] !== PacketType.REALTIME_DATA) return null;
  const hr = inner[8];
  if (hr < 1 || hr > 250) return null;
  return { strapTs: dv(inner).getUint32(2, true), hr, rr: rrSlots(inner, 9, 4),
    wearing: inner.length > 18 ? inner[18] === 1 : null };
}

const HR_OFFSET = { 7: 27, 9: 17, 12: 17, 18: 14, 24: 17 };

// 0x2F stored record, 1/s: { version, ts, counter, hr, rr, gravity:[x,y,z] }
// Skin temperature and SpO2 bytes are not reliably identified, so not decoded.
export function parseHistoryRecord(inner) {
  if (inner.length < 72 || (inner[0] !== PacketType.HISTORICAL_DATA && inner[0] !== PacketType.REALTIME_DATA)) return null;
  const version = inner[1];
  if (version === 25) return null;
  const trusted = version === 24 || version === 12;
  const v = dv(inner);
  const g = [v.getFloat32(36, true), v.getFloat32(40, true), v.getFloat32(44, true)];
  if (!g.every(Number.isFinite)) return null;
  const hr = inner[HR_OFFSET[version] ?? 17];
  if (!trusted) {
    const m2 = g[0] ** 2 + g[1] ** 2 + g[2] ** 2;
    if (!(hr >= 25 && hr <= 230 && m2 >= 0.25 && m2 <= 3.24)) return null;
  }
  return { version, ts: v.getUint32(7, true), counter: v.getUint32(3, true), hr,
    rr: trusted ? rrSlots(inner, 18, 4) : [], gravity: g.map((x) => Math.round(x * 1e4) / 1e4) };
}

export function parseMetadata(inner) {
  if (inner.length < 3 || inner[0] !== PacketType.METADATA) return null;
  const sub = inner[2];
  // HISTORY_END: u32 count of data frames in the batch at inner[9], token at inner[13:21].
  const end = sub === 2 && inner.length >= 21;
  return { sub, token: end ? inner.slice(13, 21) : null, count: end ? dv(inner).getUint32(9, true) : null };
}

// anyValue: also accept 0 (a reset clock), so the caller can set it instead of failing.
export function parseClock(inner, anyValue = false) {
  if (inner.length < 9 || inner[0] !== PacketType.COMMAND_RESPONSE || inner[2] !== Cmd.GET_CLOCK) return null;
  const v = dv(inner).getUint32(5, true);
  return v > 0 || anyValue ? v : null;
}

// GET_BATTERY_LEVEL (0x1a) reply on Whoop 4.0: u16 LE deci-percent at inner[5].
// Layout from OpenStrap/protocol (byte-verified there on gen4); out-of-range -> null.
export function parseBatteryResponse(inner) {
  if (inner.length < 7 || inner[0] !== PacketType.COMMAND_RESPONSE || inner[2] !== Cmd.GET_BATTERY_LEVEL) return null;
  const pct = Math.round(dv(inner).getUint16(5, true)) / 10;
  return pct >= 0 && pct <= 100 ? pct : null;
}

// Battery-related events: { percent?, millivolts?, charging? } or null.
// BATTERY_LEVEL (3) body starts at inner[12] (length u16 at inner[10]):
// [0] revision, [1:5] u32 deci-percent, [5:9] u32 mV, [9] charger attached.
export function parseBatteryEvent(inner) {
  if (inner.length < 4 || inner[0] !== PacketType.EVENT) return null;
  const v = dv(inner), id = v.getUint16(2, true);
  if (id === 7 || id === 8) return { charging: id === 7 };
  if (id !== 3 || inner.length < 12) return null;
  const end = Math.min(inner.length, 12 + v.getUint16(10, true));
  if (end - 12 < 12) return null;
  const pct = Math.round(v.getUint32(13, true)) / 10;
  if (!(pct >= 0 && pct <= 100)) return null;
  const mv = v.getUint32(17, true);
  return { percent: pct, millivolts: mv >= 2500 && mv <= 4500 ? mv : null, charging: inner[21] !== 0 };
}

export function parseEvent(inner) {
  if (inner.length < 4 || inner[0] !== PacketType.EVENT) return null;
  const id = dv(inner).getUint16(2, true);
  return EVENT_NAMES[id] ?? `EVENT_${id}`;
}

// ── Connection (Web Bluetooth) ─────────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class WhoopStrap extends EventTarget {
  constructor() {
    super();
    this.seq = 0xa0;
    this.asm = { cmd: new FrameReassembler(), events: new FrameReassembler(), data: new FrameReassembler() };
    this.handlers = new Set();
    this.charListeners = [];
    this.battery = null; // last known { percent, charging, millivolts, at }
    this.onFrame((src, inner) => {
      const b = parseBatteryEvent(inner);
      if (b) this._updateBattery(b);
    });
  }

  _updateBattery(b) {
    this.battery = { ...(this.battery || {}), ...b, at: Date.now() };
    this.dispatchEvent(new CustomEvent('battery', { detail: this.battery }));
  }

  // Read-only battery query. Returns { percent, charging, millivolts, at } or null.
  // charging is only known after the strap has sent a battery or charging event.
  async readBattery() {
    let pct = null;
    const off = this.onFrame((src, inner) => { const p = parseBatteryResponse(inner); if (p !== null) pct = p; });
    try {
      await this.send(Cmd.GET_BATTERY_LEVEL, []);
      for (let i = 0; i < 20 && pct === null; i++) await sleep(100);
    } finally { off(); }
    if (pct === null) return null;
    this._updateBattery({ percent: pct });
    return this.battery;
  }

  static isSupported() { return typeof navigator !== 'undefined' && !!navigator.bluetooth; }

  // Must be called from a user gesture (button tap). log(msg) reports each step.
  // Every step after the device picker has a time limit, so a hang names its step.
  async connect(log = () => {}) {
    const step = (label, promise, ms = 20000) => {
      log(label);
      let t;
      return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(
        () => rej(new Error(`timed out after ${ms / 1000} s at: ${label}`)), ms); })])
        .finally(() => clearTimeout(t));
    };
    log('Step 1/5: choose the strap');
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ namePrefix: 'WHOOP' }, { services: [SERVICE] }],
      optionalServices: [SERVICE],
    });
    if (this.device !== device) {
      this.device = device;
      device.addEventListener('gattserverdisconnected', () => this.dispatchEvent(new Event('disconnected')));
    }
    // Fresh state for every connect, so a second connect adds no duplicate listeners.
    this.asm = { cmd: new FrameReassembler(), events: new FrameReassembler(), data: new FrameReassembler() };
    for (const [ch, fn] of this.charListeners || []) ch.removeEventListener('characteristicvaluechanged', fn);
    this.charListeners = [];
    try {
      return await this._setup(device, log, step);
    } catch (e) {
      try { device.gatt.disconnect(); } catch {}
      throw e;
    }
  }

  async _setup(device, log, step) {
    let server;
    for (let attempt = 1; ; attempt++) {
      try { server = await step(`Step 2/5: connecting to ${device.name} (try ${attempt})`, device.gatt.connect()); break; }
      catch (e) {
        if (attempt >= 3) throw new Error(`connect failed: ${e.name}: ${e.message}`);
        log(`  failed: ${e.name}: ${e.message}`);
        await sleep(1000);
      }
    }
    const svc = await step('Step 3/5: finding the Whoop service', server.getPrimaryService(SERVICE));
    this.cmdTo = await step('  getting command characteristic', svc.getCharacteristic(CMD_TO_STRAP));
    log('Step 4/5: subscribing (the phone may ask to pair: accept)');
    let first = true;
    for (const [key, uuid] of [['cmd', CMD_FROM_STRAP], ['events', EVENTS_FROM_STRAP], ['data', DATA_FROM_STRAP]]) {
      const ch = await step(`  getting ${key} characteristic`, svc.getCharacteristic(uuid));
      const fn = (e) => {
        const v = e.target.value;
        const chunk = new Uint8Array(v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength));
        for (const f of this.asm[key].feed(chunk)) if (f.ok) for (const h of this.handlers) h(key, f.inner);
      };
      ch.addEventListener('characteristicvaluechanged', fn);
      this.charListeners.push([ch, fn]);
      const ms = first ? 30000 : 20000; first = false;
      try { await step(`  subscribing to ${key}`, ch.startNotifications(), ms); } catch (e) {
        // iOS pairs on the first encrypted subscribe; retry once after the pairing prompt.
        log(`  failed once (${e.name}: ${e.message}), retrying`);
        await sleep(2000);
        if (!device.gatt.connected) await step('  reconnecting', device.gatt.connect());
        await step(`  subscribing to ${key} (retry)`, ch.startNotifications(), ms);
      }
    }
    await sleep(600);
    log('Step 5/5: connected');
    return device.name;
  }

  get connected() { return !!this.device?.gatt?.connected; }

  disconnect() { this.device?.gatt?.disconnect(); }

  onFrame(fn) { this.handlers.add(fn); return () => this.handlers.delete(fn); }

  async writeRaw(bytes, ms = 10000) {
    if (!this.connected) throw new Error('strap not connected');
    const w = this.cmdTo.writeValueWithResponse ? this.cmdTo.writeValueWithResponse(bytes) : this.cmdTo.writeValue(bytes);
    let t;
    try {
      await Promise.race([w, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`write to strap timed out after ${ms / 1000} s`)), ms); })]);
    } finally { clearTimeout(t); }
  }

  async send(opcode, payload = [0x00]) {
    const pkt = buildCommand(this.seq, opcode, payload);
    this.seq = 0xa0 + ((this.seq - 0xa0 + 1) % 0x50);
    await this.writeRaw(pkt);
  }

  // Up to 3 tries of 3 s each: after a night the strap can be slow to answer while it
  // flushes stored data. log() gets the raw reply if one arrives but can't be read.
  async readClock(log = () => {}) {
    let clock = null, raw = null;
    const off = this.onFrame((src, inner) => {
      if (inner[0] === PacketType.COMMAND_RESPONSE && inner[2] === Cmd.GET_CLOCK) raw = inner.slice();
      const c = parseClock(inner, true); if (c !== null) clock = c;
    });
    try {
      for (let attempt = 1; attempt <= 3 && clock === null; attempt++) {
        if (attempt > 1) log(`clock: no answer, retry ${attempt}/3`);
        await this.send(Cmd.GET_CLOCK, []);
        for (let i = 0; i < 30 && clock === null; i++) await sleep(100);
      }
    } finally { off(); }
    if (clock === null) log(raw ? `clock reply unreadable: ${[...raw].map((b) => b.toString(16).padStart(2, '0')).join(' ')}` : 'clock: strap sent no reply');
    return clock;
  }

  async setClock(log = () => {}) {
    await this.writeRaw(buildSetClock(this.seq, Date.now()));
    this.seq = 0xa0 + ((this.seq - 0xa0 + 1) % 0x50);
    await sleep(500);
    const c = await this.readClock(log);
    return c !== null && Math.abs(c - Date.now() / 1000) < 5;
  }

  // Live heart rate. onSample({time, strapTs, hr, rr, wearing}). Returns stop().
  async startLive(onSample) {
    const off = this.onFrame((src, inner) => {
      const r = parseRealtimeHr(inner);
      if (r) onSample({ time: Date.now() / 1000, ...r });
      const ev = parseEvent(inner);
      if (ev) this.dispatchEvent(new CustomEvent('strapevent', { detail: ev }));
    });
    await this.send(Cmd.TOGGLE_REALTIME_HR, [0x01]);
    const keepAlive = setInterval(() => this.send(Cmd.TOGGLE_REALTIME_HR, [0x01]).catch(() => {}), 300000);
    return async () => {
      clearInterval(keepAlive); off();
      if (this.connected) await this.send(Cmd.TOGGLE_REALTIME_HR, [0x00]);
    };
  }

  // Download stored records. With ack=true the strap deletes each batch, but only
  // after onBatch(records, rawFrames) has resolved (save both inside onBatch).
  // rawFrames holds the inner bytes of EVERY data-channel frame of the batch,
  // including records and fields we can't decode yet. A batch is never
  // acknowledged if a frame was damaged, fewer frames arrived than the strap
  // announced, or onBatch failed. Returns a summary.
  async syncHistory({ ack = false, onBatch, onProgress, idleMs = 30000, log = () => {} } = {}) {
    // The clock no longer gates the download. Records that carry a real date (2020+) are
    // saved and acked as before. Only records stamped by an unset clock need the offset; if the
    // clock can't be read, those are not saved as records and their batch is NOT acked, so they
    // stay on the strap. Setting the clock is best effort; clockOk tells the caller whether the
    // strap will date tonight's data.
    log('reading strap clock');
    const strapNow = await this.readClock(log);
    let offset = null, clockOk = false;
    if (strapNow === null) log('strap clock unreadable: syncing anyway, undated records stay on the strap');
    else {
      offset = Math.round(Date.now() / 1000) - strapNow;
      log(`strap clock ${new Date(strapNow * 1000).toLocaleString()} (offset ${offset} s)`);
      clockOk = Math.abs(offset) <= 5;
    }


    let undated = 0, batch = [], raw = [], frames = 0, total = 0, batches = 0, end = null, done = false, lastRx = Date.now();
    const off = this.onFrame((src, inner) => {
      lastRx = Date.now();
      if (src === 'data') raw.push(inner.slice());
      if (inner[0] === PacketType.HISTORICAL_DATA) {
        const r = parseHistoryRecord(inner);
        if (r) {
          if (r.ts >= PLAUSIBLE_UNIX_MIN) { r.time = r.ts; batch.push(r); }
          else if (offset !== null) { r.time = r.ts + offset; batch.push(r); } // fix records stamped with an unset clock
          else undated++;
        }
      }
      if (src === 'data' && inner[0] !== PacketType.METADATA) frames++;
      if (inner[0] === PacketType.METADATA) {
        const m = parseMetadata(inner);
        if (m?.sub === 1) frames = 0;
        if (m?.sub === 2) { m.arrived = frames; frames = 0; end = m; }
        if (m?.sub === 3) done = true;
      }
    });

    const init = [[Cmd.GET_HELLO_HARVARD, [0]], [Cmd.GET_ADVERTISING_NAME_HARVARD, [0]],
      [Cmd.GET_DATA_RANGE, [0]], [Cmd.GET_ALARM_TIME, [1]], [Cmd.SEND_HISTORICAL_DATA, [0]]];
    for (let i = 0; i < init.length; i++) {
      await this.writeRaw(buildCommand(i, init[i][0], init[i][1]));
      await sleep(120);
    }

    log('asked the strap for stored data, waiting for the first batch');
    let ackSeq = 5, badAtStart = this.asm.data.badFrames, stopReason = 'complete';
    try {
      while (!done && this.connected) {
        await sleep(200);
        if (end) {
          const m = end; end = null; batches++;
          const records = batch, rawFrames = raw; batch = []; raw = [];
          total += records.length;
          try { if (onBatch) await onBatch(records, rawFrames); } catch (e) {
            stopReason = `saving batch ${batches} failed (${e.message}), kept on strap`; break;
          }
          onProgress?.({ batches, records: total, frames: m.arrived, announced: m.count });
          const damaged = this.asm.data.badFrames - badAtStart;
          if (!ack) { stopReason = 'read-only: first batch only'; break; }
          if (undated) { stopReason = `batch ${batches} has ${undated} undated records (clock unreadable), kept on strap`; break; }
          if (damaged || !m.token) { stopReason = `batch ${batches} damaged, kept on strap`; break; }
          if (m.count && m.arrived < m.count) {
            stopReason = `batch ${batches} incomplete (${m.arrived} of ${m.count} frames), kept on strap`; break;
          }
          await this.writeRaw(buildHistoryAck(ackSeq, m.token));
          ackSeq = ackSeq < 0x9f ? ackSeq + 1 : 5;
          badAtStart = this.asm.data.badFrames;
        }
        if (Date.now() - lastRx > idleMs) { stopReason = 'no data (timeout)'; break; }
      }
      if (this.connected && !done) await this.send(Cmd.ABORT_HISTORICAL_TRANSMITS, [0]);
    } finally {
      off();
    }
    // Set the clock after the download, so a failed set can never cost stored data.
    if (this.connected && !clockOk) {
      log('setting strap clock');
      try { clockOk = await this.setClock(log); } catch (e) { log(`clock set failed: ${e.message}`); }
      log(clockOk ? 'strap clock set' : 'strap clock NOT set');
    }
    return { records: total, batches, clockOffsetS: offset, clockOk, stopReason };
  }
}
