"use strict";

// Settings schema (chrome.storage.local). All fields optional; defaults live here.
const SETTINGS_KEYS = [
  "provider", "targetLang", "bubbleMode", "bubbleStyle", "bubbleAutoCloseSec",
  "autoFillSelection", "popupTheme", "pdfViewer", "savedWordsEnabled",
  "ytSubsEnabled", "ytSubsLastPair", "ytSubsFontScale",
  "blEnabled", "blFontScale", "blLastPairs",
  "dictLevel", "dictFontScale",
  "historyEnabled", "historyPromptDismissed", "historyBannerViews",
  "historyRetentionDays", "historyMaxEntries",
  "deeplKey", "azureKey", "azureRegion", "myMemoryEmail",
  "libreEndpoint", "libreKey"
];

const PDF_DNR_RULE_ID = 1001;

// YouTube bilingual subtitles: network-layer tee of the player's own
// timedtext responses. Firefox-only in practice — filterResponseData does not
// exist in Chromium (where yt-page.js's page-world hooks capture instead);
// it is needed here because Firefox runs MAIN-world content scripts after the
// player has already captured its fetch/XHR references, so page-world hooks
// never see the player's caption requests.
const YT_TT_LOG = []; // { v, lang, kind, tlang, body, refused, at }

// Google's "Sorry... automated queries" page (HTTP 429), served instead of a
// track when YouTube throttles this browser — on Firefox, mostly for
// auto-translations (tlang). Same test as yt-page.js's isRefusedBody.
function ytIsRefusedBody(body) {
  return /^\s*<(!doctype\s+html|html)[\s>]/i.test(body || "");
}

// msg.since: only refusals logged at or after it count (the caller's attempt
// start), so an old refusal can't fail a retry made after the throttle lifts.
function ytCaptionsFind(list, msg) {
  const want = { v: msg.v || "", lang: msg.lang || "", kind: msg.kind || "", tlang: msg.tlang || "" };
  let loose = null, sawEmpty = false, sawRefused = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const t = list[i];
    if (t.v !== want.v) continue; // never serve another video's captions
    const exact = want.tlang
      ? (t.tlang === want.tlang && t.lang === want.lang && t.kind === want.kind)
      : (t.lang === want.lang && t.kind === want.kind && !t.tlang);
    const looseMatch = !exact && want.tlang && t.tlang === want.tlang;
    if (!exact && !looseMatch) continue;
    if (t.refused) {
      if (exact && (t.at || 0) >= (msg.since || 0)) sawRefused = true;
      continue;
    }
    // An empty body means the player's own request was stonewalled —
    // YouTube is limiting this session, not just us.
    if (!t.body) { sawEmpty = true; continue; }
    if (exact) return { ok: true, body: t.body };
    if (!loose) loose = t;
  }
  // A tlang body from a different base track has different cue timing; only
  // hand it out when the caller has given up on an exact match.
  if (loose && msg.loose) return { ok: true, body: loose.body };
  return { ok: false, body: "", gated: sawEmpty && !sawRefused, refused: sawRefused };
}

// Requests the tee has seen start but not finish. `pending` tells the content
// script to keep waiting instead of re-driving the player, which would cancel
// the request (a long video's auto-translation takes seconds).
const YT_TT_PENDING = new Set(); // { v, lang, kind, tlang, at }
const YT_TT_PENDING_MAX_MS = 45000;

function ytCaptionsPending(set, msg, now) {
  for (const t of set) {
    if (now - t.at > YT_TT_PENDING_MAX_MS) { set.delete(t); continue; }
    if (t.v === (msg.v || "") && t.lang === (msg.lang || "") &&
        t.kind === (msg.kind || "") && t.tlang === (msg.tlang || "")) return true;
  }
  return false;
}

function ytCaptionsGet(msg) {
  const hit = ytCaptionsFind(YT_TT_LOG, msg);
  if (!hit.ok) hit.pending = ytCaptionsPending(YT_TT_PENDING, msg, Date.now());
  return hit;
}

try {
  chrome.webRequest.onBeforeRequest.addListener((details) => {
    let filter;
    try { filter = chrome.webRequest.filterResponseData(details.requestId); } catch { return; }
    const pq = new URL(details.url).searchParams;
    const pend = {
      v: pq.get("v") || "", lang: pq.get("lang") || "",
      kind: pq.get("kind") || "", tlang: pq.get("tlang") || "", at: Date.now()
    };
    YT_TT_PENDING.add(pend);
    const chunks = [];
    filter.ondata = (ev) => { chunks.push(new Uint8Array(ev.data)); filter.write(ev.data); };
    filter.onstop = () => {
      YT_TT_PENDING.delete(pend);
      try { filter.close(); } catch { /* already closed */ }
      try {
        let len = 0;
        for (const c of chunks) len += c.length;
        const all = new Uint8Array(len);
        let off = 0;
        for (const c of chunks) { all.set(c, off); off += c.length; }
        const q = new URL(details.url).searchParams;
        const body = new TextDecoder().decode(all);
        const refused = ytIsRefusedBody(body);
        YT_TT_LOG.push({
          v: q.get("v") || "",
          lang: q.get("lang") || "",
          kind: q.get("kind") || "",
          tlang: q.get("tlang") || "",
          body: refused ? "" : body,
          refused,
          at: Date.now()
        });
        if (YT_TT_LOG.length > 12) YT_TT_LOG.shift();
        // Mirror to storage.session: this event page can be torn down between
        // the capture and the content script's query, wiping YT_TT_LOG.
        const entry = YT_TT_LOG[YT_TT_LOG.length - 1];
        chrome.storage.session?.get("ytTT", (data) => {
          void chrome.runtime.lastError;
          const list = ((data && data.ytTT) || []).concat([entry]);
          while (list.length > 12) list.shift();
          // storage.session's quota is ~10MB and a json3 body alone can run
          // to megabytes: evict oldest entries past a byte budget, and if the
          // write still fails retry with only the newest capture — it's the
          // one the content script is about to ask for.
          let bytes = list.reduce((n, e) => n + (e.body || "").length, 0);
          while (list.length > 1 && bytes > 6 * 1024 * 1024) {
            bytes -= (list[0].body || "").length;
            list.shift();
          }
          chrome.storage.session.set({ ytTT: list }, () => {
            if (chrome.runtime.lastError && list.length > 1) {
              chrome.storage.session.set({ ytTT: [entry] }, () => { void chrome.runtime.lastError; });
            }
          });
        });
      } catch { /* never break the request */ }
    };
    filter.onerror = () => {
      YT_TT_PENDING.delete(pend);
      try { filter.disconnect(); } catch { /* ignore */ }
    };
  }, { urls: ["https://www.youtube.com/api/timedtext*"] }, ["blocking"]);
} catch { /* Chromium: blocking webRequest unavailable */ }

// ---------- Prime Video resource capture (Firefox network tee) ----------
//
// Same idea as the YouTube tee above, for Prime Video's bilingual subtitles
// (sites/pv/). filterResponseData does not exist in Chromium (there
// pv-page.js's page-world hooks capture instead). On Firefox the player's XHR
// is issued before our MAIN-world script can wrap fetch/XHR, so this
// network-layer tee is the primary source. Entries mirror pv-page.js's shape.
const PV_RES_LOG = []; // { titleId, materialType, when, subtitleUrls }

function pvSubsFrom(data) {
  const r = data && data.timedTextUrls && data.timedTextUrls.result;
  if (r && Array.isArray(r.subtitleUrls)) return r.subtitleUrls;
  if (data && Array.isArray(data.subtitleUrls)) return data.subtitleUrls;
  return null;
}

function pvStr(...vals) {
  for (const v of vals) if (typeof v === "string" && v) return v;
  return "";
}

// Stitched-playlist metadata for ads-plan streams — see the identical
// timelineFromPlaylist in sites/pv/pv-page.js for the format notes. Both
// capture paths must attach it, whichever one wins.
function pvTimelineFromPlaylist(data) {
  try {
    const r = data && data.vodPlaylistedPlaybackUrls && data.vodPlaylistedPlaybackUrls.result;
    const pl = r && r.playbackUrls && r.playbackUrls.intraTitlePlaylist;
    if (!Array.isArray(pl) || pl.length < 2) return null;
    const fixed = [];
    let adSlots = 0;
    pl.forEach((it, idx) => {
      const s = it && it.startMs, e = it && it.endMs;
      if (Number.isFinite(s) && Number.isFinite(e) && e > s) fixed.push({ idx, startMs: s, endMs: e });
      else adSlots++;
    });
    if (!fixed.length) return null;
    let best = null;
    for (const head of fixed) {
      if (head.startMs !== 0) continue;
      const chain = [head];
      for (;;) {
        const tail = chain[chain.length - 1];
        const next = fixed.find(f => f.idx > tail.idx && f.startMs === tail.endMs);
        if (!next) break;
        chain.push(next);
      }
      if (!best || chain[chain.length - 1].endMs > best[best.length - 1].endMs) best = chain;
    }
    if (!best) return null;
    const chainIdx = new Set(best.map(f => f.idx));
    let leadMs = 0;
    for (const f of fixed) {
      if (!chainIdx.has(f.idx) && f.idx < best[0].idx) leadMs += f.endMs - f.startMs;
    }
    // Media-clock position where the pre-roll pod starts: the fixed material
    // (bumpers) played ahead of the first pre-feature ad slot. Only declared
    // when the pre-feature ad slots are contiguous — one pod — so a watch that
    // joins mid-pod can't mistake a second pod for the first.
    const fixedAt = new Map(fixed.map(f => [f.idx, f]));
    let preRollAtMs = null, pos = 0, podEnded = false;
    for (let idx = 0; idx < best[0].idx; idx++) {
      const f = fixedAt.get(idx);
      if (f) { pos += f.endMs - f.startMs; if (preRollAtMs != null) podEnded = true; }
      else if (preRollAtMs == null) preRollAtMs = pos;
      else if (podEnded) { preRollAtMs = null; break; }
    }
    const boundaries = best.slice(1).map(f => f.startMs);
    // The chain's end is the total FEATURE content runtime. It bounds the
    // content clock and, with video.duration, the stream's whole ad load —
    // both used as sanity invariants on the reconstructed offset.
    const runtimeMs = best[best.length - 1].endMs;
    if (!leadMs && !boundaries.length && !adSlots) return null;
    return { leadMs, runtimeMs, boundaries, adSlots, preRollAtMs };
  } catch { return null; }
}

function pvEntryFromBody(url, bodyText) {
  let data;
  try { data = JSON.parse(bodyText); } catch { return null; }
  const subs = pvSubsFrom(data);
  if (!subs || !subs.length) return null;
  let q = null;
  try { q = new URL(url).searchParams; } catch { /* keep null */ }
  const subtitleUrls = subs.map((s, i) => ({
    languageCode: pvStr(s.languageCode, s.langCode),
    url: pvStr(s.url),
    displayName: pvStr(
      s.displayNames && s.displayNames[0] && s.displayNames[0].displayName,
      s.displayName, s.languageCode),
    type: pvStr(s.type, s.subtype),
    index: Number.isInteger(s.index) ? s.index : i
  })).filter(s => s.url);
  if (!subtitleUrls.length) return null;
  return {
    titleId: pvStr(q && q.get("titleId"), q && q.get("asin"), q && q.get("gti")),
    materialType: pvStr(q && q.get("videoMaterialType")),
    when: Date.now(),
    subtitleUrls,
    timeline: pvTimelineFromPlaylist(data)
  };
}

function pvNote(entry) {
  const dup = PV_RES_LOG.findIndex(e => e.titleId && e.titleId === entry.titleId);
  if (dup >= 0) PV_RES_LOG.splice(dup, 1);
  PV_RES_LOG.push(entry);
  while (PV_RES_LOG.length > 8) PV_RES_LOG.shift();
  // Mirror to storage.session: the event page can be torn down between capture
  // and the content script's query, wiping PV_RES_LOG.
  try {
    chrome.storage.session?.get("pvRes", (data) => {
      void chrome.runtime.lastError;
      const list = ((data && data.pvRes) || []).concat([entry]);
      while (list.length > 8) list.shift();
      chrome.storage.session.set({ pvRes: list });
    });
  } catch { /* session storage optional */ }
}

try {
  chrome.webRequest.onBeforeRequest.addListener((details) => {
    let filter;
    try { filter = chrome.webRequest.filterResponseData(details.requestId); } catch { return; }
    const chunks = [];
    filter.ondata = (ev) => { chunks.push(new Uint8Array(ev.data)); filter.write(ev.data); };
    filter.onstop = () => {
      try { filter.close(); } catch { /* already closed */ }
      try {
        let len = 0;
        for (const c of chunks) len += c.length;
        const all = new Uint8Array(len);
        let off = 0;
        for (const c of chunks) { all.set(c, off); off += c.length; }
        const entry = pvEntryFromBody(details.url, new TextDecoder().decode(all));
        if (entry) pvNote(entry);
      } catch { /* never break the request */ }
    };
    filter.onerror = () => { try { filter.disconnect(); } catch { /* ignore */ } };
  }, {
    urls: [
      "https://*/*GetVodPlaybackResources*",
      "https://*/*GetPlaybackResources*"
    ]
  }, ["blocking"]);
} catch { /* Chromium: blocking webRequest unavailable */ }

function pvResourcesGet(sendResponse) {
  if (PV_RES_LOG.length || !chrome.storage.session) {
    sendResponse({ ok: true, entries: PV_RES_LOG.slice() });
    return false;
  }
  chrome.storage.session.get("pvRes", (data) => {
    void chrome.runtime.lastError;
    sendResponse({ ok: true, entries: (data && data.pvRes) || [] });
  });
  return true;
}

function uiLangGuess() {
  try {
    const raw = chrome.i18n.getUILanguage ? chrome.i18n.getUILanguage() : "en";
    return (raw || "en").split("-")[0].toLowerCase();
  } catch { return "en"; }
}

async function loadSettings() {
  const stored = await new Promise(resolve =>
    chrome.storage.local.get(SETTINGS_KEYS, resolve)
  );
  return {
    provider:          stored.provider          || "google-gtx",
    targetLang:        stored.targetLang        || uiLangGuess(),
    bubbleMode:          stored.bubbleMode          || "instant",
    bubbleStyle:         stored.bubbleStyle         || "card",
    bubbleAutoCloseSec:  Number.isFinite(stored.bubbleAutoCloseSec) ? stored.bubbleAutoCloseSec : 9,
    autoFillSelection:   stored.autoFillSelection   !== false,
    popupTheme:          stored.popupTheme          || "auto",
    pdfViewer:           stored.pdfViewer           === true,
    savedWordsEnabled:   stored.savedWordsEnabled   !== false,
    ytSubsEnabled:       stored.ytSubsEnabled       !== false,
    ytSubsLastPair:      stored.ytSubsLastPair      || null,
    ytSubsFontScale:     Number.isFinite(stored.ytSubsFontScale) ? stored.ytSubsFontScale : 1,
    blEnabled:           stored.blEnabled           !== false,
    blFontScale:         Number.isFinite(stored.blFontScale) ? stored.blFontScale : 1,
    blLastPairs:         stored.blLastPairs         || {},
    dictLevel:           stored.dictLevel           || "advanced",
    dictFontScale:       Number.isFinite(stored.dictFontScale) ? stored.dictFontScale : 1.2,
    historyEnabled:        stored.historyEnabled        !== false,
    historyPromptDismissed:stored.historyPromptDismissed === true,
    historyBannerViews:    Number.isFinite(stored.historyBannerViews) ? stored.historyBannerViews : 0,
    historyRetentionDays:  Number.isFinite(stored.historyRetentionDays) ? stored.historyRetentionDays : 30,
    historyMaxEntries:     Number.isFinite(stored.historyMaxEntries) ? stored.historyMaxEntries : 2000,
    deeplKey:          stored.deeplKey          || "",
    azureKey:          stored.azureKey          || "",
    azureRegion:       stored.azureRegion       || "global",
    myMemoryEmail:     stored.myMemoryEmail     || "",
    libreEndpoint:     stored.libreEndpoint     || "https://libretranslate.com/translate",
    libreKey:          stored.libreKey          || ""
  };
}

function buildProviderArgs(settings, override) {
  const provider = override?.provider || settings.provider;
  return {
    provider,
    key:      provider === "deepl"         ? settings.deeplKey
            : provider === "azure"         ? settings.azureKey
            : provider === "libretranslate" ? settings.libreKey
            : "",
    region:   provider === "azure" ? settings.azureRegion : undefined,
    email:    provider === "mymemory" ? settings.myMemoryEmail : undefined,
    endpoint: provider === "libretranslate" ? settings.libreEndpoint : undefined
  };
}

function validationMessage(v, providerLabel) {
  if (v.reason === "empty")       return "Nothing to translate.";
  if (v.reason === "no_letters")  return "No translatable text (only symbols or numbers).";
  if (v.reason === "too_long")
    return `Too long for ${providerLabel} (${v.chars}/${v.limit} chars). Try a different provider or shorten the text.`;
  return "Invalid input.";
}

const PROVIDER_LABELS = {
  "google-gtx":    "Google",
  "mymemory":      "MyMemory",
  "deepl":         "DeepL",
  "azure":         "Azure",
  "libretranslate":"LibreTranslate"
};

async function handleTranslate(req) {
  const settings = await loadSettings();
  const target = req.to || settings.targetLang;
  const source = req.from || "auto";
  const p = buildProviderArgs(settings, { provider: req.provider });

  const validation = HawkProviders.validateForProvider(req.text, p.provider);
  if (!validation.ok) {
    return {
      ok: false,
      code: "VALIDATION",
      message: validationMessage(validation, PROVIDER_LABELS[p.provider] || p.provider),
      triedProvider: p.provider,
      reason: validation.reason,
      limit: validation.limit,
      chars: validation.chars
    };
  }

  const result = await HawkProviders.translate({
    text: req.text, from: source, to: target, level: validation.level, ...p
  });
  const response = {
    ok: true,
    ...result,
    level: validation.level,
    dictCapable: HawkProviders.isDictCapable(p.provider),
    requestedProvider: p.provider
  };
  await maybeRecordHistory(settings, req, response, target, validation.level);
  return response;
}

async function maybeRecordHistory(settings, req, response, target, level) {
  if (!settings.historyEnabled) return;
  if (!req.url || !req.text || !response.text) return;
  if (response.text === req.text) return;
  if (!self.HawkSiteKey || !self.HawkHistory) return;
  const siteKey = self.HawkSiteKey.fromUrl(req.url);
  if (!siteKey) return;
  const from = response.detectedSource || req.from || "auto";
  try {
    const meta = await self.HawkHistory.record({
      dedupkey: self.HawkHistory.makeDedupkey(req.text, from, target),
      text: req.text,
      translation: response.text,
      from, to: target,
      provider: response.provider,
      level: level || null,
      siteKey,
      firstUrl: req.url, lastUrl: req.url,
      lastSeenAt: Date.now()
    });
    response.seenCount = meta.seenCount;
    response.firstSeenAt = meta.firstSeenAt;
    if (Math.random() < 0.01) {
      self.HawkHistory.prune({
        maxEntries: settings.historyMaxEntries,
        retentionDays: settings.historyRetentionDays
      }).catch(() => {});
    }
  } catch (e) {
    console.warn("[hawk-translate] history record failed:", e);
  }
}

// Transient playback state for "playTTSAudio" — deliberately not persisted:
// if the event page suspends, the audio dies with it and the next play
// starts clean.
let ttsPlayer = null;

// Report "stopped" ourselves: clearing src runs the media load algorithm,
// which drops the still-queued pause event, so the only event the element
// would fire is "error" — and lib/tts.js treats a failure as "fall back to
// speechSynthesis", talking over whoever just took the player.
function stopTTSPlayer() {
  if (ttsPlayer) {
    const audio = ttsPlayer;
    ttsPlayer = null;
    if (audio.hawkFinish) audio.hawkFinish({ ok: true, stopped: true });
    try { audio.pause(); } catch {}
    try { audio.src = ""; } catch {}
  }
}

async function fetchGoogleTTS(text, lang, slow) {
  if (!text) throw new Error("no text");
  if (text.length > 200) throw new Error("text too long for Google TTS");
  const u = new URL("https://translate.google.com/translate_tts");
  u.searchParams.set("ie", "UTF-8");
  u.searchParams.set("q", text);
  u.searchParams.set("tl", lang || "en");
  u.searchParams.set("client", "tw-ob");
  if (slow) u.searchParams.set("ttsspeed", "0.24");
  const res = await fetch(u.toString(), { credentials: "omit" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function syncPdfRedirectRule() {
  if (!chrome.declarativeNetRequest?.updateDynamicRules) return;
  const { pdfViewer } = await loadSettings();
  const removeRuleIds = [PDF_DNR_RULE_ID];
  const addRules = pdfViewer ? [{
    id: PDF_DNR_RULE_ID,
    priority: 1,
    action: {
      type: "redirect",
      redirect: {
        regexSubstitution: chrome.runtime.getURL("pdfjs/redirect.html") + "#\\0"
      }
    },
    condition: {
      regexFilter: "^https?://[^#]+\\.pdf(?:[?#].*)?$",
      resourceTypes: ["main_frame", "sub_frame"]
    }
  }] : [];
  try {
    await chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  } catch (e) {
    console.warn("[hawk-translate] failed to sync PDF DNR rule:", e);
  }
}

function siteKeyForUrl(url) {
  try { return (self.HawkSiteKey && self.HawkSiteKey.fromUrl(url)) || null; }
  catch { return null; }
}

async function loadSiteDisabled() {
  const data = await new Promise(r => chrome.storage.local.get("siteDisabled", r));
  return (data && data.siteDisabled) || {};
}

async function setSiteDisabled(key, disabled) {
  const map = await loadSiteDisabled();
  if (disabled) map[key] = true;
  else delete map[key];
  await new Promise(r => chrome.storage.local.set({ siteDisabled: map }, r));
}

function msg(key, fallback) {
  try { return chrome.i18n.getMessage(key) || fallback; } catch { return fallback; }
}

async function refreshTabBadge(tab) {
  if (!tab || typeof tab.id !== "number" || tab.id < 0) return;
  const key = siteKeyForUrl(tab.url || "");
  let disabled = false;
  if (key) {
    const map = await loadSiteDisabled();
    disabled = !!map[key];
  }
  try {
    chrome.action.setBadgeText({
      tabId: tab.id,
      text: disabled ? (msg("badgeOff", "off")) : ""
    });
  } catch {}
}

async function refreshMenuForTab(tab) {
  const key = siteKeyForUrl(tab?.url || "");
  if (!key) return;
  const map = await loadSiteDisabled();
  const disabled = !!map[key];
  if (menuReady) { try { await menuReady; } catch {} }
  try {
    await chrome.contextMenus.update("hawk-site-toggle", {
      title: disabled
        ? msg("menuEnableSite", "Enable Hawk Translate on this site")
        : msg("menuDisableSite", "Disable Hawk Translate on this site")
    });
  } catch {}
}

async function refreshTabUi(tab) {
  await refreshTabBadge(tab);
  await refreshMenuForTab(tab);
}

function refreshAllBadges() {
  chrome.tabs.query({}, (tabs) => {
    if (chrome.runtime.lastError) return;
    tabs.forEach(refreshTabBadge);
  });
}

function refreshActiveTabMenu() {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (chrome.runtime.lastError) return;
    if (tabs && tabs[0]) refreshMenuForTab(tabs[0]);
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (Object.prototype.hasOwnProperty.call(changes, "pdfViewer")) {
    syncPdfRedirectRule();
  }
  if (Object.prototype.hasOwnProperty.call(changes, "siteDisabled")) {
    refreshAllBadges();
    refreshActiveTabMenu();
  }
});

let menuReady = null;
function ensureContextMenu() {
  menuReady = new Promise((resolve) => {
    chrome.contextMenus.removeAll(() => {
      void chrome.runtime.lastError;
      chrome.contextMenus.create({
        id: "hawk-translate-selection",
        title: msg("menuTranslate", "Translate selection"),
        contexts: ["selection"]
      });
      chrome.contextMenus.create({
        id: "hawk-site-toggle",
        title: msg("menuDisableSite", "Disable Hawk Translate on this site"),
        contexts: ["page", "frame", "selection", "link", "image", "editable", "video", "audio"],
        documentUrlPatterns: ["http://*/*", "https://*/*"]
      }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    });
  });
  return menuReady;
}

function initBadge() {
  try { chrome.action.setBadgeBackgroundColor({ color: "#9a9a9a" }); } catch {}
}

async function pruneHistoryOnce() {
  if (!self.HawkHistory) return;
  try {
    const s = await loadSettings();
    await self.HawkHistory.prune({
      maxEntries: s.historyMaxEntries,
      retentionDays: s.historyRetentionDays
    });
  } catch (e) {
    console.warn("[hawk-translate] prune failed:", e);
  }
}

// Event pages (Firefox MV3) re-run top-level code on every wake, but
// onInstalled/onStartup only fire on install/browser-start. Recreate the
// menu here so it always exists when tab events trigger menu updates.
ensureContextMenu();

chrome.runtime.onInstalled.addListener(() => {
  ensureContextMenu();
  initBadge();
  syncPdfRedirectRule();
  refreshAllBadges();
  refreshActiveTabMenu();
  pruneHistoryOnce();
});
chrome.runtime.onStartup?.addListener(() => {
  ensureContextMenu();
  initBadge();
  syncPdfRedirectRule();
  refreshAllBadges();
  refreshActiveTabMenu();
  pruneHistoryOnce();
});

chrome.tabs.onActivated?.addListener(({ tabId }) => {
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError) return;
    refreshTabUi(tab);
  });
});

chrome.tabs.onUpdated?.addListener((_tabId, info, tab) => {
  if (info.status === "complete" || typeof info.url === "string") refreshTabUi(tab);
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "hawk-translate-selection") {
    if (!tab?.id) return;
    const text = info.selectionText || "";
    if (!text) return;
    const opts = typeof info.frameId === "number" ? { frameId: info.frameId } : undefined;
    chrome.tabs.sendMessage(tab.id, { action: "translateFromMenu", text }, opts, () => {
      void chrome.runtime.lastError;
    });
    return;
  }
  if (info.menuItemId === "hawk-site-toggle") {
    const url = tab?.url || info.pageUrl || "";
    const key = siteKeyForUrl(url);
    if (!key) return;
    const map = await loadSiteDisabled();
    await setSiteDisabled(key, !map[key]);
    if (tab) await refreshTabUi(tab);
    return;
  }
});

// Keyboard shortcuts, relayed to the active tab's content scripts:
// "translate-selection" translates the current selection (content.js);
// "toggle-dictation" starts/stops dictation practice on the video's
// subtitles (yt-subs.js / sites/pv/pv-subs.js). ("_execute_action" opens the
// popup and is handled by the browser, so it never reaches here.)
const COMMAND_ACTIONS = {
  "translate-selection": "hotkeyTranslateSelection",
  "toggle-dictation": "hotkeyDictation"
};

chrome.commands?.onCommand.addListener((command) => {
  const action = COMMAND_ACTIONS[command];
  if (!action) return;
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (chrome.runtime.lastError) return;
    const tab = tabs && tabs[0];
    if (!tab || typeof tab.id !== "number" || tab.id < 0) return;
    chrome.tabs.sendMessage(tab.id, { action }, () => {
      void chrome.runtime.lastError;
    });
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.action === "translate") {
    handleTranslate(msg)
      .then(sendResponse)
      .catch(err => sendResponse({
        ok: false,
        code: err.code || "UNKNOWN",
        message: err.message || String(err),
        triedProvider: msg.provider
      }));
    return true; // async response
  }

  if (msg.action === "getSettings") {
    loadSettings().then(sendResponse);
    return true;
  }

  if (msg.action === "setSettings") {
    chrome.storage.local.set(msg.values || {}, () => sendResponse({ ok: true }));
    return true;
  }

  if (msg.action === "ytCaptions.get") {
    const hit = ytCaptionsGet(msg);
    if (hit.ok || !chrome.storage.session) { sendResponse(hit); return false; }
    chrome.storage.session.get("ytTT", (data) => {
      void chrome.runtime.lastError;
      const found = ytCaptionsFind((data && data.ytTT) || [], msg);
      if (!found.ok) found.pending = hit.pending;
      sendResponse(found);
    });
    return true;
  }

  if (msg.action === "pvResources.get") {
    return pvResourcesGet(sendResponse);
  }

  if (msg.action === "bl.translateCues") {
    HawkMT.handleTranslateCues(msg)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, code: err.code || "UNKNOWN", message: err.message || String(err) }));
    return true;
  }

  if (msg.action === "bl.cacheClear") {
    HawkMT.dropMemo(); // don't let the in-memory record resurrect cleared data
    HawkMTCache.clear()
      .then(() => sendResponse({ ok: true }))
      .catch(err => sendResponse({ ok: false, message: err.message || String(err) }));
    return true;
  }

  if (msg.action === "bl.cacheStats") {
    HawkMTCache.stats()
      .then(s => sendResponse({ ok: true, ...s }))
      .catch(err => sendResponse({ ok: false, message: err.message || String(err) }));
    return true;
  }


  if (msg.action === "openOptionsPage") {
    try { chrome.runtime.openOptionsPage(); } catch {}
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === "fetchTTS") {
    fetchGoogleTTS(msg.text, msg.lang, !!msg.slow)
      .then(audio => sendResponse({ ok: true, audio }))
      .catch(err => sendResponse({ ok: false, message: err.message || String(err) }));
    return true;
  }

  // TTS playback in the extension context: content-script <audio> elements
  // are subject to the host page's CSP (a strict media-src blocks data:
  // MP3s), so lib/tts.js retries here. The event page is a real document
  // and can play audio directly. Responds when playback finishes.
  if (msg.action === "playTTSAudio") {
    stopTTSPlayer();
    const audio = new Audio("data:audio/mpeg;base64," + msg.audio);
    ttsPlayer = audio;
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (ttsPlayer === audio) ttsPlayer = null;
      sendResponse(res);
    };
    audio.hawkFinish = finish;
    audio.onended = () => finish({ ok: true });
    // A pause fires at the natural end of the media too, BEFORE "ended" —
    // only a pause short of the end means someone stopped us. Reporting the
    // end as "stopped" made lib/tts.js drop every chunk after the first.
    audio.onpause = () => finish(audio.ended ? { ok: true } : { ok: true, stopped: true });
    audio.onerror = () => finish({ ok: false, message: "audio failed" });
    audio.play().catch(e => finish({ ok: false, message: e.message || String(e) }));
    return true;
  }

  if (msg.action === "stopTTSAudio") {
    stopTTSPlayer();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action && msg.action.indexOf("history.") === 0) {
    handleHistoryMessage(msg)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, message: err.message || String(err) }));
    return true;
  }

  if (msg.action && msg.action.indexOf("cards.") === 0) {
    handleCardsMessage(msg)
      .then(sendResponse)
      .catch(err => sendResponse({ ok: false, message: err.message || String(err) }));
    return true;
  }

  return false;
});

async function handleHistoryMessage(msg) {
  if (!self.HawkHistory) return { ok: false, message: "history unavailable" };
  const h = self.HawkHistory;
  switch (msg.action) {
    case "history.list":
      return { ok: true, items: await h.list(msg.filter || {}, msg.opts || {}) };
    case "history.count":
      return { ok: true, count: await h.count(msg.filter || {}) };
    case "history.distinctSites":
      return { ok: true, sites: await h.distinctSites() };
    case "history.deleteById":
      await h.deleteById(msg.id);
      return { ok: true };
    case "history.deleteMatching":
      return { ok: true, deleted: await h.deleteMatching(msg.filter || {}) };
    case "history.clearAll":
      await h.clearAll();
      return { ok: true };
    case "history.estimateUsage":
      return { ok: true, ...(await h.estimateUsage()) };
    case "history.exportFiltered":
      return { ok: true, text: await h.exportFiltered(msg.format, msg.filter || {}) };
    case "history.prune": {
      const s = await loadSettings();
      const r = await h.prune({
        maxEntries: s.historyMaxEntries,
        retentionDays: s.historyRetentionDays
      });
      return { ok: true, ...r };
    }
    default:
      return { ok: false, message: "unknown history action" };
  }
}

// Map a saved card onto the record shape HawkHistory.formatRecords expects, so
// the existing exporters (Anki TSV, CSV, JSON, ...) work without duplication.
function cardToExportRecord(c) {
  return {
    text: c.text,
    translation: c.translation,
    from: c.from,
    to: c.to,
    seenCount: c.reps || 0,
    lastSeenAt: c.lastReviewedAt || c.createdAt || 0,
    siteKey: "",
    provider: "",
    level: ""
  };
}

async function handleCardsMessage(msg) {
  if (!self.HawkCards || !self.HawkHistory) return { ok: false, message: "cards unavailable" };
  const c = self.HawkCards;
  const keyFor = (m) => m.dedupkey || self.HawkHistory.makeDedupkey(m.text, m.from, m.to);
  switch (msg.action) {
    case "cards.save": {
      const r = await c.save({
        dedupkey: keyFor(msg),
        text: msg.text,
        translation: msg.translation,
        from: msg.from,
        to: msg.to,
        dict: msg.dict || null
      });
      return { ok: true, created: r.created };
    }
    case "cards.remove":
      await c.remove(keyFor(msg));
      return { ok: true };
    case "cards.has":
      return { ok: true, saved: await c.has(keyFor(msg)) };
    case "cards.count":
      return { ok: true, count: await c.count() };
    case "cards.dueCount":
      return { ok: true, count: await c.dueCount() };
    case "cards.due":
      return { ok: true, items: await c.due(Date.now(), msg.limit || 0) };
    case "cards.list":
      return { ok: true, items: await c.list() };
    case "cards.query":
      return {
        ok: true,
        ...(await c.query({ search: msg.search }, { offset: msg.offset, limit: msg.limit }))
      };
    case "cards.grade":
      return { ok: true, card: await c.grade(msg.dedupkey, !!msg.correct) };
    case "cards.clearAll":
      await c.clearAll();
      return { ok: true };
    case "cards.export": {
      const { items } = await c.query({ search: msg.search }, {});
      const text = self.HawkHistory.formatRecords(msg.format, items.map(cardToExportRecord));
      return { ok: true, text };
    }
    default:
      return { ok: false, message: "unknown cards action" };
  }
}
