"use strict";

// Hawk Bilingual — machine-translation cue cache (background, IndexedDB).
//
// Persists per-title translated cue text so re-watching an episode (or
// scrubbing back) never re-hits the translation provider. One record per
// title × source-lang × target-lang × provider; `map` holds cueIndex -> text,
// filled in progressively as the viewer watches. `srcHash` fingerprints the
// source track so a revised Amazon track invalidates the record.
//
// Separate database from anything hawk-translate owns. IDB idioms follow that
// project's lib/history.js.
(() => {

const DB_NAME = "hawkBilingual";
const DB_VERSION = 1;
const STORE = "cueTranslations";

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    let req;
    try { req = indexedDB.open(DB_NAME, DB_VERSION); }
    catch (e) { reject(e); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const os = db.createObjectStore(STORE, { keyPath: "key" });
        os.createIndex("by_updatedAt", "updatedAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function tx(mode, fn) {
  return openDb().then(db => new Promise((resolve, reject) => {
    let result;
    const t = db.transaction(STORE, mode);
    const os = t.objectStore(STORE);
    const r = fn(os);
    if (r) r.onsuccess = () => { result = r.result; };
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  }));
}

async function get(key) {
  return (await tx("readonly", os => os.get(key))) || null;
}

async function put(record) {
  record.updatedAt = Date.now();
  await tx("readwrite", os => os.put(record));
  // Opportunistic prune: keep the newest 200 records, drop anything older
  // than 90 days beyond that. Runs ~1% of writes so it never blocks a save.
  if (Math.random() < 0.01) prune().catch(() => {});
  return record;
}

async function prune() {
  const cutoff = Date.now() - 90 * 24 * 60 * 60 * 1000;
  await openDb().then(db => new Promise((resolve, reject) => {
    const t = db.transaction(STORE, "readwrite");
    const idx = t.objectStore(STORE).index("by_updatedAt");
    let seen = 0;
    const cur = idx.openCursor(null, "prev");
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c) return;
      seen++;
      if (seen > 200 && c.value.updatedAt < cutoff) c.delete();
      c.continue();
    };
    t.oncomplete = () => resolve();
    t.onerror = () => reject(t.error);
  }));
}

async function clear() {
  await tx("readwrite", os => os.clear());
}

async function stats() {
  const count = await tx("readonly", os => os.count());
  return { count: count || 0 };
}

globalThis.HawkMTCache = { get, put, clear, stats };

})();
