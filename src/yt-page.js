"use strict";

// Hawk Translate — YouTube page-world relay (world: MAIN, document_start).
//
// Two jobs, both impossible from the isolated world:
//
// 1. Track lists: read the live player's getPlayerResponse() and relay a
//    minimal payload to yt-subs.js via CustomEvent. The detail is a *string*
//    because object details do not cross the Firefox Xray boundary reliably.
//
// 2. Caption data: YouTube gates timedtext behind single-use proof-of-origin
//    tokens — bare baseUrls (and even replays of the player's own URLs) can
//    come back as empty 200s. The only reliable source is the response body
//    of a request the player itself makes. We run at document_start so the
//    player's scripts capture our wrapped fetch/XHR, log every timedtext
//    response body, and on demand drive the player (setOption
//    captions/track, with the native caption window hidden) to make it fetch
//    a track we don't have yet.
//
// No chrome.* access here by design; everything crosses to the isolated
// world as JSON-string CustomEvents.
(() => {
  if (window.__hawkYtPageLoaded) return;
  window.__hawkYtPageLoaded = true;

  const TRACKS_EVENT = "hawk-yt-tracks";
  const REQUEST_EVENT = "hawk-yt-tracks-request";
  const CUES_EVENT = "hawk-yt-cues";
  const CUES_REQUEST_EVENT = "hawk-yt-cues-request";
  const CUES_CANCEL_EVENT = "hawk-yt-cues-cancel";
  const CUES_HOLD_EVENT = "hawk-yt-cues-hold";

  // ---------- timedtext response log ----------

  // Google's "Sorry... automated queries" page (HTTP 429): what YouTube
  // serves instead of a track when it throttles the browser, typically for
  // auto-translations (tlang) on Firefox. timedtext bodies are JSON or XML,
  // never an HTML document. Logged as a refusal, never as caption data, so a
  // stale refusal can't poison a later retry (refusals are matched by time).
  function isRefusedBody(body) {
    return /^\s*<(!doctype\s+html|html)[\s>]/i.test(body || "");
  }

  const ttLog = []; // { v, lang, kind, tlang, body, refused, at }
  function noteTT(url, body) {
    try {
      const q = new URL(url, location.origin).searchParams;
      const refused = isRefusedBody(body);
      ttLog.push({
        v: q.get("v") || "",
        lang: q.get("lang") || "",
        kind: q.get("kind") || "",
        tlang: q.get("tlang") || "",
        body: refused ? "" : (body || ""),
        refused,
        at: Date.now()
      });
      if (ttLog.length > 12) ttLog.shift();
    } catch { /* never break the page */ }
  }

  // timedtext requests still running. Cycling the captions module cancels
  // them, and a long video's auto-translation takes seconds to arrive (~6s
  // for 6.4h): re-driving every 2.7s aborted it each time, forever.
  const TT_INFLIGHT_MAX_MS = 45000;
  const ttInflight = new Set(); // { v, lang, kind, tlang, at }
  function startTT(url) {
    try {
      const q = new URL(url, location.origin).searchParams;
      const t = {
        v: q.get("v") || "", lang: q.get("lang") || "",
        kind: q.get("kind") || "", tlang: q.get("tlang") || "", at: Date.now()
      };
      ttInflight.add(t);
      return t;
    } catch { return null; }
  }
  function isInflight(req) {
    for (const t of ttInflight) {
      if (Date.now() - t.at > TT_INFLIGHT_MAX_MS) { ttInflight.delete(t); continue; }
      if (t.v === (req.v || "") && t.lang === (req.lang || "") &&
          t.kind === (req.kind || "") && t.tlang === (req.tlang || "")) return true;
    }
    return false;
  }

  const origFetch = window.fetch;
  window.fetch = function (input) {
    const url = typeof input === "string" ? input : (input && input.url) || "";
    const resP = origFetch.apply(this, arguments);
    if (url.indexOf("/api/timedtext") !== -1) {
      const t = startTT(url);
      const end = () => { ttInflight.delete(t); };
      resP.then(res => {
        try { res.clone().text().then(body => { noteTT(url, body); end(); }, end); } catch { end(); }
      }, end);
    }
    return resP;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (_method, url) {
    this.__hawkTT = (typeof url === "string" && url.indexOf("/api/timedtext") !== -1) ? url : null;
    return origOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__hawkTT) {
      const ttUrl = this.__hawkTT;
      const t = startTT(ttUrl);
      // loadend follows load, and also fires on abort and error.
      this.addEventListener("loadend", () => { ttInflight.delete(t); });
      this.addEventListener("load", () => {
        try { noteTT(ttUrl, this.responseText); } catch { /* ignore */ }
      });
    }
    return origSend.apply(this, arguments);
  };

  // ---------- track list relay ----------

  function currentVideoId() {
    try { return new URLSearchParams(location.search).get("v") || null; }
    catch { return null; }
  }

  function textOf(nameObj) {
    if (!nameObj) return "";
    if (nameObj.simpleText) return nameObj.simpleText;
    if (Array.isArray(nameObj.runs)) return nameObj.runs.map(r => r && r.text ? r.text : "").join("");
    return "";
  }

  function readPayload() {
    const player = document.getElementById("movie_player");
    const pr = player && typeof player.getPlayerResponse === "function"
      ? player.getPlayerResponse() : null;
    if (!pr || !pr.videoDetails) return null;
    const r = pr.captions && pr.captions.playerCaptionsTracklistRenderer;
    const defIdx = r && r.audioTracks && r.audioTracks[0]
      ? r.audioTracks[0].defaultCaptionTrackIndex : undefined;
    return {
      videoId: pr.videoDetails.videoId || null,
      isLive: pr.videoDetails.isLive === true,
      defaultTrackIndex: Number.isInteger(defIdx) ? defIdx : null,
      tracks: ((r && r.captionTracks) || []).map(t => ({
        baseUrl: t.baseUrl || "",
        languageCode: t.languageCode || "",
        label: textOf(t.name) || t.languageCode || "",
        kind: t.kind || "",
        isTranslatable: t.isTranslatable === true
      })),
      translationLanguages: ((r && r.translationLanguages) || []).map(l => ({
        code: l.languageCode || "",
        name: textOf(l.languageName) || l.languageCode || ""
      }))
    };
  }

  function publish(payload) {
    try {
      document.dispatchEvent(new CustomEvent(TRACKS_EVENT, { detail: JSON.stringify(payload) }));
    } catch { /* never break the page */ }
  }

  // getPlayerResponse() can briefly return the *previous* video right after an
  // SPA navigation, so poll until its videoId matches the URL before publishing.
  let pollTimer = null;
  function publishWhenFresh() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    if (location.pathname !== "/watch") return;
    const want = currentVideoId();
    let tries = 0;
    const attempt = () => {
      tries++;
      const p = readPayload();
      const fresh = p && p.videoId && (!want || p.videoId === want);
      if (fresh || tries >= 10) {
        if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
        // Publish even a caption-less payload so the UI can show its
        // "no captions" state instead of hanging.
        publish(fresh ? p : (p || { videoId: want, isLive: false, tracks: [], translationLanguages: [] }));
      }
    };
    pollTimer = setInterval(attempt, 300);
    attempt();
  }

  // ---------- on-demand cue capture ----------

  // Requests are {id, v, lang, kind, tlang}; served one at a time. Entries
  // must belong to the requested video — stale same-language entries from the
  // previous video would otherwise be served after an SPA navigation. Prefer
  // an exact lang+kind(+tlang) match — for translations the base track
  // decides the cue timing, so the requested base matters. A tlang entry from
  // a different base is only a last resort (allowLoose) after driving fails.
  function findTT(req, allowLoose) {
    let loose = null;
    for (let i = ttLog.length - 1; i >= 0; i--) {
      const t = ttLog[i];
      if (!t.body) continue;
      if (t.v !== (req.v || "")) continue;
      if (req.tlang) {
        if (t.tlang !== req.tlang) continue;
        if (t.lang === (req.lang || "") && t.kind === (req.kind || "")) return t;
        if (!loose) loose = t;
      } else if (t.lang === (req.lang || "") && t.kind === (req.kind || "") && !t.tlang) {
        return t;
      }
    }
    return allowLoose ? loose : null;
  }

  // True when the player's own request for this track came back with an
  // empty body — YouTube is stonewalling the whole session, not just us.
  function sawEmptyTT(req) {
    for (let i = ttLog.length - 1; i >= 0; i--) {
      const t = ttLog[i];
      if (t.body || t.refused) continue;
      if (t.v !== (req.v || "")) continue;
      if (req.tlang ? t.tlang === req.tlang
                    : (t.lang === (req.lang || "") && t.kind === (req.kind || ""))) return true;
    }
    return false;
  }

  // The player's own request for this track was refused (429) since `since`.
  function sawRefusedTT(req, since) {
    for (let i = ttLog.length - 1; i >= 0; i--) {
      const t = ttLog[i];
      if (!t.refused || t.at < since) continue;
      if (t.v !== (req.v || "")) continue;
      if (req.tlang ? t.tlang === req.tlang
                    : (t.lang === (req.lang || "") && t.kind === (req.kind || "") && !t.tlang)) return true;
    }
    return false;
  }

  function replyCues(req, body, gated, refused) {
    try {
      document.dispatchEvent(new CustomEvent(CUES_EVENT, { detail: JSON.stringify({ id: req.id, body: body || "", gated: !!gated, refused: !!refused }) }));
    } catch { /* never break the page */ }
  }

  function replyPending(req) {
    try {
      document.dispatchEvent(new CustomEvent(CUES_EVENT, { detail: JSON.stringify({ id: req.id, pending: true }) }));
    } catch { /* never break the page */ }
  }

  // The isolated world got its answer elsewhere (Firefox's network tee) or
  // gave up: stop driving the player for that request. Re-driving after the
  // answer cycled the captions module and re-requested the track, and on a
  // throttled session every extra request is another refusal.
  const cancelled = new Set();
  // Request id -> time until which the isolated world vouches that the
  // player's request is running (Firefox, where only the background's network
  // tee sees it).
  const heldUntil = new Map();

  const cuesQueue = [];
  let cuesBusy = false;
  // Player-borrow state, captured when the FIRST queued request borrows the
  // player and restored only when the queue drains — per-request restores
  // between back-to-back track loads (line A then line B) would thrash the
  // captions module and race their own delayed cleanups.
  let borrow = null; // { prev, wasOn, toggled }

  function pumpCues() {
    if (cuesBusy || !cuesQueue.length) return;
    const req = cuesQueue.shift();
    if (cancelled.has(req.id)) { cancelled.delete(req.id); replyCues(req, ""); pumpCues(); return; }
    const hit = findTT(req);
    if (hit) { replyCues(req, hit.body); pumpCues(); return; }

    const p = document.getElementById("movie_player");
    if (!p || typeof p.setOption !== "function" || !req.lang) {
      replyCues(req, "");
      pumpCues();
      return;
    }
    cuesBusy = true;

    if (!borrow) {
      let prev = null;
      try { prev = p.getOption("captions", "track"); } catch { /* module not loaded */ }
      const btn = p.querySelector(".ytp-subtitles-button");
      borrow = { prev, wasOn: !!(btn && btn.getAttribute("aria-pressed") === "true"), toggled: false };
    }
    // Hide the native caption window while we borrow the player, so nothing
    // flashes over the video.
    const cw = p.querySelector(".ytp-caption-window-container");
    if (cw) cw.style.visibility = "hidden";

    const opt = { languageCode: req.lang };
    if (req.kind) opt.kind = req.kind;
    if (req.tlang) opt.translationLanguage = { languageCode: req.tlang };
    // cycle=true unload/reloads the captions module first: the player caches
    // a failed track load and ignores repeated setOption calls for it, but a
    // module cycle resets that state and forces a fresh network fetch.
    const drive = (cycle) => {
      try {
        if (cycle && typeof p.unloadModule === "function") {
          try { p.unloadModule("captions"); } catch { /* not loaded */ }
        }
        if (typeof p.loadModule === "function") p.loadModule("captions");
        p.setOption("captions", "track", opt);
        return true;
      } catch { return false; }
    };
    const since = Date.now();
    let drove = drive(false);

    let tries = 0;
    const timer = setInterval(() => {
      // Never touch the player while its request for this track is running:
      // wait for it, and tell the isolated world to keep waiting too.
      const inflight = Date.now() - since < TT_INFLIGHT_MAX_MS &&
        (isInflight(req) || (heldUntil.get(req.id) || 0) > Date.now());
      if (inflight && !findTT(req) && !cancelled.has(req.id)) {
        replyPending(req);
        return;
      }
      tries++;
      // A freshly-loaded player can swallow — or throw on — the first
      // setOption; keep trying every tick until one lands, then nudge with a
      // module cycle periodically. Never bail early on a failed drive.
      if (!findTT(req) && (!drove || tries % 9 === 0)) drove = drive(!!drove) || drove;
      // Drive produced nothing after a fair shot: some player builds ignore
      // loadModule/setOption entirely until captions have been enabled
      // through the UI once (observed on Firefox: enabling native CC by hand
      // made everything work). Press the native CC button ourselves — the
      // caption window is hidden, so nothing shows — then re-select the
      // requested track. Restored when the queue drains.
      if (!findTT(req) && tries === 4 && borrow && !borrow.wasOn && !borrow.toggled) {
        const btn = p.querySelector(".ytp-subtitles-button");
        if (btn) {
          try { btn.click(); } catch { /* button gone */ }
          borrow.toggled = true;
          drove = drive(false) || drove;
        }
      }
      const got = findTT(req);
      // A refusal won't turn into captions by asking again, and asking again
      // keeps the throttle going.
      const refused = !got && sawRefusedTT(req, since);
      const stop = cancelled.delete(req.id);
      if (got || refused || stop || tries >= 27) {
        clearInterval(timer);
        heldUntil.delete(req.id);
        if (cuesQueue.length) {
          // More track loads queued: keep the borrow open (captions module
          // stays up, caption window stays hidden) — the next request
          // re-drives immediately.
        } else {
          const b = borrow;
          borrow = null;
          try {
            if (b && !b.toggled && b.prev && b.prev.languageCode) {
              p.setOption("captions", "track", b.prev);
            } else {
              // Either we pressed the CC button from an off state (a
              // lingering `prev` is just the player's remembered preference —
              // restoring it via setOption would switch the display back on),
              // or there was nothing to restore. Tear the module down.
              p.setOption("captions", "track", {});
              if (typeof p.unloadModule === "function") p.unloadModule("captions");
            }
          } catch { /* best effort */ }
          const showCw = () => { if (cw) cw.style.visibility = ""; };
          if (b && b.toggled) {
            // The player flips the CC button state asynchronously after the
            // module teardown, so check the live state after a beat — a blind
            // or too-early click could re-enable it. Unhide the caption
            // window only after that settles.
            setTimeout(() => {
              try {
                const btn = p.querySelector(".ytp-subtitles-button");
                if (btn && btn.getAttribute("aria-pressed") === "true") btn.click();
              } catch { /* best effort */ }
              setTimeout(showCw, 150);
            }, 350);
          } else {
            showCw();
          }
        }
        cuesBusy = false;
        const fallback = got || (refused || stop ? null : findTT(req, true));
        replyCues(req, fallback ? fallback.body : "", !fallback && !refused && sawEmptyTT(req), refused);
        pumpCues();
      }
    }, 300);
  }

  document.addEventListener(CUES_CANCEL_EVENT, (e) => {
    let msg = null;
    try { msg = JSON.parse(e.detail); } catch { return; }
    if (!msg || !msg.id) return;
    cancelled.add(msg.id);
    if (cancelled.size > 50) cancelled.delete(cancelled.values().next().value);
  });

  document.addEventListener(CUES_HOLD_EVENT, (e) => {
    let msg = null;
    try { msg = JSON.parse(e.detail); } catch { return; }
    if (!msg || !msg.id) return;
    heldUntil.set(msg.id, Date.now() + 2500);
    if (heldUntil.size > 50) heldUntil.delete(heldUntil.keys().next().value);
  });

  document.addEventListener(CUES_REQUEST_EVENT, (e) => {
    let req = null;
    try { req = JSON.parse(e.detail); } catch { return; }
    if (!req || !req.id) return;
    cuesQueue.push(req);
    pumpCues();
  });

  window.addEventListener("yt-navigate-finish", publishWhenFresh);
  document.addEventListener(REQUEST_EVENT, publishWhenFresh);
  publishWhenFresh();
})();
