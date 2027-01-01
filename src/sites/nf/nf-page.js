"use strict";

// Hawk Bilingual — Netflix page-world relay (world: MAIN, document_start).
//
// Netflix's playback manifest travels MSL-encrypted, so it can't be read at
// the network layer. But MSL encrypts AFTER JSON serialization: hooks on the
// global JSON.parse/JSON.stringify see every manifest in plaintext (the same
// long-proven approach Subadub uses). From each manifest we lift the text
// track list (result.textTracks, formerly timedtexttracks) — one plain-HTTPS
// WebVTT/DFXP URL per language — and relay it to the isolated world as
// JSON-string CustomEvents.
//
// The stringify hook additionally appends a WebVTT profile to outgoing
// manifest requests, so tracks carry an easily-parsed format; manifests
// without it still work via their DFXP (TTML) downloadables.
//
// No chrome.* access here by design. This file is also a web-accessible
// resource: if the MAIN-world content script installs too late (Firefox
// timing), the isolated world injects it as a <script src> fallback — the
// __hawkNfPageLoaded guard makes double-loading harmless.
(() => {
  if (window.__hawkNfPageLoaded) return;
  window.__hawkNfPageLoaded = true;

  const TRACKS_EVENT = "hawk-nf-tracks";
  const REQUEST_EVENT = "hawk-nf-tracks-request";
  const PING_EVENT = "hawk-nf-ping";
  const PONG_EVENT = "hawk-nf-pong";
  const FETCH_EVENT = "hawk-nf-fetch";
  const FETCH_REQUEST_EVENT = "hawk-nf-fetch-request";
  const WEBVTT = "webvtt-lssdh-ios8";

  // { movieId, when, tracks: [{languageCode, displayName, type, url}] }
  const manifests = [];

  function urlFromDownloadable(d) {
    if (!d) return "";
    if (Array.isArray(d.urls) && d.urls[0] && d.urls[0].url) return d.urls[0].url;
    if (d.downloadUrls && typeof d.downloadUrls === "object") {
      for (const k in d.downloadUrls) return d.downloadUrls[k];
    }
    return "";
  }

  function tracksFrom(result) {
    // July 2026: Netflix renamed timedtexttracks -> textTracks and
    // ttDownloadables -> downloadables (the manifest call itself became
    // "licensedManifest"). Accept both generations of names.
    const tts = result.textTracks || result.timedtexttracks;
    if (!Array.isArray(tts) || !tts.length) return null;
    const out = [];
    for (const t of tts) {
      if (!t || t.isNoneTrack || t.isNone) continue;
      const dl = t.downloadables || t.ttDownloadables || {};
      // Prefer WebVTT; fall back to any text profile the manifest carries
      // (dfxp/imsc are TTML XML — also parseable). Image-based profiles have
      // no text and end up skipped because their entries lack usable URLs.
      let url = urlFromDownloadable(dl[WEBVTT]);
      if (!url) {
        for (const prof in dl) {
          url = urlFromDownloadable(dl[prof]);
          if (url) break;
        }
      }
      if (!url) continue;
      let name = t.languageDescription || t.language || "Track";
      // The renamed manifests carry per-language "Off" placeholder tracks
      // that the isNoneTrack flag no longer marks — drop them by name.
      if (/^off$/i.test(name.trim())) continue;
      if (t.rawTrackType === "closedcaptions" && !/\[CC\]/i.test(name)) name += " [CC]";
      out.push({
        languageCode: t.language || "",
        displayName: name,
        type: (t.rawTrackType || "") + (t.isForcedNarrative ? " forced" : ""),
        url
      });
    }
    return out.length ? out : null;
  }

  function noteManifest(value) {
    try {
      let result = null;
      if (value && value.result && value.result.movieId) result = value.result;
      else if (value && value.result && value.result.result && value.result.result.movieId) result = value.result.result;
      else if (value && value.movieId && (value.textTracks || value.timedtexttracks)) result = value;
      if (!result) return;
      const tracks = tracksFrom(result);
      if (!tracks) return;
      const entry = { movieId: String(result.movieId), when: Date.now(), tracks };
      const dup = manifests.findIndex(m => m.movieId === entry.movieId);
      if (dup >= 0) manifests.splice(dup, 1);
      manifests.push(entry);
      if (manifests.length > 8) manifests.shift();
      publish();
    } catch { /* never break the page */ }
  }

  function publish() {
    try {
      document.dispatchEvent(new CustomEvent(TRACKS_EVENT, {
        detail: JSON.stringify({ entries: manifests })
      }));
    } catch { /* never break the page */ }
  }

  // ---------- JSON hooks ----------

  const origParse = JSON.parse;
  JSON.parse = function () {
    const value = origParse.apply(this, arguments);
    noteManifest(value);
    return value;
  };

  const origStringify = JSON.stringify;
  JSON.stringify = function (value) {
    try {
      if (value && value.params && Array.isArray(value.params.profiles) &&
          value.params.profiles.length > 3 &&
          value.params.profiles.indexOf(WEBVTT) === -1) {
        value.params.profiles.push(WEBVTT);
      }
    } catch { /* never break the page */ }
    return origStringify.apply(this, arguments);
  };

  // ---------- relays ----------

  document.addEventListener(REQUEST_EVENT, publish);
  document.addEventListener(PING_EVENT, () => {
    try { document.dispatchEvent(new CustomEvent(PONG_EVENT)); } catch { /* ignore */ }
  });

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
    if (!/^https:\/\//.test(req.url)) { replyFetch(req.id, "", 0); return; }
    fetch(req.url, { credentials: "omit" }).then(
      res => res.text().then(
        body => replyFetch(req.id, body, res.status),
        () => replyFetch(req.id, "", res.status)),
      () => replyFetch(req.id, "", 0)
    );
  });
})();
