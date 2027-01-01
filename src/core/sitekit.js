"use strict";

// Hawk Bilingual — shared site-adapter kit (isolated world).
//
// nf-subs.js began as an adapted copy of pv-subs.js, and every fix to their
// common scaffolding had to be applied to both files by hand — drift was a
// matter of time (the two hashCues copies had already forked separators,
// which silently splits the MT cue cache). This module is the shared home
// for the layer the adapters must keep in lockstep:
//
//   - DOM/messaging helpers (el / sendMsg / mkErr)
//   - language + track labeling (baseLang / isForced / trackLabel / fmtMs)
//   - track & pair resolution over the site's captured track list
//     (specFromValue / findTrackIndex / resolvePair / defaultPair) and the
//     remembered-pair persistence (persistPair / forgetPair) — the
//     blLastPairs schema lives HERE, once
//   - the page-world fetch relay (relayFetch / fetchBody) — a JSON-string
//     CustomEvent protocol both page scripts implement
//   - the MT client (fnv1a / hashCues / nextChunk / translateInto): cue
//     hashing and chunk sizing feed core/mt.js's cache keys and must never
//     differ per site
//   - checkSpanAgreement (mismatched-cut warning)
//
// UI scaffolding (chooser panel, player button, overlay mounting) still
// lives per adapter. Wrapped in an IIFE: every core/ and sites/ script
// shares this extension's isolated world.
//
// HawkBL.kit(cfg) -> kit object. cfg:
//   site               "pv" | "nf" — MT cache + blLastPairs key
//   fetchEvent         CustomEvent name the page script answers on
//   fetchRequestEvent  CustomEvent name the page script listens on
//   tracks()           current entry's track array ([] before capture)
//   settings()         live settings object (may be null)
//   sdhTag             append " (SDH)" to labels from the track's type field
//   log(...args)       adapter's DEBUG logger (optional)
(() => {

globalThis.HawkBL = globalThis.HawkBL || {};

const NETWORK_ERR = "Couldn't load the subtitle file — check your connection and try again.";

globalThis.HawkBL.kit = function (cfg) {
  const log = cfg.log || (() => {});

  // ---------- DOM / messaging helpers ----------

  function el(tag, props, ...children) {
    const node = document.createElement(tag);
    if (props) {
      for (const k in props) {
        const v = props[k];
        if (v == null || v === false) continue;
        if (k === "class") node.className = v;
        else node.setAttribute(k, String(v));
      }
    }
    for (const c of children.flat()) {
      if (c == null || c === false) continue;
      if (typeof c === "string" || typeof c === "number") node.appendChild(document.createTextNode(String(c)));
      else node.appendChild(c);
    }
    return node;
  }

  function sendMsg(msg) {
    return new Promise(resolve => {
      if (!chrome.runtime?.id) { resolve({ ok: false, code: "RELOAD" }); return; }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          if (err) resolve({ ok: false, code: "RUNTIME", message: err.message || "Unavailable" });
          else resolve(res);
        });
      } catch (e) {
        resolve({ ok: false, code: "RUNTIME", message: e?.message });
      }
    });
  }

  function mkErr(message) {
    const e = new Error(message);
    e.hawkMsg = message;
    return e;
  }

  // ---------- language / track labels ----------

  function baseLang(code) {
    return String(code || "").toLowerCase().replace(/_/g, "-").split("-")[0];
  }

  function isForced(t) {
    return /forced/i.test(t.type || "") || /forced/i.test(t.displayName || "");
  }

  function trackLabel(t) {
    let label = t.displayName || t.languageCode || "Track";
    if (isForced(t) && !/forced/i.test(label)) label += " (forced)";
    // Amazon type strings carry sdh/caption markers the display name omits;
    // Netflix display names already say "(CC)", so nf turns this tag off.
    else if (cfg.sdhTag && /sdh|caption/i.test(t.type || "") && !/sdh|caption/i.test(label)) label += " (SDH)";
    return label;
  }

  function fmtMs(ms) {
    const s = Math.round(ms / 1000);
    return Math.floor(s / 60) + "m" + String(s % 60).padStart(2, "0") + "s";
  }

  // ---------- track / pair resolution ----------

  function specFromValue(val) {
    if (val === "file:") return { file: true };
    if (val.startsWith("mt:")) return { mt: val.slice(3) };
    const t = cfg.tracks()[Number(val.slice(2))];
    return t ? { code: t.languageCode, type: t.type || "" } : null;
  }

  function findTrackIndex(spec) {
    if (!spec || !spec.code) return -1;
    const tracks = cfg.tracks();
    const want = baseLang(spec.code);
    let i = tracks.findIndex(t => t.languageCode === spec.code && (t.type || "") === (spec.type || ""));
    if (i < 0) i = tracks.findIndex(t => baseLang(t.languageCode) === want && !isForced(t));
    if (i < 0) i = tracks.findIndex(t => baseLang(t.languageCode) === want);
    return i;
  }

  function resolvePair(rem) {
    if (!rem || !rem.a || !rem.b) return null;
    if (rem.b.file) return null; // a loaded file can't be re-resolved on a new video
    const ai = findTrackIndex(rem.a);
    if (ai < 0) return null;
    let b;
    if (rem.b.mt) {
      b = "mt:" + rem.b.mt;
    } else {
      const bi = findTrackIndex(rem.b);
      if (bi < 0) return null;
      b = "t:" + bi;
    }
    return { a: "t:" + ai, b };
  }

  function defaultPair() {
    const remembered = resolvePair(cfg.settings()?.blLastPairs?.[cfg.site]);
    if (remembered) return remembered;
    const tracks = cfg.tracks();
    // Top line: an original, non-forced track (forced tracks are only the
    // burned-in foreign-dialogue snippets).
    let ai = tracks.findIndex(t => !isForced(t));
    if (ai < 0) ai = 0;
    const want = baseLang(cfg.settings()?.targetLang || "en");
    // Bottom line: prefer the title's own human subtitles in the target
    // language; fall back to machine translation only when it lacks them.
    const bi = tracks.findIndex((t, i) =>
      i !== ai && baseLang(t.languageCode) === want && !isForced(t));
    const b = bi >= 0 ? "t:" + bi : "mt:" + (cfg.settings()?.targetLang || "en");
    return { a: "t:" + ai, b };
  }

  function persistPair(aVal, bVal) {
    const pair = { a: specFromValue(aVal), b: specFromValue(bVal) };
    const s = cfg.settings();
    const map = Object.assign({}, s?.blLastPairs || {});
    map[cfg.site] = pair;
    if (s) s.blLastPairs = map;
    sendMsg({ action: "setSettings", values: { blLastPairs: map } });
  }

  function forgetPair() {
    const s = cfg.settings();
    const map = Object.assign({}, s?.blLastPairs || {});
    delete map[cfg.site];
    if (s) s.blLastPairs = map;
    sendMsg({ action: "setSettings", values: { blLastPairs: map } });
  }

  // ---------- page-relay fetching ----------

  // Full subtitle bodies run to hundreds of KB and these SPA tabs live for
  // whole seasons — cap the cache with insert-order eviction.
  const BODY_CACHE_MAX = 12;
  const bodyCache = new Map();
  let fetchSeq = 0;

  function relayFetch(url) {
    return new Promise(resolve => {
      const id = "h" + cfg.site + (++fetchSeq);
      let done = false;
      const finish = (body) => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        document.removeEventListener(cfg.fetchEvent, onFetch);
        resolve(body);
      };
      const onFetch = (e) => {
        let msg = null;
        try { msg = JSON.parse(e.detail); } catch { return; }
        if (msg && msg.id === id) finish(msg.status >= 200 && msg.status < 300 ? (msg.body || "") : "");
      };
      const timer = window.setTimeout(() => finish(""), 12000);
      document.addEventListener(cfg.fetchEvent, onFetch);
      document.dispatchEvent(new CustomEvent(cfg.fetchRequestEvent, {
        detail: JSON.stringify({ id, url })
      }));
    });
  }

  async function fetchBody(url, signal) {
    if (bodyCache.has(url)) return bodyCache.get(url);
    let body = "";
    // Try the isolated world first; the subtitle CDN's CORS headers may or
    // may not admit the extension origin, so fall back to a page-context
    // fetch relayed through the site's MAIN-world script.
    try {
      const res = await fetch(url, { signal, credentials: "omit" });
      if (res.ok) body = await res.text();
    } catch (e) {
      if (e && e.name === "AbortError") throw e;
    }
    if (!body && !signal.aborted) body = await relayFetch(url);
    if (signal.aborted) throw mkErr(NETWORK_ERR);
    if (!body) throw mkErr(NETWORK_ERR);
    bodyCache.set(url, body);
    if (bodyCache.size > BODY_CACHE_MAX) bodyCache.delete(bodyCache.keys().next().value);
    return body;
  }

  // ---------- MT client ----------

  function fnv1a(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return h.toString(36);
  }

  // Identifies a cue list for core/mt.js's per-title cache records. NUL
  // separators (written as escapes — raw NULs in source made tools treat the
  // file as binary) can't collide with subtitle text. Unifying the two
  // adapters' hashes invalidates srcHash for titles cached under the old
  // space-separated Netflix hash — a one-time re-translation.
  function hashCues(cues) {
    let total = 0;
    for (const c of cues) total += c.text.length;
    const first = cues[0] ? cues[0].text : "";
    const last = cues.length ? cues[cues.length - 1].text : "";
    return cues.length + ":" + fnv1a(first + "\u0000" + last + "\u0000" + total);
  }

  // A provider can answer "OK" with some or all of the lines blank (Google's
  // batch endpoint, measured 2026-12: up to all 40, and the same lines come
  // back fine moments later). A blank line stays pending and is asked again in
  // a smaller chunk after a growing pause; meanwhile other lines go ahead.
  const BLANK_RETRY_MS = [1500, 3000, 6000, 12000, 24000];
  const BLANK_CHUNK = 10;
  // This many fully blank answers in a row: the provider isn't translating.
  const BLANK_STREAK_MAX = 12;

  // The next request-sized chunk (≤40 cues / ≤3500 chars) of the cues still
  // `pending` (a Set of indexes): from the playhead forward, then wrapping to
  // the start, so the text nearest the viewer appears first. `retry` maps a
  // cue that came back blank to { n, at }: skipped until `at`, and never mixed
  // with first-time cues. Null when none can be sent now.
  function nextChunk(cues, tMs, pending, retry, now) {
    if (!pending.size) return null;
    const n = cues.length;
    const start = Math.max(0, HawkBL.align.seekIndex(cues, tMs));
    const chunk = [];
    let chars = 0, max = 40;
    for (let k = 0; k < n; k++) {
      const idx = (start + k) % n;
      if (!pending.has(idx)) continue;
      const again = retry && retry.get(idx);
      if (again && again.at > now) continue;
      if (!chunk.length) max = again ? BLANK_CHUNK : 40;
      else if (!!again !== (max === BLANK_CHUNK)) continue;
      const len = cues[idx].text.length + 1;
      if (chunk.length && (chunk.length >= max || chars + len > 3500)) break;
      chunk.push(idx); chars += len;
    }
    return chunk.length ? chunk : null;
  }

  // tMs may be a function returning the live playhead: each chunk is then
  // picked from where the viewer is now, so a jump into an untranslated part
  // is served next instead of after everything before it. `from` skips the
  // cues before that index (they already have a translation); lineA stays the
  // whole track so the cache record is the same one a full run uses.
  //
  // Fill lineB in place via bl.translateCues, playhead-first. The overlay is
  // already mounted showing blank B lines; `refresh()` repaints after each
  // chunk lands, `onError(msg)` surfaces a failed chunk (the loop stops —
  // the background reports rate limits and provider errors per chunk).
  async function translateInto({ lineA, lineB, srcLang, targetLang, titleId, tMs, from, signal, refresh, onError }) {
    const key = {
      site: cfg.site,
      titleId: titleId || "",
      srcLang: baseLang(srcLang) || "auto",
      targetLang
    };
    const srcHash = hashCues(lineA);
    const playhead = typeof tMs === "function" ? tMs : () => tMs || 0;
    const pending = new Set();
    for (let i = from || 0; i < lineA.length; i++) pending.add(i);
    log("MT: translating", lineA.length, "cues", key.srcLang, "→", targetLang,
        "from cue", from || 0, "title", String(key.titleId).slice(0, 40));
    const retry = new Map();
    let done = 0, givenUp = 0, blankStreak = 0;
    while (pending.size) {
      if (signal.aborted) { log("MT aborted after", done, "chunks"); return; }
      const chunk = nextChunk(lineA, playhead(), pending, retry, Date.now());
      if (!chunk) { // only lines waiting for their next try are left
        await new Promise(r => window.setTimeout(r, 500));
        continue;
      }
      const res = await sendMsg({
        action: "bl.translateCues",
        key, srcHash,
        cues: chunk.map(i => ({ i, text: lineA[i].text }))
      });
      if (signal.aborted) { log("MT aborted after", done, "chunks"); return; }
      if (!res || !res.ok) {
        const msg = (res && res.message) || "Translation failed. Check the provider in Options.";
        log("MT chunk", done + 1, "FAILED:", (res && res.code) || "?", msg);
        onError(msg);
        return;
      }
      const got = new Map((res.cues || []).map(c => [c.i, c.text]));
      let filled = 0;
      for (const i of chunk) {
        const text = got.get(i);
        if (text && text.trim()) {
          if (lineB[i]) lineB[i].text = text;
          filled++;
        } else if (/[\p{L}\p{N}]/u.test(lineA[i].text)) {
          const n = retry.has(i) ? retry.get(i).n + 1 : 0;
          if (n < BLANK_RETRY_MS.length) {
            retry.set(i, { n, at: Date.now() + BLANK_RETRY_MS[n] });
            continue; // stays pending
          }
          givenUp++;
        } else {
          filled++; // nothing to translate ("♪"), so a blank is an answer
        }
        pending.delete(i);
        retry.delete(i);
      }
      done++;
      blankStreak = filled ? 0 : blankStreak + 1;
      if (blankStreak >= BLANK_STREAK_MAX) {
        log("MT stopped:", blankStreak, "blank answers in a row");
        onError("The translation provider keeps returning blank lines. Turn bilingual subtitles off and on to try again, or switch provider in Options.");
        return;
      }
      // A bad spell can last many seconds: slow down instead of burning
      // through the streak (12 answers then span ~50s).
      if (blankStreak) await new Promise(r => window.setTimeout(r, Math.min(5000, 1000 * blankStreak)));
      if (done === 1 || !pending.size || done % 10 === 0) {
        log("MT progress:", done, "chunks,", pending.size, "cues left");
      }
      refresh();
    }
    if (givenUp) {
      log("MT finished with", givenUp, "lines left blank by the provider");
      onError(`The translation provider left ${givenUp} ${givenUp === 1 ? "line" : "lines"} blank. Turn bilingual subtitles off and on to try again.`);
    }
  }

  // ---------- sanity warning ----------

  // Two tracks timed to the same video should span roughly the same range. A
  // big disagreement means one file parsed with the wrong time base or was
  // authored against a different cut — either way the pairing will look like
  // text from a different scene, so tell the user instead of failing
  // silently. Fires AFTER the overlay mounted successfully, so the adapter's
  // onWarn must surface it without knocking the button out of its "on" state.
  function checkSpanAgreement(cuesA, cuesB, onWarn) {
    const endA = cuesA[cuesA.length - 1].end, endB = cuesB[cuesB.length - 1].end;
    const diff = Math.abs(endA - endB);
    if (diff > 180000 && Math.max(endA, endB) > Math.min(endA, endB) * 1.1) {
      console.warn("[hawk-bl " + cfg.site + "] track spans disagree:",
        "A ends", fmtMs(endA), "vs B ends", fmtMs(endB));
      onWarn(`These two tracks seem timed to different versions of the video (one ends at ${fmtMs(endA)}, the other at ${fmtMs(endB)}). The bottom line may not match — try a different track.`);
    }
  }

  return {
    el, sendMsg, mkErr,
    baseLang, isForced, trackLabel, fmtMs,
    specFromValue, findTrackIndex, resolvePair, defaultPair, persistPair, forgetPair,
    relayFetch, fetchBody,
    fnv1a, hashCues, nextChunk, translateInto,
    checkSpanAgreement,
    NETWORK_ERR
  };
};

})();
