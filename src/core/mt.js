"use strict";

// Hawk Bilingual — machine-translation pipeline (background).
//
// Serves the content script's `bl.translateCues` requests: consults the
// cache, translates only the cues that are missing, merges them back, and
// answers with translations for every requested cue index. Depends on globals
// declared in background.js (loadSettings, buildProviderArgs) — the event
// page loads all background scripts into one shared scope — and on
// HawkProviders (lib/providers.js) and HawkMTCache (core/mtcache.js).
// Rate limiting is the provider layer's job: lib/providers.js gates every
// google-gtx request (bubble, dictionary, and batch alike) behind one shared
// throttle/backoff, so this pipeline just asks and reports errors.
(() => {

function mtErrorMessage(e, provider) {
  if (e?.code === "NO_KEY") return e.message;
  // "REFUSED" (lib/providers.js) means every google-gtx client bucket turned
  // the request away. That is not a rate limit and does not clear by waiting,
  // so pass its own already-actionable wording through rather than promising
  // a recovery. Match on the code, not the text.
  if (e?.code === "REFUSED") return e.message;
  if (/\b429\b|captcha/i.test(e?.message || "")) {
    return "Translation is rate-limited right now — it should recover shortly, or switch provider in Options.";
  }
  return `Translation failed (${provider}). Check the provider settings in Options.`;
}

// A title's cues arrive as a burst of sequential chunk messages. Reloading
// settings and re-reading + rewriting the whole cache record on every chunk
// made the session's IndexedDB writes O(n²) in cue count, so memoize the
// active record (one title translates at a time) and flush it every
// FLUSH_EVERY dirty chunks plus a trailing debounce. An unflushed tail lost
// to event-page teardown just re-translates on the next request.
const FLUSH_EVERY = 5;
const FLUSH_DELAY_MS = 1500;
let memo = null; // { cacheKey, record, dirty, timer }

let settingsMemo = null;
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === "local") settingsMemo = null;
});

async function getSettingsCached() {
  if (!settingsMemo) settingsMemo = await loadSettings();
  return settingsMemo;
}

function flushMemo() {
  if (!memo) return;
  if (memo.timer) { clearTimeout(memo.timer); memo.timer = null; }
  if (!memo.dirty) return;
  memo.dirty = 0;
  const record = memo.record;
  record.cueCount = Object.keys(record.map).length;
  HawkMTCache.put(record).catch(() => { /* cache optional */ });
}

function dropMemo() {
  if (memo && memo.timer) clearTimeout(memo.timer);
  memo = null;
}

async function recordFor(cacheKey, key, srcHash, provider) {
  if (memo && memo.cacheKey === cacheKey && memo.record.srcHash === srcHash) {
    return memo.record;
  }
  flushMemo(); // switching titles — persist the previous one first
  let record = null;
  try { record = await HawkMTCache.get(cacheKey); } catch { /* cache optional */ }
  if (!record || record.srcHash !== srcHash) {
    record = {
      key: cacheKey, site: key.site || "pv", titleId: key.titleId || "",
      srcLang: key.srcLang || "auto", targetLang: key.targetLang, provider,
      map: {}, srcHash, cueCount: 0
    };
  }
  memo = { cacheKey, record, dirty: 0, timer: null };
  return record;
}

async function handleTranslateCues(msg) {
  const key = msg.key || {};
  const cues = Array.isArray(msg.cues) ? msg.cues : [];
  if (!cues.length || !key.targetLang) return { ok: true, cues: [] };

  const settings = await getSettingsCached();
  const args = buildProviderArgs(settings);
  const provider = args.provider;
  const cacheKey = [
    key.site || "pv", key.titleId || "", key.srcLang || "auto",
    key.targetLang, provider
  ].join("|");

  const record = await recordFor(cacheKey, key, msg.srcHash, provider);

  // "" marks a cue whose translation failed (batchSequential yields it so one
  // bad cue can't shift alignment) — treat it as missing so it retries.
  const missing = cues.filter(c => !record.map[c.i]);
  if (missing.length) {
    let translated;
    try {
      translated = await HawkProviders.translateBatch({
        texts: missing.map(c => c.text),
        from: key.srcLang || "auto",
        to: key.targetLang,
        ...args
      });
    } catch (e) {
      return { ok: false, code: e?.code || "MT", message: mtErrorMessage(e, provider) };
    }
    if (!Array.isArray(translated) || translated.length !== missing.length) {
      return { ok: false, code: "MT", message: "Translation returned an unexpected response." };
    }
    // Never persist "" — a failed cue cached as a valid translation would stay
    // blank on every re-watch until the user clears the MT cache.
    missing.forEach((c, k) => { if (translated[k]) record.map[c.i] = translated[k]; });
    if (memo && memo.record === record) {
      memo.dirty++;
      if (memo.dirty >= FLUSH_EVERY) flushMemo();
      else {
        if (memo.timer) clearTimeout(memo.timer);
        memo.timer = setTimeout(flushMemo, FLUSH_DELAY_MS);
      }
    } else {
      // Another title's burst took the memo while we awaited the provider
      // (e.g. two tabs translating) — persist this merge directly.
      record.cueCount = Object.keys(record.map).length;
      HawkMTCache.put(record).catch(() => { /* cache optional */ });
    }
  }

  return { ok: true, cues: cues.map(c => ({ i: c.i, text: record.map[c.i] ?? "" })) };
}

globalThis.HawkMT = { handleTranslateCues, dropMemo };

})();
