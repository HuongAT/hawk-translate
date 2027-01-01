"use strict";

// Saved words / flashcards (IndexedDB-backed). Shares the "hawkHistory" DB
// with lib/history.js; the "cards" object store is created by that module's
// schema upgrade (DB_VERSION 2). This module owns reads/writes against it and
// reuses HawkHistory.openDb() so the DB is never opened twice with conflicting
// versions.
//
// Card shape (keyPath: dedupkey === text|from|to, same key history uses):
//   { dedupkey, text, translation, from, to, dict,
//     box, due, reps, lapses, createdAt, lastReviewedAt, learnedAt }
//
// Leitner scheduling: 5 boxes. A correct answer promotes one box, a miss drops
// back to box 1. After grading, due = now + BOXES[box]. A correct answer ON
// box 5 graduates the card (learnedAt set, due pushed to NEVER_DUE): it leaves
// the review rotation but stays listed, searchable, and exportable, so the
// daily due load tracks what's still being learned, not the collection size.
// A later miss (e.g. in "study all") clears learnedAt and re-enters rotation.

(function (root) {
  const STORE = "cards";

  // Review interval per box, in ms. Index 0 is unused; boxes are 1..5.
  const BOXES = [
    0,
    10 * 60 * 1000,   // box 1: ~10 min (revisits within the same session)
    1 * 86_400_000,   // box 2: 1 day
    3 * 86_400_000,   // box 3: 3 days
    7 * 86_400_000,   // box 4: 7 days
    21 * 86_400_000   // box 5: 21 days
  ];
  const MAX_BOX = 5;

  // Due timestamp for graduated cards: the max valid Date value, so the
  // by_due index naturally excludes them from every upperBound(now) query.
  const NEVER_DUE = 8_640_000_000_000_000;

  function db() {
    if (!root.HawkHistory || !root.HawkHistory.openDb) {
      return Promise.reject(new Error("HawkHistory.openDb unavailable"));
    }
    return root.HawkHistory.openDb();
  }

  function idbReq(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function intervalFor(box) {
    const b = Math.max(1, Math.min(MAX_BOX, box || 1));
    return BOXES[b];
  }

  // Insert a card if new; if it already exists, refresh its content but keep
  // Leitner progress intact (re-starring shouldn't reset what you've learned).
  async function save(card, now) {
    const t = now || Date.now();
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const getReq = store.get(card.dedupkey);
      let result;
      getReq.onsuccess = () => {
        const existing = getReq.result;
        if (existing) {
          existing.translation = card.translation;
          existing.dict = card.dict || existing.dict || null;
          store.put(existing);
          result = { created: false, card: existing };
        } else {
          const rec = {
            dedupkey: card.dedupkey,
            text: card.text,
            translation: card.translation,
            from: card.from,
            to: card.to,
            dict: card.dict || null,
            box: 1,
            due: t,            // due immediately, so it shows up in the first review
            reps: 0,
            lapses: 0,
            createdAt: t,
            lastReviewedAt: 0,
            learnedAt: 0
          };
          store.add(rec);
          result = { created: true, card: rec };
        }
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  async function remove(dedupkey) {
    const d = await db();
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(dedupkey);
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function has(dedupkey) {
    const d = await db();
    const tx = d.transaction(STORE, "readonly");
    const key = await idbReq(tx.objectStore(STORE).getKey(dedupkey));
    return key != null;
  }

  async function count() {
    const d = await db();
    const tx = d.transaction(STORE, "readonly");
    return idbReq(tx.objectStore(STORE).count());
  }

  async function dueCount(now) {
    const t = now || Date.now();
    const d = await db();
    const tx = d.transaction(STORE, "readonly");
    const idx = tx.objectStore(STORE).index("by_due");
    return idbReq(idx.count(IDBKeyRange.upperBound(t)));
  }

  // Cards whose due time has passed, soonest-due first. limit <= 0 means all.
  async function due(now, limit) {
    const t = now || Date.now();
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, "readonly");
      const idx = tx.objectStore(STORE).index("by_due");
      const out = [];
      const cursorReq = idx.openCursor(IDBKeyRange.upperBound(t), "next");
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c) return;
        out.push(c.value);
        if (limit && limit > 0 && out.length >= limit) return;
        c.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve(out);
      tx.onerror = () => reject(tx.error);
    });
  }

  // Every card, newest-saved first.
  async function list() {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, "readonly");
      const out = [];
      const cursorReq = tx.objectStore(STORE).openCursor();
      cursorReq.onsuccess = () => {
        const c = cursorReq.result;
        if (!c) return;
        out.push(c.value);
        c.continue();
      };
      cursorReq.onerror = () => reject(cursorReq.error);
      tx.oncomplete = () => resolve(out.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
      tx.onerror = () => reject(tx.error);
    });
  }

  // Grade a review: correct -> promote (correct ON box 5 graduates the card),
  // miss -> back to box 1 (and back into rotation if it had graduated).
  // Returns the updated card, or null if it no longer exists.
  async function grade(dedupkey, correct, now) {
    const t = now || Date.now();
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const getReq = store.get(dedupkey);
      let result = null;
      getReq.onsuccess = () => {
        const rec = getReq.result;
        if (!rec) return;
        if (correct) {
          if (rec.learnedAt || (rec.box || 1) >= MAX_BOX) {
            rec.learnedAt = rec.learnedAt || t;
          } else {
            rec.box = (rec.box || 1) + 1;
          }
          rec.reps = (rec.reps || 0) + 1;
        } else {
          rec.box = 1;
          rec.learnedAt = 0;
          rec.lapses = (rec.lapses || 0) + 1;
        }
        rec.lastReviewedAt = t;
        rec.due = rec.learnedAt ? NEVER_DUE : t + intervalFor(rec.box);
        store.put(rec);
        result = rec;
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  // Search + pagination over the full list, for the options manager. Returns
  // { items, matching, total, learned }: `items` is the requested page of
  // search matches (newest-saved first), `matching` the match count, `total`
  // and `learned` count all cards regardless of the search. One full walk —
  // fine in the background even at tens of thousands of cards.
  async function query(filter, opts) {
    const search = ((filter && filter.search) || "").toLowerCase();
    const offset = (opts && opts.offset) || 0;
    const limit = (opts && opts.limit) || 0;
    const all = await list();
    let learned = 0;
    for (const c of all) if (c.learnedAt) learned += 1;
    const matched = search
      ? all.filter(c => `${c.text}\n${c.translation}`.toLowerCase().includes(search))
      : all;
    const items = limit > 0 ? matched.slice(offset, offset + limit) : matched.slice(offset);
    return { items, matching: matched.length, total: all.length, learned };
  }

  async function clearAll() {
    const d = await db();
    const tx = d.transaction(STORE, "readwrite");
    tx.objectStore(STORE).clear();
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  root.HawkCards = {
    BOXES, MAX_BOX, NEVER_DUE,
    save, remove, has,
    count, dueCount, due, list, query, grade, clearAll
  };
})(typeof self !== "undefined" ? self : globalThis);
