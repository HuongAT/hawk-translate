"use strict";

// Hawk Translate — YouTube bilingual subtitles (isolated world).
//
// Shows two of a video's own caption tracks at once (line B may instead be a
// YouTube auto-translated track via the tlang param). No translation provider
// is involved; the timedtext fetches are same-origin requests to youtube.com.
// Track lists arrive from the MAIN-world relay (yt-page.js) as JSON-string
// CustomEvents. Watch pages only; live streams excluded.
//
// The whole module is wrapped in an IIFE because content.js also runs here
// (<all_urls>) and both scripts share this extension's isolated world —
// top-level declarations would collide.
(() => {

const TRACKS_EVENT = "hawk-yt-tracks";
const REQUEST_EVENT = "hawk-yt-tracks-request";
const CUES_EVENT = "hawk-yt-cues";
const CUES_REQUEST_EVENT = "hawk-yt-cues-request";
const CUES_CANCEL_EVENT = "hawk-yt-cues-cancel";
const CUES_HOLD_EVENT = "hawk-yt-cues-hold";
const NO_DATA_MSG = "YouTube returned no caption data — this can happen when YouTube tightens access. Reload the page and try again.";
const GATED_MSG = "YouTube is limiting caption access in this browser right now — even its own CC captions are affected. This usually clears on its own after a while; signing in, or clearing cookies for youtube.com, can also reset it.";
const NETWORK_MSG = "Couldn't load captions — check your connection and try again.";
const REFUSED_MSG = "YouTube is refusing caption requests from this browser right now (too many requests). Wait a few minutes, then try again.";
const MT_NOTE = "second line translated by your translation provider — YouTube's auto-translate is unavailable right now";
// After YouTube refuses an auto-translation, go straight to the provider for
// this long instead of asking YouTube again: each refused request keeps the
// throttle going.
const TL_REFUSED_HOLD_MS = 10 * 60 * 1000;

const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .panel {
    width: 300px;
    background: rgba(18, 18, 18, 0.96);
    color: #e6e6e6;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 8px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.4);
    padding: 12px;
    font-size: 13px;
    line-height: 1.4;
  }
  .title { font-weight: 600; font-size: 13px; margin-bottom: 8px; }
  label {
    display: block;
    margin: 8px 0 3px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.05em;
    text-transform: uppercase;
    color: #9c9c9c;
  }
  select {
    width: 100%;
    background: #111;
    color: #e6e6e6;
    border: 1px solid #4a4a4a;
    border-radius: 4px;
    padding: 5px 6px;
    font-size: 13px;
  }
  .row { display: flex; gap: 8px; margin-top: 12px; }
  button {
    flex: 1;
    border-radius: 4px;
    padding: 6px 0;
    font-size: 13px;
    cursor: pointer;
    border: 1px solid #4a4a4a;
    background: #222;
    color: #e6e6e6;
  }
  button:hover { background: #333; }
  button:disabled { opacity: 0.4; cursor: default; background: #222; }
  button.apply { background: #873c1e; border-color: #873c1e; color: #fff; }
  button.apply:hover { background: #a04a26; }
  .err { display: none; margin-top: 8px; font-size: 12px; color: #f4a47a; }
  .err.show { display: block; }
  .size-row button { flex: 0 0 48px; }
  .size-val { flex: 1; text-align: center; align-self: center; color: #cfcfcf; font-size: 12px; }
`;

// ---------- DOM helpers (same shape as content.js's el()) ----------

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

// ---------- State ----------

let settings = null;
let featureOn = true;
let current = null;      // payload for the current video (from yt-page.js)
let active = null;       // running overlay { video, player, overlay, lineA, lineB, stA, stB, ... }
let btn = null;
let btnObserver = null;
let panelHost = null;
let panelUi = null;      // { selA, selB, errEl }
let abortCtl = null;
let requestTimer = null;
let dict = null;         // running dictation session (core/dictation.js) { stop }

function playerEl() { return document.getElementById("movie_player"); }
function currentVideoId() {
  try { return new URLSearchParams(location.search).get("v") || null; }
  catch { return null; }
}
function onWatchPage() { return location.pathname === "/watch"; }

// ---------- Track / pair resolution ----------
// Select values: "t:<index>" = a real caption track; "tl:<code>" = YouTube
// auto-translate to <code>. Persisted specs use languageCode+kind (or tl code)
// so a remembered pair can resolve on other videos.

function trackLabel(t) {
  if (t.kind !== "asr" || /auto[- ]generated/i.test(t.label)) return t.label;
  return t.label + " (auto-generated)";
}

function specFromValue(val) {
  if (val.startsWith("tl:")) return { tl: val.slice(3) };
  const t = current.tracks[Number(val.slice(2))];
  return t ? { code: t.languageCode, kind: t.kind || "" } : null;
}

// "en-GB" -> "en". YouTube labels many English tracks en-GB / en-US, so a
// remembered "en" (or a target language "en") must still match them.
function baseLang(code) {
  return String(code || "").toLowerCase().replace(/_/g, "-").split("-")[0];
}

function findTrackIndex(spec) {
  if (!spec || !spec.code) return -1;
  // Prefer a human-made track for the language: auto-generated ones can be
  // unloadable when a manual track shadows them, and are worse anyway.
  let i = current.tracks.findIndex(t => t.languageCode === spec.code && !t.kind);
  if (i < 0) i = current.tracks.findIndex(t => t.languageCode === spec.code && (t.kind || "") === (spec.kind || ""));
  if (i < 0) i = current.tracks.findIndex(t => t.languageCode === spec.code);
  if (i < 0) {
    const base = baseLang(spec.code);
    i = current.tracks.findIndex(t => baseLang(t.languageCode) === base && !t.kind);
    if (i < 0) i = current.tracks.findIndex(t => baseLang(t.languageCode) === base);
  }
  return i;
}

function canAutoTranslate(code) {
  return current.translationLanguages.some(l => l.code === code) &&
         current.tracks.some(t => t.isTranslatable);
}

function resolvePair(rem) {
  if (!rem || !rem.a || !rem.b) return null;
  const ai = findTrackIndex(rem.a);
  if (ai < 0) return null;
  let b = null;
  if (rem.b.tl) {
    if (!canAutoTranslate(rem.b.tl)) return null;
    b = "tl:" + rem.b.tl;
  } else {
    const bi = findTrackIndex(rem.b);
    if (bi < 0) return null;
    b = "t:" + bi;
  }
  return { a: "t:" + ai, b };
}

function defaultPair() {
  const remembered = resolvePair(settings?.ytSubsLastPair);
  if (remembered) return remembered;
  // Prefer the player's default track (the video's own language) — the raw
  // track list is often alphabetical, which would pick something arbitrary.
  let ai = Number.isInteger(current.defaultTrackIndex) &&
           current.defaultTrackIndex >= 0 && current.defaultTrackIndex < current.tracks.length
    ? current.defaultTrackIndex
    : current.tracks.findIndex(t => t.kind !== "asr");
  if (ai < 0) ai = 0;
  const aLang = baseLang(current.tracks[ai].languageCode);
  const want = (settings?.targetLang || "en").toLowerCase();
  const tl = current.translationLanguages.find(l => l.code.toLowerCase() === want) ||
             current.translationLanguages.find(l => baseLang(l.code) === baseLang(want));
  let b;
  // Auto-translating into line A's own language (en-GB -> en included) is a
  // no-op YouTube refuses, so only default to it for a different language.
  if (tl && baseLang(tl.code) !== aLang && current.tracks.some(t => t.isTranslatable)) {
    b = "tl:" + tl.code;
  } else {
    let bi = current.tracks.findIndex((t, i) => i !== ai && baseLang(t.languageCode) !== aLang);
    if (bi < 0) bi = current.tracks.findIndex((t, i) => i !== ai);
    b = "t:" + (bi >= 0 ? bi : ai);
  }
  return { a: "t:" + ai, b };
}

// ---------- Cue fetching / parsing ----------

// YouTube can answer a bare baseUrl with an empty 200: timedtext is gated
// behind single-use proof-of-origin tokens, so no URL we build (or even
// replay) is guaranteed to work. Fallback: ask yt-page.js for the response
// body of a caption request the *player itself* made — it drives the player
// to load the track invisibly if it hasn't already.
let cuesReqSeq = 0;
let plainBlocked = false;

function requestPlayerCues(track, tlang, onPending) {
  const id = "hawk" + (++cuesReqSeq);
  const p = new Promise(resolve => {
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      document.removeEventListener(CUES_EVENT, onCues);
      resolve(result);
    };
    const onCues = (e) => {
      let msg = null;
      try { msg = JSON.parse(e.detail); } catch { return; }
      if (msg && msg.id === id && msg.pending) {
        // The player's request is still running: keep listening.
        window.clearTimeout(timer);
        timer = window.setTimeout(giveUp, 12000);
        onPending();
        return;
      }
      if (msg && msg.id === id) finish({ body: msg.body || "", gated: !!msg.gated, refused: !!msg.refused });
    };
    const giveUp = () => finish({ body: "", gated: false });
    let timer = window.setTimeout(giveUp, 12000);
    document.addEventListener(CUES_EVENT, onCues);
    document.dispatchEvent(new CustomEvent(CUES_REQUEST_EVENT, {
      detail: JSON.stringify({
        id,
        v: (current && current.videoId) || currentVideoId() || "",
        lang: track.languageCode,
        kind: track.kind || "",
        tlang: tlang || ""
      })
    }));
  });
  p.id = id;
  return p;
}

// Tell yt-page.js to stop driving the player for a request we've settled.
function cancelPlayerCues(id) {
  try { document.dispatchEvent(new CustomEvent(CUES_CANCEL_EVENT, { detail: JSON.stringify({ id }) })); }
  catch { /* ignore */ }
}

// Tell yt-page.js the player's request is running (it can't see that itself
// on Firefox), so it doesn't re-drive the player and cancel it.
function holdPlayerCues(id) {
  try { document.dispatchEvent(new CustomEvent(CUES_HOLD_EVENT, { detail: JSON.stringify({ id }) })); }
  catch { /* ignore */ }
}

async function fetchCueBody(u, signal) {
  let res;
  try { res = await fetch(u.toString(), { signal }); }
  catch (e) {
    if (e && e.name === "AbortError") throw e;
    throw mkErr(NETWORK_MSG);
  }
  if (!res.ok) throw mkErr(`YouTube refused the caption request (${res.status}). Reload the page and try again.`);
  return res.text();
}

// Auto-generated (ASR) tracks time every word: each seg carries tOffsetMs
// from its event's start. Those times ride along as cues.words ([{t, text}],
// sorted) so dictation can cut at the spoken words; tracks without per-word
// offsets get none.
function parseCues(body) {
  let data = null;
  try { data = JSON.parse(body); } catch { /* empty or non-JSON body */ }
  const events = data && Array.isArray(data.events) ? data.events : [];
  const cues = [];
  const words = [];
  let wordTimed = false;
  for (const ev of events) {
    if (!ev || !Array.isArray(ev.segs)) continue;
    const rows = ev.segs.map(s => (s && s.utf8) ? s.utf8 : "").join("")
      .split(/\s*\n\s*/).map(r => r.trim()).filter(Boolean);
    const text = rows.join(" ");
    if (!text) continue;
    const start = Number(ev.tStartMs) || 0;
    const dur = Number(ev.dDurationMs) || 0;
    const cue = { start, end: start + (dur > 0 ? dur : 3000), text };
    // Where the rows of a two-row ASR cue meet (offsets into text): YouTube
    // translates that format row by row, and clauseSegs uses the row break
    // as a matching point with the translated cue break.
    if (rows.length > 1) {
      cue.rowBreaks = [];
      let off = 0;
      for (let r = 0; r + 1 < rows.length; r++) { off += rows[r].length + 1; cue.rowBreaks.push(off); }
    }
    cues.push(cue);
    for (const sg of ev.segs) {
      const w = sg && sg.utf8 ? sg.utf8.trim() : "";
      if (!w) continue;
      if (Number(sg.tOffsetMs) > 0) wordTimed = true;
      words.push({ t: start + (Number(sg.tOffsetMs) || 0), text: w });
    }
  }
  if (wordTimed) {
    words.sort((x, y) => x.t - y.t);
    cues.words = words;
  }
  return cues;
}

async function loadCues(val, signal, tlangBase) {
  let track, tlang = null;
  if (val.startsWith("tl:")) {
    tlang = val.slice(3);
    // Translate from the other line's track when possible: auto-translations
    // keep their base track's cue timing, so both lines switch together.
    track = (tlangBase && tlangBase.isTranslatable ? tlangBase : null) ||
            current.tracks.find(t => t.isTranslatable) || current.tracks[0];
  } else {
    track = current.tracks[Number(val.slice(2))];
  }
  if (!track || !track.baseUrl) throw mkErr("This caption track isn't available on this video.");

  const u = new URL(track.baseUrl, location.origin);
  u.searchParams.set("fmt", "json3");
  if (tlang) u.searchParams.set("tlang", tlang);

  // Bare-URL fetches fail on gated or rate-limited sessions (empty 200s,
  // 429s); any failure falls through to the capture sources, and once one
  // bare fetch has failed we stop trying them for this page.
  let cues = [];
  let gated = false;
  if (!plainBlocked) {
    try { cues = parseCues(await fetchCueBody(u, signal)); }
    catch (e) { if (e && e.name === "AbortError") throw e; }
    if (!cues.length) plainBlocked = true;
  }
  let refused = false;
  if (!cues.length && !signal.aborted) {
    const cap = await captureCues(track, tlang, signal);
    cues = parseCues(cap.body);
    gated = cap.gated;
    refused = cap.refused;
  }
  if (signal.aborted) throw mkErr(NETWORK_MSG);
  if (!cues.length && refused) {
    const e = mkErr(REFUSED_MSG);
    e.refused = true;
    throw e;
  }
  if (!cues.length) throw mkErr(gated ? GATED_MSG : NO_DATA_MSG);
  cues.sort((x, y) => x.start - y.start);
  return cues;
}

// Cue alignment lives in core/align.js (HawkBL.align, loaded before this
// script by the youtube.com content_scripts entry) — it is the shared,
// site-agnostic home for the pairing logic that originated here. See there
// for the clipping/same-grid/segs/re-bucketing design notes.
const { clipCues, translationCutoff, sameTimeline, sharedStartWindows, clauseSegs, groupSharedGrid, alignCues, pairSentences, hasSentences, seekIndex, cueFor } = HawkBL.align;

// Drive the player (via yt-page.js) and poll BOTH capture sources while it
// works: the MAIN-world hook log (how Chromium sees the player's requests)
// and the background webRequest tee (how Firefox sees them — there the
// player's XHR bypasses page-world hooks installed after its scripts ran).
const CAPTURE_MAX_MS = 60000;
async function captureCues(track, tlang, signal) {
  let mainResult = null;
  let gated = false;
  let pendingAt = 0; // last time either source saw the request running
  const req = requestPlayerCues(track, tlang, () => { pendingAt = Date.now(); });
  req.then(r => {
    mainResult = r;
    if (r.gated) gated = true;
  });
  const query = {
    action: "ytCaptions.get",
    v: (current && current.videoId) || currentVideoId() || "",
    lang: track.languageCode,
    kind: track.kind || "",
    tlang: tlang || "",
    since: Date.now() // only refusals from this attempt count
  };
  try {
    // A running request doesn't use up the attempts: a long video's
    // translation takes a while. CAPTURE_MAX_MS bounds the whole wait.
    const startedAt = Date.now();
    for (let i = 0; i < 20 && !signal.aborted && Date.now() - startedAt < CAPTURE_MAX_MS;) {
      if (mainResult && mainResult.body) return { body: mainResult.body, gated: false };
      if (mainResult && mainResult.refused) return { body: "", gated: false, refused: true };
      // Accept a different-base tlang body (mismatched cue timing) only once
      // an exact match has had a fair chance.
      const res = await sendMsg({ ...query, loose: i > 12 });
      if (res && res.ok && res.body) return { body: res.body, gated: false };
      // The player's own request was refused (429): asking again only
      // prolongs the throttle.
      if (res && res.refused) return { body: "", gated: false, refused: true };
      if (res && res.gated) gated = true;
      if (res && res.pending) { pendingAt = Date.now(); holdPlayerCues(req.id); }
      if (Date.now() - pendingAt > 1500) i++;
      await new Promise(r => window.setTimeout(r, 700));
    }
    return { body: "", gated };
  } finally {
    if (!mainResult) cancelPlayerCues(req.id);
  }
}

// ---------- Overlay + sync ----------

function setLine(node, text) {
  if (node.textContent === text) return;
  node.textContent = text;
  node.style.visibility = text ? "visible" : "hidden";
}

/* Each line is a single visual row at full font size (white-space: nowrap in
   yt-subs.css). A cue too long for one row is never wrapped, shrunk, or
   truncated — it's split into chunks that each fit, shown one after another
   across the cue's time window.

   Two paging modes, picked in tick():
   - JOINT (same-grid pairs, cue.segs present): pages break at the shared
     grid-cell boundaries kept by groupSharedGrid, so each page of the
     original and its translation cover the same speech — see planJoint.
   - LEGACY lockstep (alignCues pairs, no segs): when both lines must page,
     tick() passes both the same pageN (the larger of their minimal chunk
     counts) and both switch at the same equal fractions of the cue window —
     per-line proportional paging would drift them apart mid-cue. When the
     two cues share a window, a line that fits whole is paged too, so its
     rows advance with the other line's; otherwise it's left whole. */

// Minimal fitting chunks for this cue on this line, cached. Recomputed when
// the cue, the available width (resize, theater, fullscreen), or the rendered
// font (scale setting, vw clamp) changes.
function ensureFit(node, cue) {
  const width = node.parentElement ? node.parentElement.clientWidth : 0;
  const key = width + "|" + getComputedStyle(node).fontSize;
  let f = node._hawkFit;
  if (!f || f.cue !== cue || f.key !== key) {
    f = node._hawkFit = { cue, key, chunks: splitToFit(node, cue.text), n: 0, paged: null };
  }
  return f;
}

function chunkCount(node, cue) {
  return ensureFit(node, cue).chunks.length;
}

function chunkFor(node, cue, tMs, pageN) {
  const f = ensureFit(node, cue);
  const want = Math.max(pageN || 1, f.chunks.length);
  if (f.n !== want) { f.n = want; f.paged = balanceChunks(f.chunks, want); }
  if (f.paged.length === 1) return f.paged[0];
  const frac = (tMs - cue.start) / (cue.end - cue.start);
  const idx = Math.max(0, Math.min(f.paged.length - 1, Math.floor(frac * f.paged.length)));
  return f.paged[idx];
}

/* Grow a fitting chunk list to exactly n pieces by halving the longest chunk
   (at a space when there is one) until the count is reached. Every piece is a
   substring of a chunk that already fit, so every piece fits too. */
function balanceChunks(chunks, n) {
  const out = chunks.slice();
  while (out.length < n) {
    let k = 0;
    for (let i = 1; i < out.length; i++) if (out[i].length > out[k].length) k = i;
    const s = out[k];
    if (s.length < 2) break;
    const mid = s.length >> 1;
    const left = s.lastIndexOf(" ", mid), right = s.indexOf(" ", mid);
    // Prefer a space right after punctuation within a quarter of the middle
    // (sentence end first, then clause), so a translation pages at "8. |
    // Vậy…" rather than mid-phrase.
    const tol = s.length >> 2;
    let punct = -1;
    for (const re of [/[.!?…。？！]["'”’)\]]* /g, /[,;:，、；：] /g]) {
      let m;
      while ((m = re.exec(s))) {
        const sp = m.index + m[0].length - 1;
        if (Math.abs(sp - mid) <= tol && (punct < 0 || Math.abs(sp - mid) < Math.abs(punct - mid))) punct = sp;
      }
      if (punct > 0) break;
    }
    let head, tail;
    if (punct > 0) {
      head = s.slice(0, punct); tail = s.slice(punct + 1);
    } else if (left > 0 && (right < 0 || mid - left <= right - mid)) {
      head = s.slice(0, left); tail = s.slice(left + 1);
    } else if (right > 0) {
      head = s.slice(0, right); tail = s.slice(right + 1);
    } else {
      head = s.slice(0, mid); tail = s.slice(mid);
    }
    if (!head || !tail) break;
    out.splice(k, 1, head, tail);
  }
  return out;
}

/* Split cue text into chunks that each fit on one row of `node`, measured on
   the node itself so the real font applies. Breaks at spaces when it can;
   falls back to per-character breaks for unspaced (CJK) text or one over-long
   word. Measurement happens inside one synchronous frame — never painted. */
function splitToFit(node, text) {
  const saved = node.textContent;
  const fits = (s) => { node.textContent = s; return node.scrollWidth <= node.clientWidth; };
  const chunks = [];
  let rest = text;
  while (rest && chunks.length < 20 && node.parentElement && node.parentElement.clientWidth > 0) {
    if (fits(rest)) { chunks.push(rest); rest = ""; break; }
    let units = rest.split(" "), sep = " ";
    if (units.length < 2 || !fits(units[0])) { units = Array.from(rest); sep = ""; }
    // Longest prefix of units that fits (always take at least one).
    let lo = 1, hi = units.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (fits(units.slice(0, mid).join(sep))) lo = mid; else hi = mid - 1;
    }
    chunks.push(units.slice(0, lo).join(sep));
    rest = units.slice(lo).join(sep).trim();
  }
  if (rest || !chunks.length) chunks.push(rest || text);
  // Greedy filling leaves a scrap on the last page ("…đáng chú" / "ý."):
  // re-cut into the same number of near-equal pieces when they all fit.
  if (chunks.length > 1) {
    const even = evenSplit(text, chunks.length);
    if (even && even.every(fits)) { node.textContent = saved; return even; }
  }
  node.textContent = saved;
  return chunks;
}

// `text` cut into n pieces of near-equal length at spaces (characters for
// unspaced scripts), or null when it can't be.
function evenSplit(text, n) {
  const spaced = text.includes(" ");
  const units = spaced ? text.split(" ") : Array.from(text);
  if (units.length < n) return null;
  const sep = spaced ? " " : "";
  const total = text.length;
  const out = [];
  let i = 0;
  for (let k = 1; k < n; k++) {
    const target = total * k / n;
    let len = out.join(sep).length + (out.length ? sep.length : 0);
    let j = i;
    let cur = units[j++];
    // grow the piece while that brings its end closer to the target
    while (j < units.length - (n - k) &&
           Math.abs(len + cur.length + sep.length + units[j].length - target) <
           Math.abs(len + cur.length - target)) {
      cur += sep + units[j++];
    }
    out.push(cur);
    i = j;
  }
  out.push(units.slice(i).join(sep));
  return out.every(Boolean) ? out : null;
}

/* Joint page plan for a same-grid cue pair: [{start, a, b}], non-empty,
   page switch at `start`. Pages break at grid-cell (segs) boundaries grown
   greedily while BOTH lines still fit, so page k of the original and of the
   translation cover the same speech cells, and each page appears at its
   first cell's real audio time. Once one line needs paging, BOTH page on
   the same cells: holding the line that fits whole on every page put the
   whole translated sentence under the original's last piece ('"I'm not
   writing…' over 'Khi Thucydides… ông nói: "Tôi không viết…', 2026-11). A
   page whose text for a line is empty (a sloppy same-grid cell) repeats
   that line's previous page (a repeat is a no-op in setLine). A single cell too
   wide for a line is width-split within that cell's window, splitting only
   the overflowing line(s). Accepted trade-offs: a short ASR cell can give a
   brief page dwell, and cell granularity can mean more page flips than the
   minimal width split. */
function planJoint(nodeA, nodeB, cueA, cueB) {
  if (!nodeA.parentElement || nodeA.parentElement.clientWidth <= 0) {
    return [{ start: cueA.start, a: cueA.text, b: cueB.text }];
  }
  const savedA = nodeA.textContent, savedB = nodeB.textContent;
  const fit = (node, s) => { node.textContent = s; return node.scrollWidth <= node.clientWidth; };
  const join = (x, y) => (x && y ? x + " " + y : x || y);
  const wholeA = fit(nodeA, cueA.text);
  const wholeB = fit(nodeB, cueB.text);
  const pages = [];
  if (wholeA && wholeB) {
    pages.push({ start: cueA.start, a: cueA.text, b: cueB.text });
  } else {
    const segs = cueA.segs;
    const endOf = (k) => (k + 1 < segs.length ? segs[k + 1].start : cueA.end);
    let i = 0;
    while (i < segs.length) {
      const overA = !fit(nodeA, segs[i].a);
      const overB = !fit(nodeB, segs[i].b);
      if (overA || overB) {
        // One cell alone overflows a line: width-split it inside the cell's
        // window, and cut the other line into as many even pieces so its
        // rows advance with it instead of repeating whole.
        let ca = overA ? splitToFit(nodeA, segs[i].a) : null;
        let cb = overB ? splitToFit(nodeB, segs[i].b) : null;
        const n = Math.max(ca ? ca.length : 1, cb ? cb.length : 1);
        if (!ca && n > 1 && segs[i].a) ca = evenSplit(segs[i].a, n);
        if (!cb && n > 1 && segs[i].b) cb = evenSplit(segs[i].b, n);
        if (ca) ca = balanceChunks(ca, n);
        if (cb) cb = balanceChunks(cb, n);
        const s0 = segs[i].start, span = endOf(i) - s0;
        for (let k = 0; k < n; k++) {
          pages.push({
            start: s0 + (span * k) / n,
            a: ca ? ca[Math.min(k, ca.length - 1)] : segs[i].a,
            b: cb ? cb[Math.min(k, cb.length - 1)] : segs[i].b
          });
        }
        i++;
        continue;
      }
      // Greedy grow: extend the page while the next cell still fits jointly.
      let j = i, aT = segs[i].a, bT = segs[i].b;
      while (j + 1 < segs.length &&
             fit(nodeA, join(aT, segs[j + 1].a)) &&
             fit(nodeB, join(bT, segs[j + 1].b))) {
        j++; aT = join(aT, segs[j].a); bT = join(bT, segs[j].b);
      }
      pages.push({ start: segs[i].start, a: aT, b: bT });
      i = j + 1;
    }
    for (let k = 0; k < pages.length; k++) {
      if (!pages[k].a.trim()) pages[k].a = k ? pages[k - 1].a : cueA.text;
      if (!pages[k].b.trim()) pages[k].b = k ? pages[k - 1].b : cueB.text;
    }
  }
  nodeA.textContent = savedA;
  nodeB.textContent = savedB;
  return pages;
}

// Joint plan cache, one per overlay (a.joint). Same invalidation triggers as
// ensureFit: cue pair identity, player width, both rendered font sizes.
function ensureJoint(a, cueA, cueB) {
  const key = (a.overlay.clientWidth || 0) + "|" +
              getComputedStyle(a.lineA).fontSize + "|" + getComputedStyle(a.lineB).fontSize;
  let j = a.joint;
  if (!j || j.cueA !== cueA || j.cueB !== cueB || j.key !== key) {
    j = a.joint = { cueA, cueB, key, pages: planJoint(a.lineA, a.lineB, cueA, cueB) };
  }
  return j.pages;
}

// Last page whose start is <= tMs (page 0 before the first — cue is live, so
// tMs >= cue.start anyway). Pure in tMs: seek/pause/resize ticks all correct.
function pageAt(pages, tMs) {
  let i = 0;
  while (i + 1 < pages.length && pages[i + 1].start <= tMs) i++;
  return pages[i];
}

function fontScale() {
  const n = Number(settings?.ytSubsFontScale);
  return Number.isFinite(n) && n >= 0.6 && n <= 1.8 ? n : 1;
}

function applyFontScale(overlay) {
  overlay.style.setProperty("--hawk-yt-scale", String(fontScale()));
  // Re-render at the new size even while paused; both paging caches
  // (ensureFit, ensureJoint) key on the rendered font size and re-plan.
  // No-op during startOverlay (active not set yet).
  if (active && active.overlay === overlay) active.tick();
}

function startOverlay(cuesA, cuesB) {
  stopOverlay();
  const player = playerEl();
  const video = player && player.querySelector("video");
  if (!player || !video) return false;

  const lineA = el("div", { class: "hawk-yt-line hawk-yt-line-a" });
  const lineB = el("div", { class: "hawk-yt-line hawk-yt-line-b" });
  lineA.style.visibility = "hidden";
  lineB.style.visibility = "hidden";
  const overlay = el("div", { class: "hawk-yt-overlay" }, lineA, lineB);
  // Keep clicks on subtitle text from toggling play/pause or fullscreen, but
  // let mouseup bubble — content.js's selection bubble listens for it.
  overlay.addEventListener("click", (e) => e.stopPropagation());
  overlay.addEventListener("dblclick", (e) => e.stopPropagation());
  applyFontScale(overlay);
  player.appendChild(overlay);

  const a = {
    video, player, overlay, lineA, lineB,
    stA: { cues: cuesA, idx: -1 },
    stB: { cues: cuesB, idx: -1 },
    joint: null, // ensureJoint's page-plan cache
    lastT: -1, rafId: null
  };

  const tick = () => {
    const tMs = a.video.currentTime * 1000;
    const jumped = a.lastT < 0 || Math.abs(tMs - a.lastT) > 1500;
    a.lastT = tMs;
    const ad = a.player.classList.contains("ad-showing");
    const cueA = ad ? null : cueFor(a.stA, tMs, jumped);
    const cueB = ad ? null : cueFor(a.stB, tMs, jumped);
    if (cueA && cueB && cueA.segs && cueA.segs === cueB.segs) {
      // Same-grid pair: page at shared grid-cell boundaries so both lines
      // stay matched in meaning (see planJoint).
      const p = pageAt(ensureJoint(a, cueA, cueB), tMs);
      setLine(a.lineA, p.a);
      setLine(a.lineB, p.b);
    } else {
      // Legacy lockstep paging: when either line must page and both cues
      // cover the same window (alignCues re-buckets one list onto the
      // other's windows), both use the same chunk count and switch together
      // (see chunkFor). Holding the fitting line whole put the whole
      // translation under each of the original's rows ("four and then again
      // the sum that I'm" over "4, và tổng … Vậy trong trường hợp này,",
      // 2026-11). Cues on different windows can't page in step: a fitting
      // line stays whole there.
      const nA = cueA ? chunkCount(a.lineA, cueA) : 0;
      const nB = cueB ? chunkCount(a.lineB, cueB) : 0;
      const sameWin = cueA && cueB &&
        Math.abs(cueA.start - cueB.start) < 50 && Math.abs(cueA.end - cueB.end) < 50;
      const pageN = (nA > 1 && nB > 1) || (sameWin && (nA > 1 || nB > 1)) ? Math.max(nA, nB) : 0;
      setLine(a.lineA, cueA ? chunkFor(a.lineA, cueA, tMs, pageN) : "");
      setLine(a.lineB, cueB ? chunkFor(a.lineB, cueB, tMs, pageN) : "");
    }
  };
  const loop = () => { tick(); a.rafId = requestAnimationFrame(loop); };
  const stopLoop = () => { if (a.rafId) { cancelAnimationFrame(a.rafId); a.rafId = null; } };

  a.onPlay = () => { if (!a.rafId) loop(); };
  a.onPause = () => { stopLoop(); tick(); };
  a.onSeeked = () => { if (!a.rafId) tick(); };
  // Always tick here: rAF is suspended while the page is hidden or occluded
  // (background tab, PiP), and a suspended loop still holds a rafId.
  a.onTimeUpdate = () => tick();
  a.tick = tick;
  a.stopLoop = stopLoop;
  // Chunking depends on the player's pixel width (theater mode, fullscreen,
  // window resize) — re-render on change so cues re-split; chunkFor's width
  // key invalidates the cache. Observing the player, not the lines: setLine
  // resizes the lines and would loop.
  a.resizeObs = new ResizeObserver(() => tick());
  a.resizeObs.observe(player);
  video.addEventListener("play", a.onPlay);
  video.addEventListener("pause", a.onPause);
  video.addEventListener("seeked", a.onSeeked);
  video.addEventListener("timeupdate", a.onTimeUpdate);

  active = a;
  tick();
  if (!video.paused && !video.ended) loop();
  return true;
}

function stopOverlay() {
  stopDictation();
  if (!active) return;
  const a = active;
  active = null;
  a.stopLoop();
  a.resizeObs.disconnect();
  a.video.removeEventListener("play", a.onPlay);
  a.video.removeEventListener("pause", a.onPause);
  a.video.removeEventListener("seeked", a.onSeeked);
  a.video.removeEventListener("timeupdate", a.onTimeUpdate);
  a.overlay.remove();
}

// ---------- Apply / persist ----------

async function applyPair(aVal, bVal, opts = {}) {
  const vid = current?.videoId;
  if (abortCtl) abortCtl.abort();
  abortCtl = new AbortController();
  const signal = abortCtl.signal;
  try {
    // Sequential on purpose: the player-driven fallback in loadCues can only
    // serve one track at a time.
    const baseA = aVal.startsWith("t:") ? current.tracks[Number(aVal.slice(2))] : null;
    const cuesA = await loadCues(aVal, signal);
    // Line B as a YouTube auto-translation can be refused (HTTP 429 on
    // throttled sessions, mostly Firefox) while line A loads fine. Then
    // translate line A with the user's provider instead, like Prime Video
    // and Netflix do — skipping YouTube for a while once it has refused.
    const tlang = bVal.startsWith("tl:") ? bVal.slice(3) : null;
    let cuesB = null;
    if (!tlang || Date.now() - tlRefusedAt > TL_REFUSED_HOLD_MS) {
      try { cuesB = await loadCues(bVal, signal, baseA); }
      catch (e) {
        if (!tlang || signal.aborted || (e && e.name === "AbortError")) throw e;
        // A refusal is YouTube's answer, never an ad's doing; any other
        // failure during an ad is left to the ad wait.
        if (e && e.refused) tlRefusedAt = Date.now();
        else if (adShowing()) throw e;
      }
    }
    if (signal.aborted || !current || current.videoId !== vid) return;
    if (!cuesB) {
      startMtPair(cuesA, baseA, tlang, signal, aVal, bVal, opts);
      return;
    }
    // YouTube's auto-translation can stop partway through a long video. Pair
    // the part it covers; the provider translates the rest (fillTail).
    const fullA = clipCues(cuesA);
    const cutIdx = tlang ? translationCutoff(fullA, clipCues(cuesB)) : -1;
    const cutMs = cutIdx >= 0 ? fullA[cutIdx].start : Infinity;
    const headA = cutIdx >= 0 ? cuesA.filter(c => c.start < cutMs) : cuesA;
    // The coarser track makes the better timeline. Auto-generated tracks are
    // mid-sentence fragments while YouTube re-chunks their translations into
    // full sentences; bucketing the sentences into fragment windows smears
    // sentence tails across lines. Flipping the base instead merges the
    // fragments into complete sentences paired 1:1 with their translation.
    //
    // When both tracks are punctuated (uploaded captions and their
    // translations), pair by aligned sentences instead (core/align.js
    // pairSentences): YouTube spreads a translated sentence over the cues on
    // its own terms, so cue-based pairing showed the next sentence's first
    // word under the current line ("in terms of the future." / "trong tương
    // lai. Tôi") — measured 2026-11 on a TED talk, 19 of 427 windows vs 0.
    // The clause-level segs feed planJoint's one-row paging. Auto-generated
    // tracks carry no punctuation and keep the cue-based paths below.
    const clippedA = clipCues(headA), clippedB = clipCues(cuesB);
    let lineACues, lineBCues, nested;
    if (hasSentences(clippedA) && hasSentences(clippedB)) {
      [lineACues, lineBCues] = pairSentences(headA, cuesB, { segs: true });
    } else if (sameTimeline(clippedA, clippedB)) {
      [lineACues, lineBCues] = groupSharedGrid(clippedA, clippedB);
    } else if ((nested = sharedStartWindows(clippedA, clippedB))) {
      // Auto-translation of an unpunctuated ASR track: the grids nest (see
      // sharedStartWindows) — pair on the start times both share.
      [lineACues, lineBCues] = nested;
    } else if (clippedB.length < clippedA.length * 0.7) {
      lineACues = alignCues(clippedB, clippedA);
      lineBCues = clippedB;
    } else {
      lineACues = clippedA;
      lineBCues = alignCues(clippedA, clippedB);
    }
    // Unpunctuated ASR under a punctuated translation: give each window
    // clause pieces cut at line B's clause marks (core/align.js clauseSegs),
    // so planJoint pages both lines on matching pieces instead of the
    // lockstep pager's middle cut. Windows it can't vouch for keep no segs.
    if (!hasSentences(clippedA) && hasSentences(clippedB)) {
      [lineACues, lineBCues] = clauseSegs(lineACues, lineBCues, {
        words: cuesA.words || null,
        lang: (baseA && baseA.languageCode) || ""
      });
    }
    let tailB = null; // fullA's translations; blank before cutIdx, unused there
    if (cutIdx >= 0) {
      for (const list of [lineACues, lineBCues]) {
        for (const c of list) if (c.end > cutMs) c.end = cutMs;
      }
      tailB = fullA.map(c => ({ start: c.start, end: c.end, text: "" }));
      lineACues = lineACues.concat(fullA.slice(cutIdx));
      lineBCues = lineBCues.concat(tailB.slice(cutIdx));
    }
    if (!startOverlay(lineACues, lineBCues)) return;
    stopAdWatch();
    active.langA = (baseA && baseA.languageCode) || "";
    active.wordsA = cuesA.words || null;
    setButtonState("on", tailB ? tailNote(cutMs) : undefined);
    if (tailB) fillFromProvider(active, fullA, tailB, cutIdx, tlang, signal);
    if (!opts.fromAuto) {
      persistPair(aVal, bVal);
      closePanel();
    }
  } catch (e) {
    if (signal.aborted || (e && e.name === "AbortError")) return;
    const msg = e?.hawkMsg || NETWORK_MSG;
    if (opts.fromAuto && adShowing()) {
      waitForAdEnd(); // the ad, not the captions, made it fail
    } else if (opts.fromAuto) {
      setButtonState("err", msg);
      // A refusal isn't transient on retry timescales, and retrying it is
      // what keeps the throttle going.
      if (!e?.refused) scheduleAutoRetry();
      else stopAdWatch();
    } else {
      showPanelError(msg);
    }
  }
}

// Line B from the user's translation provider (core/sitekit.js's MT client,
// the same pipeline and per-title cache as Prime Video / Netflix). Line A
// shows at once; line B fills in place, playhead-first.
let tlRefusedAt = 0;
let mtKit = null;

function getMtKit() {
  if (!mtKit && globalThis.HawkBL.kit) {
    mtKit = HawkBL.kit({ site: "yt", tracks: () => (current && current.tracks) || [], settings: () => settings });
  }
  return mtKit;
}

function tailNote(ms) {
  const s = Math.floor(ms / 1000);
  const p = (n) => String(n).padStart(2, "0");
  const at = (s >= 3600 ? Math.floor(s / 3600) + ":" + p(Math.floor(s / 60) % 60) : Math.floor(s / 60)) + ":" + p(s % 60);
  return `YouTube's translation ends at ${at}; after that the second line comes from your translation provider`;
}

function startMtPair(cuesA, baseA, tlang, signal, aVal, bVal, opts) {
  if (!getMtKit()) throw mkErr(REFUSED_MSG);
  const lineACues = clipCues(cuesA);
  const lineBCues = lineACues.map(c => ({ start: c.start, end: c.end, text: "" }));
  if (!startOverlay(lineACues, lineBCues)) return;
  stopAdWatch();
  const a = active;
  a.langA = (baseA && baseA.languageCode) || "";
  a.wordsA = cuesA.words || null;
  setButtonState("on", MT_NOTE);
  if (!opts.fromAuto) {
    persistPair(aVal, bVal);
    closePanel();
  }
  fillFromProvider(a, lineACues, lineBCues, 0, tlang, signal);
}

// Translate lineA's cues from index `from` on into lineB, nearest the
// playhead first (a jump moves the work to the new position).
function fillFromProvider(a, lineA, lineB, from, tlang, signal) {
  const kit = getMtKit();
  if (!kit) return;
  kit.translateInto({
    lineA,
    lineB,
    from,
    srcLang: a.langA,
    targetLang: providerLang(tlang),
    titleId: current.videoId,
    tMs: () => a.video.currentTime * 1000,
    signal,
    // Text changed in place under the same cue objects: drop line B's
    // fitted-chunk cache so the next tick re-splits it.
    refresh: () => { if (active === a) { a.lineB._hawkFit = null; a.tick(); } },
    onError: (msg) => { if (active === a) setButtonState("err", msg); }
  }).catch(() => { if (active === a) setButtonState("err", NETWORK_MSG); });
}

// YouTube's translation-language codes -> the providers' (lib/languages.js).
function providerLang(code) {
  const map = { "zh-hans": "zh-CN", "zh-hant": "zh-TW", "iw": "he", "jw": "jv" };
  return map[String(code || "").toLowerCase()] || code;
}

// Auto-apply right after a navigation can fail transiently — a preroll ad
// blocks caption loading until it ends, and a freshly rebuilt player ignores
// early setOption calls. Retry with growing delays instead of giving up.
let autoRetryTimer = null;
let autoAttempts = 0;

function scheduleAutoRetry() {
  if (autoRetryTimer || autoAttempts >= 4) { if (!autoRetryTimer) stopAdWatch(); return; }
  autoAttempts++;
  autoRetryTimer = window.setTimeout(() => {
    autoRetryTimer = null;
    if (!featureOn || active || !current || current.videoId !== currentVideoId()) return;
    autoApplyIfRemembered();
  }, 5000 * autoAttempts);
}

function persistPair(aVal, bVal) {
  const pair = { a: specFromValue(aVal), b: specFromValue(bVal) };
  if (settings) settings.ytSubsLastPair = pair;
  sendMsg({ action: "setSettings", values: { ytSubsLastPair: pair } });
}

function turnOff() {
  stopOverlay();
  stopAdWatch();
  if (abortCtl) { abortCtl.abort(); abortCtl = null; }
  setButtonState("normal");
  if (settings) settings.ytSubsLastPair = null;
  sendMsg({ action: "setSettings", values: { ytSubsLastPair: null } });
  closePanel();
}

function autoApplyIfRemembered() {
  if (!current || current.isLive || !current.tracks.length) return;
  const pair = resolvePair(settings?.ytSubsLastPair);
  if (!pair) return;
  watchAds();
  if (adShowing()) { waitForAdEnd(); return; }
  const run = ++autoRunSeq;
  autoRunning = run;
  // An aborted run settles late; don't let it clear its replacement's flag.
  applyPair(pair.a, pair.b, { fromAuto: true }).finally(() => { if (autoRunning === run) autoRunning = 0; });
}

// YouTube serves no captions while an ad plays, so an auto-apply that runs
// into one can only fail, and a timed retry lands at a random point after
// the ad. Instead: abort, wait, and apply the moment the ad ends. The ad
// class often appears a second AFTER the track list (and the first attempt),
// hence a watch for the whole auto-apply rather than a check at its start.
// Waiting doesn't use up the failure retries. Manual applies are left alone.
const AD_WAIT_MSG = "waiting for the ad to finish";
let adObserver = null;
let adWaiting = false;
let autoRunning = 0;       // id of the auto-apply's applyPair in flight, 0 if none
let autoRunSeq = 0;

function adShowing() { return !!playerEl()?.classList.contains("ad-showing"); }

function stopAdWatch() {
  if (adObserver) { adObserver.disconnect(); adObserver = null; }
  adWaiting = false;
}

function waitForAdEnd() {
  if (autoRunning && abortCtl) { abortCtl.abort(); abortCtl = null; }
  if (autoRetryTimer) { window.clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  adWaiting = true;
  setButtonState("normal", AD_WAIT_MSG);
  watchAds();
}

function watchAds() {
  const p = playerEl();
  if (!p || adObserver) return;
  adObserver = new MutationObserver(() => {
    const ad = p.classList.contains("ad-showing");
    if (ad && !adWaiting && (autoRunning || autoRetryTimer)) waitForAdEnd();
    else if (!ad && adWaiting) {
      adWaiting = false;
      if (featureOn && !active && current && current.videoId === currentVideoId()) {
        autoApplyIfRemembered();
      }
    }
  });
  adObserver.observe(p, { attributes: true, attributeFilter: ["class"] });
}

// ---------- Player button ----------

function makeBtnSvg() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 36 36");
  // Match the native icons exactly: fixed 24x24 like theirs, so YouTube's
  // player-button scaling treats ours identically (percentage-sized SVGs get
  // inflated differently and end up off-center).
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.style.cssText = "display:block !important; width:24px !important; height:24px !important;";
  // Sized to fill ~75% of the viewBox, matching the native icons' proportions.
  const box = document.createElementNS(NS, "rect");
  box.setAttribute("x", "4.5"); box.setAttribute("y", "6.5");
  box.setAttribute("width", "27"); box.setAttribute("height", "23");
  box.setAttribute("rx", "2.5");
  box.setAttribute("fill", "none");
  box.setAttribute("stroke", "#fff");
  box.setAttribute("stroke-width", "2.5");
  const barA = document.createElementNS(NS, "rect");
  barA.setAttribute("x", "8.5"); barA.setAttribute("y", "12.5");
  barA.setAttribute("width", "19"); barA.setAttribute("height", "3");
  barA.setAttribute("fill", "#fff");
  const barB = document.createElementNS(NS, "rect");
  barB.setAttribute("x", "8.5"); barB.setAttribute("y", "19.5");
  barB.setAttribute("width", "12.5"); barB.setAttribute("height", "3");
  barB.setAttribute("fill", "#fff");
  barB.setAttribute("opacity", "0.7");
  svg.append(box, barA, barB);
  return svg;
}

function setButtonState(state, msg) {
  if (!btn) return;
  btn.classList.toggle("hawk-yt-on", state === "on");
  btn.classList.toggle("hawk-yt-err", state === "err");
  btn.classList.toggle("hawk-yt-disabled", state === "disabled");
  const base = "Bilingual subtitles (Hawk Translate)";
  btn.title = msg ? `${base} — ${msg}` : base;
  btn.setAttribute("aria-label", btn.title);
}

function ensureButton() {
  if (btn && btn.isConnected) { refreshButtonAvailability(); return; }
  if (btnObserver) { btnObserver.disconnect(); btnObserver = null; }
  const insert = () => {
    const rc = playerEl()?.querySelector(".ytp-right-controls");
    // Current YouTube groups the buttons in a .ytp-right-controls-left
    // wrapper; a bare child of .ytp-right-controls renders misaligned.
    const controls = rc?.querySelector(".ytp-right-controls-left") || rc;
    if (!controls) return false;
    if (!btn || !btn.isConnected) {
      // Same structure as native buttons: an icon wrapper centering a fixed
      // 24x24 svg inside the 48x40 button.
      const icon = el("span", { class: "hawk-yt-btn-icon" }, makeBtnSvg());
      icon.style.cssText = "display:flex !important; width:100% !important; height:100% !important; align-items:center !important; justify-content:center !important;";
      btn = el("button", { class: "ytp-button hawk-yt-btn", type: "button" }, icon);
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        if (btn.classList.contains("hawk-yt-disabled")) return;
        togglePanel();
      });
      controls.insertBefore(btn, controls.firstChild);
    }
    refreshButtonAvailability();
    return true;
  };
  if (insert()) return;
  const root = playerEl() || document.body;
  btnObserver = new MutationObserver(() => { if (insert()) clearBtnObserver(); });
  btnObserver.observe(root, { childList: true, subtree: true });
  setTimeout(clearBtnObserver, 10000);
}

function clearBtnObserver() {
  if (btnObserver) { btnObserver.disconnect(); btnObserver = null; }
}

function refreshButtonAvailability() {
  if (!btn || !current) return;
  if (current.isLive) setButtonState("disabled", "not available on live streams");
  else if (!current.tracks.length) setButtonState("disabled", "no captions on this video");
  else if (!active) setButtonState("normal", adWaiting ? AD_WAIT_MSG : undefined);
}

// ---------- Chooser panel (shadow DOM; no text selection needed here) ----------

function togglePanel() { if (panelHost) closePanel(); else openPanel(); }

function closePanel() {
  if (!panelHost) return;
  document.removeEventListener("mousedown", onDocMousedown, true);
  panelHost.remove();
  panelHost = null;
  panelUi = null;
}

function onDocMousedown(e) {
  if (!panelHost) return;
  const path = e.composedPath();
  if (path.includes(panelHost) || (btn && path.includes(btn))) return;
  closePanel();
}

function openPanel() {
  const player = playerEl();
  if (!player || !current || current.isLive || !current.tracks.length) return;
  closePanel();

  panelHost = el("div", { class: "hawk-yt-panel-host" });
  const shadow = panelHost.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  shadow.appendChild(style);

  const selA = el("select");
  const selB = el("select");
  current.tracks.forEach((t, i) => {
    selA.appendChild(el("option", { value: "t:" + i }, trackLabel(t)));
  });
  // Auto-translate options first: they are derived from the top line's own
  // track, so their timing pairs one-to-one with it. Human-made tracks are
  // segmented by different translators and can only ever be approximately
  // aligned to the top line.
  if (current.tracks.some(t => t.isTranslatable) && current.translationLanguages.length) {
    const group = el("optgroup", { label: "Auto-translated — best sync with top line" });
    for (const l of current.translationLanguages) {
      group.appendChild(el("option", { value: "tl:" + l.code }, l.name));
    }
    selB.appendChild(group);
  }
  const manualGroup = el("optgroup", { label: "Subtitle tracks — approximate sync" });
  current.tracks.forEach((t, i) => {
    manualGroup.appendChild(el("option", { value: "t:" + i }, trackLabel(t)));
  });
  selB.appendChild(manualGroup);
  const pair = defaultPair();
  selA.value = pair.a;
  selB.value = pair.b;
  if (!selB.value) selB.value = pair.a;

  const sizeVal = el("span", { class: "size-val" });
  const updateSizeLabel = () => { sizeVal.textContent = Math.round(fontScale() * 100) + "%"; };
  const bumpSize = (d) => {
    const next = Math.min(1.8, Math.max(0.6, Math.round((fontScale() + d) * 10) / 10));
    if (settings) settings.ytSubsFontScale = next;
    sendMsg({ action: "setSettings", values: { ytSubsFontScale: next } });
    if (active) applyFontScale(active.overlay);
    updateSizeLabel();
  };
  const smaller = el("button", { type: "button", "aria-label": "Smaller subtitle text" }, "A−");
  smaller.addEventListener("click", () => bumpSize(-0.1));
  const larger = el("button", { type: "button", "aria-label": "Larger subtitle text" }, "A+");
  larger.addEventListener("click", () => bumpSize(0.1));
  updateSizeLabel();

  const errEl = el("div", { class: "err" });
  const applyBtn = el("button", { class: "apply", type: "button" }, "Apply");
  applyBtn.addEventListener("click", () => {
    hidePanelError();
    applyPair(selA.value, selB.value);
  });
  const offBtn = el("button", { type: "button" }, "Off");
  offBtn.addEventListener("click", turnOff);
  // Practices on the subtitles shown, so it needs a running overlay.
  const dictBtn = el("button", {
    type: "button",
    disabled: !active,
    title: active ? "Hide the top line and type what you hear" : "Apply subtitles first"
  }, "Dictation practice");
  dictBtn.addEventListener("click", () => { closePanel(); startDictation(); });

  const panel = el("div", { class: "panel" },
    el("div", { class: "title" }, "Bilingual subtitles"),
    el("label", null, "Top line"), selA,
    el("label", null, "Bottom line"), selB,
    el("label", null, "Text size"),
    el("div", { class: "row size-row" }, smaller, sizeVal, larger),
    el("div", { class: "row" }, applyBtn, offBtn),
    el("div", { class: "row" }, dictBtn),
    errEl
  );
  shadow.appendChild(panel);

  // Keep the player's hotkeys and click-to-pause out of the panel.
  for (const type of ["click", "dblclick", "keydown", "keyup", "mousedown"]) {
    panelHost.addEventListener(type, (e) => e.stopPropagation());
  }
  player.appendChild(panelHost);
  panelUi = { selA, selB, errEl };
  document.addEventListener("mousedown", onDocMousedown, true);
}

// ---------- Dictation ----------

function startDictation() {
  if (dict || !active || !globalThis.HawkBL.dictation) return;
  const a = active;
  dict = HawkBL.dictation.start({
    container: a.player,
    video: a.video,
    cues: a.stA.cues,
    translations: a.stB.cues,
    lang: a.langA,
    words: a.wordsA,
    isSuppressed: () => a.player.classList.contains("ad-showing"),
    setOverlayHidden: (on) => {
      a.overlay.classList.toggle("hawk-dict-hidden", on);
      a.player.classList.toggle("hawk-dict-active", on); // hides YouTube's own CC too
    },
    prefs: { level: settings?.dictLevel, fontScale: settings?.dictFontScale },
    savePrefs: (values) => {
      if (settings) Object.assign(settings, values);
      sendMsg({ action: "setSettings", values });
    },
    accent: "#873c1e",
    onStop: () => { dict = null; }
  });
}

function stopDictation() {
  const d = dict;
  dict = null;
  if (d) d.stop();
}

// Keyboard shortcut (manifest command "toggle-dictation"). Without subtitles
// running there is nothing to practice on, so open the chooser instead.
function toggleDictation() {
  if (dict) stopDictation();
  else if (active) { closePanel(); startDictation(); }
  else openPanel();
}

function showPanelError(msg) {
  if (!panelUi) { setButtonState("err", msg); return; }
  panelUi.errEl.textContent = msg;
  panelUi.errEl.classList.add("show");
}

function hidePanelError() {
  if (panelUi) panelUi.errEl.classList.remove("show");
}

// ---------- Lifecycle ----------

function fullTeardown() {
  stopOverlay();
  if (abortCtl) { abortCtl.abort(); abortCtl = null; }
  closePanel();
  clearBtnObserver();
  if (requestTimer) { clearInterval(requestTimer); requestTimer = null; }
  if (autoRetryTimer) { window.clearTimeout(autoRetryTimer); autoRetryTimer = null; }
  autoAttempts = 0;
  stopAdWatch();
  if (btn) { btn.remove(); btn = null; }
  current = null;
}

function onTracks(payload) {
  if (!featureOn || !onWatchPage()) return;
  const vid = currentVideoId();
  if (vid && payload.videoId && payload.videoId !== vid) return; // stale video
  if (current && current.videoId === payload.videoId && btn) {
    // A slow player (preroll ad, late player response) can publish an empty
    // track list before the real one. Never let an emptier late payload
    // clobber known tracks, and when tracks first appear un-latch the
    // disabled button and honor the remembered pair — the full path below
    // already ran for this video and won't run again.
    if (!payload.tracks.length && current.tracks.length) return;
    const hadTracks = current.tracks.length > 0;
    current = payload;
    refreshButtonAvailability();
    if (!hadTracks && payload.tracks.length && !active) autoApplyIfRemembered();
    return;
  }
  current = payload;
  if (requestTimer) { clearInterval(requestTimer); requestTimer = null; }
  ensureButton();
  autoApplyIfRemembered();
}

// yt-page.js may load before or after us, so re-request a few times until the
// current video's payload arrives.
function requestTracks() {
  if (!onWatchPage()) return;
  if (requestTimer) clearInterval(requestTimer);
  let tries = 0;
  const ask = () => document.dispatchEvent(new CustomEvent(REQUEST_EVENT));
  requestTimer = setInterval(() => {
    tries++;
    if ((current && current.videoId === currentVideoId()) || tries >= 8) {
      clearInterval(requestTimer);
      requestTimer = null;
      return;
    }
    ask();
  }, 500);
  ask();
}

document.addEventListener(TRACKS_EVENT, (e) => {
  if (!featureOn) return;
  let payload = null;
  try { payload = JSON.parse(e.detail); } catch { return; }
  if (payload && Array.isArray(payload.tracks)) onTracks(payload);
});

// SPA-navigation handling. yt-navigate-finish is YouTube's own event and has
// proven unreliable to observe from here, so a URL watchdog is the primary
// mechanism; the event listeners just make the reaction faster when they fire.
let lastNavKey = null;
let trackAsks = 0;

function navKey() {
  return onWatchPage() ? "w:" + (currentVideoId() || "") : "other";
}

function handleNavigation() {
  if (!featureOn) return;
  const k = navKey();
  if (k === lastNavKey) return;
  lastNavKey = k;
  trackAsks = 0;
  fullTeardown();
  requestTracks();
}

window.addEventListener("yt-navigate-finish", handleNavigation);
document.addEventListener("yt-navigate-finish", handleNavigation);
window.setInterval(() => {
  if (!featureOn) return;
  handleNavigation();
  // The initial track-list burst gives up after a few seconds, but a slow
  // player (or a preroll ad) can take much longer to expose the new video's
  // response — keep asking for a while.
  if (onWatchPage() && (!current || current.videoId !== currentVideoId()) && trackAsks < 45) {
    trackAsks++;
    document.dispatchEvent(new CustomEvent(REQUEST_EVENT));
  }
}, 1000);

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.action === "hotkeyDictation" && featureOn && onWatchPage()) toggleDictation();
  return false;
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (settings) {
    for (const k in changes) settings[k] = changes[k].newValue;
  }
  if ("ytSubsFontScale" in changes && active) applyFontScale(active.overlay);
  if ("ytSubsEnabled" in changes) {
    featureOn = changes.ytSubsEnabled.newValue !== false;
    if (!featureOn) fullTeardown();
    else requestTracks();
  }
});

(async () => {
  const s = await sendMsg({ action: "getSettings" });
  if (s && s.ok !== false) settings = s;
  featureOn = !settings || settings.ytSubsEnabled !== false;
  lastNavKey = navKey();
  if (featureOn) requestTracks();
})();

})();
