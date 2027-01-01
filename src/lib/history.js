"use strict";

// Translation history (IndexedDB-backed). Lives in the background context only;
// content scripts and popup go through chrome.runtime messages so writes serialize
// through a single process and dedup races can't happen.

(function (root) {
  const DB_NAME = "hawkHistory";
  const DB_VERSION = 2;
  const STORE = "history";
  const CARDS_STORE = "cards";

  let _db = null;

  function upgrade(db, oldVersion) {
    if (oldVersion < 1) {
      const store = db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
      store.createIndex("by_dedupkey", "dedupkey", { unique: false });
      store.createIndex("by_site", "siteKey", { unique: false });
      store.createIndex("by_lastSeenAt", "lastSeenAt", { unique: false });
      store.createIndex("by_level", "level", { unique: false });
    }
    if (oldVersion < 2) {
      // Saved words / flashcards (see lib/cards.js). Keyed by the same
      // dedupkey history uses (text|from|to) so starring a translation maps
      // 1:1 to its history row, but lives in its own store so history pruning
      // never deletes a saved card.
      const cards = db.createObjectStore(CARDS_STORE, { keyPath: "dedupkey" });
      cards.createIndex("by_due", "due", { unique: false });
      cards.createIndex("by_box", "box", { unique: false });
    }
  }

  function openDb() {
    if (_db) return Promise.resolve(_db);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => upgrade(req.result, e.oldVersion);
      req.onsuccess = () => {
        _db = req.result;
        _db.onclose = () => { _db = null; };
        _db.onversionchange = () => { try { _db.close(); } catch {} _db = null; };
        resolve(_db);
      };
      req.onerror = () => reject(req.error);
    });
  }

  function idbReq(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function makeDedupkey(text, from, to) {
    return `${text}|${from}|${to}`;
  }

  async function record(entry) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const idx = store.index("by_dedupkey");
      const getReq = idx.get(entry.dedupkey);
      let result;
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (existing) {
          existing.seenCount += 1;
          existing.lastSeenAt = entry.lastSeenAt;
          existing.lastUrl = entry.lastUrl;
          existing.translation = entry.translation;
          existing.provider = entry.provider;
          if (entry.level) existing.level = entry.level;
          store.put(existing);
          result = { seenCount: existing.seenCount, firstSeenAt: existing.firstSeenAt };
        } else {
          entry.seenCount = 1;
          entry.firstSeenAt = entry.lastSeenAt;
          store.add(entry);
          result = { seenCount: 1, firstSeenAt: entry.firstSeenAt };
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function getCount(text, from, to) {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const idx = tx.objectStore(STORE).index("by_dedupkey");
    const r = await idbReq(idx.get(makeDedupkey(text, from, to)));
    return r ? r.seenCount : 0;
  }

  function matchesFilter(rec, filter) {
    if (filter.fromTimestamp != null && rec.lastSeenAt < filter.fromTimestamp) return false;
    if (filter.sites && filter.sites.length && !filter.sites.includes(rec.siteKey)) return false;
    if (filter.levels && filter.levels.length) {
      const lvl = rec.level || "unknown";
      if (!filter.levels.includes(lvl)) return false;
    }
    if (filter.search) {
      const q = filter.search.toLowerCase();
      const hay = `${rec.text}\n${rec.translation}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  }

  function walkFiltered(filter, onRecord, opts = {}) {
    const limit = opts.limit;
    const offset = opts.offset || 0;
    return openDb().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, opts.readwrite ? "readwrite" : "readonly");
      const store = tx.objectStore(STORE);
      const idx = store.index("by_lastSeenAt");
      const cursorReq = idx.openCursor(null, "prev");
      let skipped = 0;
      let kept = 0;
      cursorReq.onsuccess = () => {
        const cursor = cursorReq.result;
        if (!cursor) return;
        const rec = cursor.value;
        if (matchesFilter(rec, filter)) {
          if (skipped < offset) {
            skipped += 1;
          } else if (limit == null || kept < limit) {
            onRecord(rec, cursor);
            kept += 1;
            if (limit != null && kept >= limit) return;
          } else {
            return;
          }
        }
        cursor.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  }

  async function list(filter, opts) {
    const out = [];
    await walkFiltered(filter || {}, (rec) => out.push(rec), opts || {});
    return out;
  }

  async function count(filter) {
    let n = 0;
    await walkFiltered(filter || {}, () => { n += 1; });
    return n;
  }

  async function distinctSites() {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const idx = tx.objectStore(STORE).index("by_site");
      const out = [];
      const cursorReq = idx.openKeyCursor(null, "nextunique");
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c) return;
        if (c.key) out.push(c.key);
        c.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
    });
  }

  async function deleteById(id) {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(id);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function deleteMatching(filter) {
    let n = 0;
    await walkFiltered(filter || {}, (rec, cursor) => {
      cursor.delete();
      n += 1;
    }, { readwrite: true });
    return n;
  }

  async function clearAll() {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).clear();
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function prune({ maxEntries, retentionDays }) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const idx = store.index("by_lastSeenAt");

      let timeDeleted = 0;
      let countDeleted = 0;

      const runTimePass = () => new Promise((res) => {
        if (!retentionDays || retentionDays <= 0) return res();
        const cutoff = Date.now() - retentionDays * 86_400_000;
        const range = IDBKeyRange.upperBound(cutoff, true);
        const cursorReq = idx.openCursor(range, "next");
        cursorReq.onsuccess = () => {
          const c = cursorReq.result;
          if (!c) return res();
          c.delete();
          timeDeleted += 1;
          c.continue();
        };
        cursorReq.onerror = () => res();
      });

      const runCountPass = () => new Promise((res) => {
        if (!maxEntries || maxEntries <= 0) return res();
        const countReq = store.count();
        countReq.onsuccess = () => {
          const total = countReq.result;
          const excess = total - maxEntries;
          if (excess <= 0) return res();
          let removed = 0;
          const cursorReq = idx.openCursor(null, "next");
          cursorReq.onsuccess = () => {
            const c = cursorReq.result;
            if (!c || removed >= excess) return res();
            c.delete();
            removed += 1;
            countDeleted += 1;
            c.continue();
          };
          cursorReq.onerror = () => res();
        };
        countReq.onerror = () => res();
      });

      runTimePass().then(runCountPass);

      tx.oncomplete = () => resolve({ timeDeleted, countDeleted });
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function estimateUsage() {
    const db = await openDb();
    const tx = db.transaction(STORE, "readonly");
    const entries = await idbReq(tx.objectStore(STORE).count());
    let usageBytes = 0, quotaBytes = 0;
    if (typeof navigator !== "undefined" && navigator.storage?.estimate) {
      try {
        const est = await navigator.storage.estimate();
        usageBytes = est.usage || 0;
        quotaBytes = est.quota || 0;
      } catch {}
    }
    return { entries, usageBytes, quotaBytes };
  }

  function escapeTSV(s) {
    if (s == null) return "";
    const str = String(s);
    if (/[\t\n\r"]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  }
  function escapeCSV(s) {
    if (s == null) return "";
    const str = String(s);
    if (/[,\n\r"]/.test(str)) return `"${str.replace(/"/g, '""')}"`;
    return str;
  }
  function escapeMd(s) {
    if (s == null) return "";
    return String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
  }
  function fmtDate(ts) {
    if (!ts) return "";
    try { return new Date(ts).toISOString(); } catch { return ""; }
  }

  function formatRecords(format, records) {
    if (format === "json") {
      return JSON.stringify(records, null, 2);
    }
    if (format === "tsv-anki") {
      const lines = records.map(r => [
        r.text, r.translation, r.from, r.to, r.seenCount, fmtDate(r.lastSeenAt)
      ].map(escapeTSV).join("\t"));
      return lines.join("\n");
    }
    if (format === "csv-excel") {
      const header = ["text","translation","from","to","seenCount","lastSeenAt","siteKey","provider","level"]
        .map(escapeCSV).join(",");
      const rows = records.map(r => [
        r.text, r.translation, r.from, r.to, r.seenCount, fmtDate(r.lastSeenAt),
        r.siteKey, r.provider, r.level
      ].map(escapeCSV).join(","));
      return [header, ...rows].join("\n");
    }
    if (format === "txt") {
      return records.map(r => `${r.text} — ${r.translation}`).join("\n");
    }
    if (format === "markdown") {
      const header = "| Original | Translation | From | To | Seen | Last seen |";
      const sep =    "|----------|-------------|------|----|------|-----------|";
      const rows = records.map(r =>
        `| ${escapeMd(r.text)} | ${escapeMd(r.translation)} | ${escapeMd(r.from)} | ${escapeMd(r.to)} | ${r.seenCount} | ${fmtDate(r.lastSeenAt)} |`
      );
      return [header, sep, ...rows].join("\n");
    }
    return "";
  }

  async function exportFiltered(format, filter) {
    const records = await list(filter || {}, {});
    return formatRecords(format, records);
  }

  root.HawkHistory = {
    DB_NAME, makeDedupkey,
    record, getCount,
    list, count, distinctSites,
    deleteById, deleteMatching, clearAll,
    prune, estimateUsage,
    exportFiltered,
    // Shared with lib/cards.js: the cards store lives in this same DB, so it
    // must reuse this single connection/schema owner rather than opening the
    // DB a second time with a conflicting version.
    openDb,
    formatRecords
  };
})(typeof self !== "undefined" ? self : globalThis);
