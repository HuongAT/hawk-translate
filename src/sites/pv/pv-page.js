"use strict";

// Hawk Bilingual — Prime Video page-world relay (world: MAIN, document_start).
//
// Two jobs, both impossible from the isolated world:
//
// 1. Subtitle track lists: the player asks GetVodPlaybackResources for its
//    playback resources, and the response carries timedTextUrls.result
//    .subtitleUrls — one plain-HTTPS TTML2/DFXP URL per language. We wrap
//    fetch/XHR to log every such response. When no request has been seen yet
//    (user hasn't pressed play, or the hooks installed too late), we fall
//    back to extracting the page's own playbackEnvelope from its
//    <script type="text/template"> blobs and issuing the POST ourselves.
//
// 2. TTML fetching: the subtitle CDN's CORS policy is written for the player,
//    not for extension origins, so the isolated world may not be able to read
//    the files. On request we fetch them here, in the page's own context.
//
// No chrome.* access here by design; everything crosses to the isolated
// world as JSON-string CustomEvents (object details do not cross the Firefox
// Xray boundary reliably).
(() => {
  if (window.__hawkBlPageLoaded) return;
  window.__hawkBlPageLoaded = true;

  const DEBUG = false; // flip to true to trace capture in the console
  const log = (...a) => { if (DEBUG) { try { console.log("[hawk-bl page]", ...a); } catch {} } };
  log("page-world script loaded on", location.href);

  const RES_EVENT = "hawk-bl-resources";
  const RES_REQUEST_EVENT = "hawk-bl-resources-request";
  const FETCH_EVENT = "hawk-bl-fetch";
  const FETCH_REQUEST_EVENT = "hawk-bl-fetch-request";
  const RES_MARKER = "GetVodPlaybackResources";
  const RES_MARKER_ALT = "GetPlaybackResources";

  // ---------- resources log ----------

  // { titleId, materialType, when, subtitleUrls: [{languageCode, url, displayName, type, index}] }
  const resLog = [];
  let lastReqTemplate = null; // { url, init } of the newest captured request, for envelope replays

  function isResUrl(url) {
    return typeof url === "string" &&
      (url.indexOf(RES_MARKER) !== -1 || url.indexOf(RES_MARKER_ALT) !== -1);
  }

  function subsFrom(data) {
    // Both shapes seen in the wild: nested under timedTextUrls.result, or flat.
    const r = data && data.timedTextUrls && data.timedTextUrls.result;
    if (r && Array.isArray(r.subtitleUrls)) return r.subtitleUrls;
    if (data && Array.isArray(data.subtitleUrls)) return data.subtitleUrls;
    return null;
  }

  function firstString(...vals) {
    for (const v of vals) if (typeof v === "string" && v) return v;
    return "";
  }

  // Ads-plan streams are served as a stitched playlist (intraTitlePlaylist):
  // ad slots (no fixed bounds — durations resolved at play time), fixed
  // bumpers (their own 0→N window, non-skippable), and the feature split into
  // parts whose startMs/endMs are CONTENT positions chaining 0 → runtime.
  // The media clock counts all stitched material while subtitle files count
  // only feature content, so the subtitle clock must subtract the stitched
  // extras. (The seek bar does NOT count ads — it counts the bumper as content
  // 0..leadMs; pv-subs.js determines that from evidence rather than assuming
  // it.) The static part comes from here: leadMs (fixed
  // non-feature material before the feature starts) and the feature-part
  // boundaries (exact content positions where playback resumes after each
  // mid-roll ad pod). Ad pod durations stay a live measurement.
  function timelineFromPlaylist(data) {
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
      // The feature chain: fixed items whose content windows chain 0 →
      // runtime. A leading bumper also starts at 0 but chains to nothing, so
      // prefer the chain reaching the farthest end.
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

  function noteResources(reqUrl, reqBody, bodyText) {
    try {
      let data;
      try { data = JSON.parse(bodyText); } catch { return; }
      const subs = subsFrom(data);
      if (!subs || !subs.length) return;

      let q = null;
      try { q = new URL(reqUrl, location.origin).searchParams; } catch { /* keep null */ }
      // The title id lives in the URL on older GET-style requests and inside
      // the JSON body (or nowhere visible) on envelope-style POSTs.
      let bodyTitle = "", bodyMaterial = "";
      if (reqBody && typeof reqBody === "string" && reqBody[0] === "{") {
        try {
          const rb = JSON.parse(reqBody);
          const gp = rb.globalParameters || {};
          bodyTitle = firstString(gp.titleId, gp.asin, rb.titleId, rb.asin);
          bodyMaterial = firstString(gp.videoMaterialType, rb.videoMaterialType);
        } catch { /* opaque body */ }
      }
      const entry = {
        titleId: firstString(q && q.get("titleId"), q && q.get("asin"), q && q.get("gti"), bodyTitle),
        materialType: firstString(q && q.get("videoMaterialType"), bodyMaterial),
        when: Date.now(),
        subtitleUrls: subs.map((s, i) => ({
          languageCode: firstString(s.languageCode, s.langCode),
          url: firstString(s.url),
          displayName: firstString(
            s.displayNames && s.displayNames[0] && s.displayNames[0].displayName,
            s.displayName, s.languageCode),
          type: firstString(s.type, s.subtype),
          index: Number.isInteger(s.index) ? s.index : i
        })).filter(s => s.url),
        timeline: timelineFromPlaylist(data)
      };
      if (!entry.subtitleUrls.length) return;
      log("captured", entry.subtitleUrls.length, "subtitle tracks; titleId=",
          entry.titleId || "(none)", "material=", entry.materialType || "(none)",
          "langs=", entry.subtitleUrls.map(s => s.languageCode).join(","));
      if (entry.timeline) {
        log("stitched timeline:", JSON.stringify(entry.timeline));
        try {
          const pl = data.vodPlaylistedPlaybackUrls.result.playbackUrls.intraTitlePlaylist;
          log("playlist items:", JSON.stringify(pl.map(i => ({ s: i.startMs, e: i.endMs }))));
        } catch { /* debug only */ }
      }
      // Re-requests for the same title replace the old entry.
      const dup = resLog.findIndex(e => e.titleId && e.titleId === entry.titleId);
      if (dup >= 0) resLog.splice(dup, 1);
      resLog.push(entry);
      if (resLog.length > 8) resLog.shift();
      publishResources();
    } catch { /* never break the page */ }
  }

  function publishResources() {
    try {
      document.dispatchEvent(new CustomEvent(RES_EVENT, {
        detail: JSON.stringify({ entries: resLog })
      }));
    } catch { /* never break the page */ }
  }

  // ---------- fetch / XHR hooks ----------

  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const resP = origFetch.apply(this, arguments);
    if (isResUrl(url)) {
      log("saw GetVodPlaybackResources (fetch)");
      const reqBody = init && typeof init.body === "string" ? init.body : "";
      lastReqTemplate = { url, body: reqBody };
      resP.then(res => {
        try { res.clone().text().then(body => noteResources(url, reqBody, body), () => {}); }
        catch { /* ignore */ }
      }, () => {});
    }
    return resP;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (_method, url) {
    this.__hawkBlRes = isResUrl(url) ? url : null;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function (body) {
    if (this.__hawkBlRes) {
      log("saw GetVodPlaybackResources (xhr)");
      const reqUrl = this.__hawkBlRes;
      const reqBody = typeof body === "string" ? body : "";
      lastReqTemplate = { url: reqUrl, body: reqBody };
      this.addEventListener("load", () => {
        // responseText throws for non-text responseTypes ("json", "blob",
        // "arraybuffer") — handle each, or the capture silently misses.
        try {
          const rt = this.responseType;
          if (!rt || rt === "text") {
            noteResources(reqUrl, reqBody, this.responseText);
          } else if (rt === "json") {
            noteResources(reqUrl, reqBody, JSON.stringify(this.response));
          } else if (rt === "arraybuffer" && this.response) {
            noteResources(reqUrl, reqBody, new TextDecoder().decode(this.response));
          } else if (rt === "blob" && this.response) {
            this.response.text().then(
              t => noteResources(reqUrl, reqBody, t), () => {});
          }
        } catch { /* ignore */ }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---------- playbackEnvelope fallback ----------

  // Detail pages embed the playback envelope for the main title in JSON blobs
  // inside <script type="text/template"> tags, before any player request is
  // made. Finding one lets us ask for the subtitle URLs ourselves. Best
  // effort: shapes and hosts drift, and every failure here is silent — the
  // player's own request (hooks above / the background tee) remains the
  // primary source.
  function findDeep(obj, key, depth) {
    if (!obj || typeof obj !== "object" || depth > 12) return null;
    if (typeof obj[key] === "string" && obj[key]) return obj[key];
    for (const k in obj) {
      const found = findDeep(obj[k], key, depth + 1);
      if (found) return found;
    }
    return null;
  }

  function findEnvelopes() {
    const out = [];
    for (const s of document.querySelectorAll('script[type="text/template"]')) {
      const raw = s.textContent || "";
      if (raw.indexOf("playbackEnvelope") === -1) continue;
      try {
        const data = JSON.parse(raw);
        const env = findDeep(data, "playbackEnvelope", 0);
        if (env) out.push(env);
      } catch { /* not JSON */ }
    }
    return out;
  }

  function envelopeEndpoint() {
    // Reuse the query params of a real captured request when we have one —
    // they carry the device/customer context the endpoint expects.
    if (lastReqTemplate && isResUrl(lastReqTemplate.url)) return lastReqTemplate.url;
    return null;
  }

  let envBusy = false;
  let envTriedAt = 0;

  function tryEnvelopeFallback() {
    if (envBusy) return;
    // The template set only changes on navigation; don't rescan more than
    // once every few seconds.
    if (Date.now() - envTriedAt < 4000) return;
    envTriedAt = Date.now();
    const endpoint = envelopeEndpoint();
    const envelopes = findEnvelopes();
    if (!endpoint || !envelopes.length) return;
    envBusy = true;
    const body = JSON.stringify({
      globalParameters: { playbackEnvelope: envelopes[0] },
      timedTextUrlsRequest: { supportedTimedTextFormats: ["TTMLv2", "DFXP"] }
    });
    origFetch(endpoint, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body
    }).then(res => res.text()).then(text => {
      envBusy = false;
      noteResources(endpoint, body, text);
    }, () => { envBusy = false; });
  }

  document.addEventListener(RES_REQUEST_EVENT, () => {
    publishResources();
    if (!resLog.length) tryEnvelopeFallback();
  });

  // ---------- page-context fetch relay (TTML files) ----------

  function replyFetch(id, body, status) {
    try {
      document.dispatchEvent(new CustomEvent(FETCH_EVENT, {
        detail: JSON.stringify({ id, body: body || "", status: status || 0 })
      }));
    } catch { /* never break the page */ }
  }

  document.addEventListener(FETCH_REQUEST_EVENT, (e) => {
    let req = null;
    try { req = JSON.parse(e.detail); } catch { return; }
    if (!req || !req.id || typeof req.url !== "string") return;
    // Only fetch https URLs on request of our own isolated world; the body
    // goes straight back out, so never widen this to other schemes.
    if (!/^https:\/\//.test(req.url)) { replyFetch(req.id, "", 0); return; }
    origFetch(req.url, { credentials: "omit" }).then(
      res => res.text().then(
        body => replyFetch(req.id, body, res.status),
        () => replyFetch(req.id, "", res.status)),
      () => replyFetch(req.id, "", 0)
    );
  });
})();
