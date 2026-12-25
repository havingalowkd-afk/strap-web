// Backup and restore. The phone's browser holds the only copy of the synced data and of
// everything typed in (journal, tags, manual activities, settings), so one file holds it all:
// every 'pulse.*' localStorage value plus every decoded record from IndexedDB.
// Raw strap frames are left out (they can be hundreds of MB); export them from the test page.
const PREFIX = 'pulse.';

export async function makeBackup(db) {
  const local = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k.startsWith(PREFIX) && k !== PREFIX + 'cache') local[k.slice(PREFIX.length)] = localStorage.getItem(k);
  }
  // Read in pages of 5000 with getAll: about 2.5x faster than a cursor on 400k records.
  const records = [];
  let after = null;
  for (;;) {
    const page = await new Promise((res, rej) => {
      const range = after == null ? null : IDBKeyRange.lowerBound(after, true);
      const req = db.transaction('records').objectStore('records').getAll(range, 5000);
      req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error);
    });
    for (const r of page) records.push([r.ts, r.counter, r.time, r.hr, r.rr ?? null, r.gravity ?? null, r.version ?? null]);
    if (page.length < 5000) break;
    after = page[page.length - 1].key;
  }
  const body = JSON.stringify({ app: 'pulse-backup', v: 1, created: new Date().toISOString(),
    fields: ['ts', 'counter', 'time', 'hr', 'rr', 'gravity', 'version'], local, records });
  const d = new Date(), name = `pulse-backup-${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}.json`;
  return { file: new File([body], name, { type: 'application/json' }), records: records.length, keys: Object.keys(local).length };
}

// Share sheet where available (iPhone: Save to Files), else a download link.
// The share sheet needs a fresh tap: if preparing the file took too long, the browser refuses
// with NotAllowedError and we return 'needs-tap' so the caller can ask for a second tap.
// retry=true: this is already the second, fresh tap. If sharing is refused again, the browser
// does not share files at all, so fall through to the download link instead of asking again.
export async function saveFile(file, retry = false) {
  if (navigator.canShare?.({ files: [file] })) {
    if (!retry && navigator.userActivation && !navigator.userActivation.isActive) return 'needs-tap';
    try { await navigator.share({ files: [file], title: file.name }); return 'shared'; }
    catch (e) {
      if (e.name === 'AbortError') return 'cancelled';
      if (e.name === 'NotAllowedError' && !retry) return 'needs-tap';
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  return 'downloaded';
}

// Adds the backup's records (same key = same record, so nothing doubles) and puts back its
// settings, journal, tags and activities. Nothing already on the phone is deleted.
export async function restoreBackup(db, text, onProgress = () => {}) {
  const b = JSON.parse(text);
  if (b.app !== 'pulse-backup' || b.v !== 1 || !Array.isArray(b.records)) throw new Error('not a backup file from this app');
  const F = b.fields;
  for (let i = 0; i < b.records.length; i += 5000) {
    const chunk = b.records.slice(i, i + 5000);
    await new Promise((res, rej) => {
      const tx = db.transaction('records', 'readwrite'), os = tx.objectStore('records');
      for (const a of chunk) {
        const r = {}; F.forEach((f, j) => { if (a[j] != null) r[f] = a[j]; });
        os.put({ key: `${r.ts}-${r.counter}`, ...r });
      }
      tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error || new Error('restore aborted'));
    });
    onProgress(Math.min(b.records.length, i + 5000), b.records.length);
  }
  for (const [k, v] of Object.entries(b.local || {})) localStorage.setItem(PREFIX + k, v);
  return { records: b.records.length, keys: Object.keys(b.local || {}).length, created: b.created };
}
