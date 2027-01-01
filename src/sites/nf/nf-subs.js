"use strict";

// Hawk Bilingual — Netflix adapter (isolated world, document_idle).
//
// Consumes the track lists nf-page.js lifts from Netflix's manifests, lets
// the user pair two tracks (or one track + machine translation / a loaded
// subtitle file), fetches and parses the WebVTT/TTML, and drives the shared
// overlay/alignment core. Netflix's video clock is honest content time on
// standard plans, so there is no ad-offset machinery here (ad-tier breaks
// simply pause our lines along with playback; SSAI-style relocation has not
// been observed — revisit if it appears).
//
// Wrapped in an IIFE because all core/ and sites/ scripts share this
// extension's isolated world.
(() => {

const DEBUG = false; // flip to true to trace capture/placement in the console
const log = (...a) => { if (DEBUG) { try { console.log("[hawk-bl nf]", ...a); } catch {} } };
log("nf-subs.js injected (isolated world) on", location.href);

const TRACKS_EVENT = "hawk-nf-tracks";
const REQUEST_EVENT = "hawk-nf-tracks-request";
const PING_EVENT = "hawk-nf-ping";
const PONG_EVENT = "hawk-nf-pong";
const FETCH_EVENT = "hawk-nf-fetch";
const FETCH_REQUEST_EVENT = "hawk-nf-fetch-request";

const EMPTY_ERR = "This subtitle track came back empty.";
const GENERIC_ERR = "Couldn't start bilingual subtitles. Reload the page and try again.";

// Netflix player selectors, all in one place.
const SEL = {
  playerContainer: '.watch-video, [data-uia="video-canvas"], .nf-player-container',
  bottomControls: '.watch-video--bottom-controls-container, [data-uia="controls-standard"]'
};

const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: "Netflix Sans", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .panel {
    width: 300px;
    background: rgba(18, 18, 18, 0.97);
    color: #e6e6e6;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 8px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.5);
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
    padding: 3px;
    font-size: 13px;
  }
  select[size] { height: auto; overflow-y: auto; }
  select option { padding: 3px 6px; border-radius: 3px; }
  select option:checked { background: #b9090b; color: #fff; }
  select optgroup { font-size: 10px; text-transform: uppercase; letter-spacing: 0.05em; color: #9c9c9c; padding-top: 4px; }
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
  button.apply { background: #b9090b; border-color: #b9090b; color: #fff; }
  button.apply:hover { background: #d21012; }
  .err { display: none; margin-top: 8px; font-size: 12px; color: #f4a47a; }
  .err.show { display: block; }
  .size-row button { flex: 0 0 48px; }
  .sync-row button { flex: 0 0 64px; }
  .size-val { flex: 1; text-align: center; align-self: center; color: #cfcfcf; font-size: 12px; }
`;

// ---------- shared kit ----------
//
// Everything the two site adapters must keep in lockstep lives in
// core/sitekit.js (HawkBL.kit): DOM/messaging helpers, track & pair
// resolution, remembered-pair persistence, the page-relay fetcher, and the
// MT client. `current` and `settings` are declared below — the accessors
// run lazily, only after a capture has landed. sdhTag is off: Netflix
// display names already carry "(CC)".
const kit = HawkBL.kit({
  site: "nf",
  fetchEvent: FETCH_EVENT,
  fetchRequestEvent: FETCH_REQUEST_EVENT,
  tracks: () => current?.entry?.tracks || [],
  settings: () => settings,
  sdhTag: false,
  log
});
const {
  el, sendMsg, mkErr, baseLang, isForced, trackLabel, fmtMs,
  specFromValue, findTrackIndex, resolvePair, defaultPair, persistPair,
  fetchBody
} = kit;

// ---------- state ----------

let settings = null;
let featureOn = true;
let entries = [];         // captured manifests [{movieId, when, tracks}]
let current = null;       // { entry, video, container }
let active = null;        // { handle, abortCtl, aVal, bVal }
let fileTrack = null;     // user-loaded subtitle file { name, cues } (session-only)
let fileSyncMs = 0;       // shift applied to the file's timestamps before pairing
let btn = null;
let panelHost = null;
let panelKeeper = null;   // re-mounts the panel when a player re-render drops it
let panelUi = null;
let lastSig = null;
let syncTimer = null;

// ---------- player discovery ----------

function activeVideo() {
  const vids = document.getElementsByTagName("video");
  let best = null, bestArea = 0;
  for (const v of vids) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    if (r.width > 240 && area > bestArea) { bestArea = area; best = v; }
  }
  return best;
}

function playerContainerFor(video) {
  return video.closest(SEL.playerContainer) || video.parentElement;
}

// ---------- manifest matching ----------

function titleIdFromUrl() {
  const m = location.pathname.match(/\/watch\/(\d+)/);
  return m ? m[1] : "";
}

// Exact movieId match from the watch URL wins; otherwise the newest capture
// (Netflix prefetches the next episode's manifest right before it plays).
function resolveCurrentEntry() {
  if (!entries.length) return null;
  const urlId = titleIdFromUrl();
  if (urlId) {
    const hit = entries.find(e => e.movieId === urlId);
    if (hit) return hit;
  }
  return entries.reduce((a, b) => ((b.when || 0) >= (a.when || 0) ? b : a));
}

function mergeEntries(incoming) {
  let changed = false;
  for (const e of incoming) {
    if (!e || !e.movieId || !Array.isArray(e.tracks) || !e.tracks.length) continue;
    const i = entries.findIndex(x => x.movieId === e.movieId);
    if (i >= 0) {
      if ((e.when || 0) >= (entries[i].when || 0)) { entries[i] = e; changed = true; }
    } else {
      entries.push(e); changed = true;
    }
  }
  if (entries.length > 12) entries = entries.slice(-12);
  if (changed) { log("manifests merged; now holding", entries.length); sync(); }
}

function requestTracks() {
  document.dispatchEvent(new CustomEvent(REQUEST_EVENT));
}

// The MAIN-world script can install too late on some browsers. Ping it; no
// pong → inject nf-page.js as a page <script src> (it's a web-accessible
// resource, and its load guard makes double-loading harmless).
function ensurePageHook() {
  let ponged = false;
  const onPong = () => { ponged = true; };
  document.addEventListener(PONG_EVENT, onPong, { once: true });
  document.dispatchEvent(new CustomEvent(PING_EVENT));
  window.setTimeout(() => {
    document.removeEventListener(PONG_EVENT, onPong);
    if (ponged) return;
    log("MAIN-world hook missing — injecting nf-page.js into the page");
    try {
      const s = document.createElement("script");
      s.src = chrome.runtime.getURL("sites/nf/nf-page.js");
      s.onload = () => s.remove();
      (document.head || document.documentElement).appendChild(s);
    } catch (e) {
      log("page-script injection failed:", e?.message);
    }
  }, 800);
}

// ---------- subtitle fetching ----------

async function loadTrack(track, signal) {
  if (!track || !track.url) throw mkErr("That subtitle track isn't available.");
  const cues = HawkBL.parseSubtitleFile(await fetchBody(track.url, signal));
  if (!cues.length) throw mkErr(EMPTY_ERR);
  log("track", track.languageCode, `(${track.displayName})`, "cues:", cues.length,
      "span:", fmtMs(cues[0].start), "→", fmtMs(cues[cues.length - 1].end));
  return cues;
}

// Mismatched-cut warning (core/sitekit.js). It fires after mountOverlay has
// set the button "on" and closed the panel, so surface it without routing
// through showPanelError — its no-panel fallback is setButtonState("err"),
// which would read as a failure while subtitles are visibly working.
function checkSpanAgreement(cuesA, cuesB) {
  kit.checkSpanAgreement(cuesA, cuesB, (warnMsg) => {
    if (panelUi) showPanelError(warnMsg);
    else if (btn) btn.title = `Bilingual subtitles (Hawk Bilingual) — ${warnMsg}`;
  });
}

// ---------- overlay lifecycle ----------

function fontScale() {
  const n = Number(settings?.blFontScale);
  return Number.isFinite(n) && n >= 0.6 && n <= 1.8 ? n : 1;
}

// Host for the button and panel. Netflix covers the player with a transparent
// interaction layer (watch-video--flag-container and friends) whose stacking
// context out-ranks anything injected inside the player container — z-index
// can't escape it. So the clickable UI lives on document.body (or the
// fullscreen element), position: fixed via nf-subs.css.
function buttonTarget() {
  const fs = document.fullscreenElement;
  if (fs && current?.video && fs.contains(current.video)) return fs;
  return document.body;
}

// The subtitle overlay stays inside the player container: it is
// pointer-events: none, only needs to paint above the video, and must follow
// the fullscreen element's subtree to stay visible in fullscreen.
function overlayTarget() {
  const fs = document.fullscreenElement;
  if (fs && current?.video && fs.contains(current.video)) return fs;
  return current?.container || null;
}

function mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts) {
  teardownOverlay();
  const container = overlayTarget() || current.container;
  const handle = HawkBL.overlay.start({
    container,
    video: current.video,
    cuesA: lineA,
    cuesB: lineB,
    classPrefix: "hawk-bl",
    fontScale: fontScale(),
    isSuppressed: () => false
  });
  if (!handle) throw mkErr("Couldn't attach the subtitle overlay.");
  container.classList.add("hawk-bl-active");
  active = { handle, abortCtl, aVal, bVal };
  startControlsWatch();
  setButtonState("on");
  if (!opts.fromAuto) { if (bVal !== "file:") persistPair(aVal, bVal); closePanel(); }
  return handle;
}

function teardownOverlay() {
  stopControlsWatch();
  if (active) {
    if (active.abortCtl) active.abortCtl.abort();
    if (active.handle) active.handle.stop();
    active = null;
  }
  document.querySelectorAll(".hawk-bl-active")
    .forEach(node => node.classList.remove("hawk-bl-active"));
}

// Lift the subtitle lines clear of Netflix's control cluster while it is on
// screen (the .hawk-bl-raised slide, same as Prime's seek-bar signal). The
// controls element can persist while faded, so visibility is checked, not
// just presence.
let controlsWatch = null;
function startControlsWatch() {
  stopControlsWatch();
  controlsWatch = window.setInterval(() => {
    if (!active?.handle?.overlay) return;
    const bar = document.querySelector(SEL.bottomControls);
    const up = !!bar && bar.getBoundingClientRect().height > 0 &&
      getComputedStyle(bar).opacity !== "0";
    active.handle.overlay.classList.toggle("hawk-bl-raised", up);
  }, 250);
}
function stopControlsWatch() {
  if (controlsWatch) { window.clearInterval(controlsWatch); controlsWatch = null; }
}

// ---------- apply / persist ----------

async function applyPair(aVal, bVal, opts = {}) {
  if (!current) return;
  const entry = current.entry;
  const sigAtStart = lastSig;
  const abortCtl = new AbortController();
  const signal = abortCtl.signal;
  if (active && active.abortCtl) active.abortCtl.abort();
  try {
    const trackA = entry.tracks[Number(aVal.slice(2))];
    const cuesA = await loadTrack(trackA, signal);
    if (signal.aborted || lastSig !== sigAtStart) return;

    if (bVal === "file:") {
      if (!fileTrack || !fileTrack.cues.length) throw mkErr("No subtitle file is loaded.");
      const cuesB = fileSyncMs
        ? fileTrack.cues.map(c => ({ start: c.start + fileSyncMs, end: c.end + fileSyncMs, text: c.text }))
        : fileTrack.cues;
      const [lineA, lineB] = HawkBL.align.pairCueLists(cuesA, cuesB);
      mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts);
    } else if (bVal.startsWith("mt:")) {
      await applyMT(cuesA, trackA.languageCode, bVal.slice(3), abortCtl, aVal, bVal, opts);
    } else {
      const trackB = entry.tracks[Number(bVal.slice(2))];
      const cuesB = await loadTrack(trackB, signal);
      if (signal.aborted || lastSig !== sigAtStart) return;
      const [lineA, lineB] = HawkBL.align.pairCueLists(cuesA, cuesB);
      mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts);
      checkSpanAgreement(cuesA, cuesB);
    }
  } catch (e) {
    if (signal.aborted || (e && e.name === "AbortError")) return;
    const msg = e?.hawkMsg || GENERIC_ERR;
    if (opts.fromAuto) setButtonState("err", msg);
    else showPanelError(msg);
  }
}

async function applyMT(cuesA, srcLang, targetLang, abortCtl, aVal, bVal, opts) {
  if (srcLang && baseLang(srcLang) === baseLang(targetLang)) {
    throw mkErr("The bottom line translates into the same language as the top line. Set a different “Translate into” language in Options, or pick a subtitle track for the bottom line.");
  }
  const lineA = HawkBL.align.clipCues(cuesA);
  const lineB = lineA.map(c => ({ start: c.start, end: c.end, text: "" }));
  const handle = mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts);
  await kit.translateInto({
    lineA, lineB, srcLang, targetLang,
    titleId: current.entry.movieId || "",
    tMs: (current.video.currentTime || 0) * 1000,
    signal: abortCtl.signal,
    refresh: () => handle.refresh(),
    onError: (msg) => { setButtonState("err", msg); showPanelError(msg); }
  });
}

function turnOff() {
  teardownOverlay();
  setButtonState("normal");
  kit.forgetPair();
  closePanel();
}

function autoApplyIfRemembered() {
  if (active || !current || !current.entry.tracks.length) return;
  const pair = resolvePair(settings?.blLastPairs?.nf);
  if (pair) applyPair(pair.a, pair.b, { fromAuto: true });
}

// ---------- player button ----------

function makeBtnSvg() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 36 36");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  const box = document.createElementNS(NS, "rect");
  box.setAttribute("x", "4.5"); box.setAttribute("y", "6.5");
  box.setAttribute("width", "27"); box.setAttribute("height", "23");
  box.setAttribute("rx", "2.5");
  box.setAttribute("fill", "none"); box.setAttribute("stroke", "#fff");
  box.setAttribute("stroke-width", "2.5");
  const barA = document.createElementNS(NS, "rect");
  barA.setAttribute("x", "8.5"); barA.setAttribute("y", "12.5");
  barA.setAttribute("width", "19"); barA.setAttribute("height", "3");
  barA.setAttribute("fill", "#fff");
  const barB = document.createElementNS(NS, "rect");
  barB.setAttribute("x", "8.5"); barB.setAttribute("y", "19.5");
  barB.setAttribute("width", "12.5"); barB.setAttribute("height", "3");
  barB.setAttribute("fill", "#fff"); barB.setAttribute("opacity", "0.7");
  svg.append(box, barA, barB);
  return svg;
}

function setButtonState(state, msg) {
  if (!btn) return;
  btn.classList.toggle("hawk-bl-on", state === "on");
  btn.classList.toggle("hawk-bl-err", state === "err");
  btn.classList.toggle("hawk-bl-disabled", state === "disabled");
  const base = "Bilingual subtitles (Hawk Bilingual)";
  btn.title = msg ? `${base} — ${msg}` : base;
  btn.setAttribute("aria-label", btn.title);
}

function makeButton() {
  const b = el("button", { class: "hawk-bl-btn", type: "button" }, makeBtnSvg());
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    log("button click | disabled:", b.classList.contains("hawk-bl-disabled"), "| panelOpen:", !!panelHost);
    if (b.classList.contains("hawk-bl-disabled")) return;
    togglePanel();
  });
  // The player toggles play/pause on pointer activity anywhere on its
  // surface, so no press-shaped event may bubble past the button.
  for (const type of ["dblclick", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]) {
    b.addEventListener(type, (e) => e.stopPropagation());
  }
  return b;
}

function ensureButton() {
  const root = buttonTarget();
  if (!root) return;
  if (btn && btn.parentElement === root) { setButtonState(active ? "on" : "normal"); return; }
  if (!btn) btn = makeButton();
  btn.classList.add("hawk-bl-btn-float");
  root.appendChild(btn);
  showButtonBriefly();
  log("button placed (floating, bottom-right)");
  setButtonState(active ? "on" : "normal");
  window.requestAnimationFrame(() => {
    if (!btn || !btn.isConnected) return;
    const r = btn.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    log("button probe | rect:", JSON.stringify(r),
        "| topmost@center:", top ? top.tagName + "." + (typeof top.className === "string" ? top.className.slice(0, 60) : "(svg)") : "(none)",
        "| isOurs:", top === btn || (top && btn.contains(top)));
  });
}

// Mirror the player controls: reveal on pointer activity, fade when idle,
// stay while paused or while the panel is open.
let btnHideTimer = null;
function keepButtonShown() {
  return !!panelHost || !!(current && current.video && current.video.paused);
}
function showButtonBriefly() {
  if (!btn) return;
  btn.classList.remove("hawk-bl-hidden");
  if (btnHideTimer) { window.clearTimeout(btnHideTimer); btnHideTimer = null; }
  if (keepButtonShown()) return;
  btnHideTimer = window.setTimeout(() => {
    btnHideTimer = null;
    if (btn && !keepButtonShown()) btn.classList.add("hawk-bl-hidden");
  }, 3000);
}

// ---------- chooser panel (shadow DOM) ----------

function togglePanel() { if (panelHost) closePanel(); else openPanel(); }

function closePanel() {
  if (!panelHost) return;
  if (panelKeeper) { window.clearInterval(panelKeeper); panelKeeper = null; }
  document.removeEventListener("mousedown", onDocMousedown, true);
  panelHost.remove();
  panelHost = null;
  panelUi = null;
  showButtonBriefly();
}

function onDocMousedown(e) {
  if (!panelHost) return;
  const path = e.composedPath();
  if (path.includes(panelHost) || (btn && path.includes(btn))) return;
  closePanel();
}

function openPanel() {
  log("openPanel | current:", !!current, "| container:", !!current?.container,
      "| tracks:", current?.entry?.tracks?.length ?? "n/a");
  if (!current || !current.container || !current.entry.tracks.length) return;
  closePanel();

  panelHost = el("div", { class: "hawk-bl-panel-host" });
  const shadow = panelHost.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  shadow.appendChild(style);

  const tracks = current.entry.tracks;
  const selA = el("select", { size: Math.min(Math.max(tracks.length, 2), 4) });
  tracks.forEach((t, i) => selA.appendChild(el("option", { value: "t:" + i }, trackLabel(t))));

  const selB = el("select", { size: 6 });
  const langs = globalThis.HAWK_LANGS || [];
  const fillB = () => {
    selB.textContent = "";
    if (fileTrack) {
      const g = el("optgroup", { label: "Your subtitle file" });
      g.appendChild(el("option", { value: "file:" }, fileTrack.name));
      selB.appendChild(g);
    }
    const nfGroup = el("optgroup", { label: "Netflix subtitles — best sync" });
    tracks.forEach((t, i) => nfGroup.appendChild(el("option", { value: "t:" + i }, trackLabel(t))));
    selB.appendChild(nfGroup);
    if (langs.length) {
      const mtGroup = el("optgroup", { label: "Machine-translate to…" });
      for (const l of langs) mtGroup.appendChild(el("option", { value: "mt:" + l.code }, l.name));
      selB.appendChild(mtGroup);
    }
  };
  fillB();

  const pair = active ? { a: active.aVal, b: active.bVal } : defaultPair();
  selA.value = pair.a;
  selB.value = pair.b;
  if (!selA.value) selA.value = "t:0";
  if (!selB.value) selB.value = tracks.length > 1 ? "t:1" : "t:0";

  const fileInput = el("input", { type: "file", accept: ".srt,.vtt,.ttml,.dfxp,.xml" });
  fileInput.style.display = "none";
  const fileBtn = el("button", { type: "button" }, fileTrack ? `File: ${fileTrack.name}` : "Load subtitle file (.srt/.vtt)…");
  fileBtn.addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const f = fileInput.files && fileInput.files[0];
    if (!f) return;
    try {
      const cues = HawkBL.parseSubtitleFile(await f.text());
      if (!cues.length) { showPanelError("No subtitles found in that file (expected .srt, .vtt or .ttml)."); return; }
      fileTrack = { name: f.name, cues };
      fillB();
      selB.value = "file:";
      fileBtn.textContent = `File: ${f.name}`;
      updateSyncVisibility();
      hidePanelError();
    } catch {
      showPanelError("Couldn't read that file.");
    }
  });

  const sizeVal = el("span", { class: "size-val" });
  const updateSizeLabel = () => { sizeVal.textContent = Math.round(fontScale() * 100) + "%"; };
  const bumpSize = (d) => {
    const next = Math.min(1.8, Math.max(0.6, Math.round((fontScale() + d) * 10) / 10));
    if (settings) settings.blFontScale = next;
    sendMsg({ action: "setSettings", values: { blFontScale: next } });
    if (active && active.handle) active.handle.applyFontScale(next);
    updateSizeLabel();
  };
  const smaller = el("button", { type: "button", "aria-label": "Smaller subtitle text" }, "A−");
  smaller.addEventListener("click", () => bumpSize(-0.1));
  const larger = el("button", { type: "button", "aria-label": "Larger subtitle text" }, "A+");
  larger.addEventListener("click", () => bumpSize(0.1));
  updateSizeLabel();

  const syncVal = el("span", { class: "size-val" });
  const fmtOffset = (ms) => (ms > 0 ? "+" : ms < 0 ? "−" : "") + Math.abs(ms / 1000).toFixed(1) + "s";
  const updateSync = () => { syncVal.textContent = fmtOffset(fileSyncMs); };
  const bumpSync = (d) => {
    fileSyncMs = Math.max(-60000, Math.min(60000, fileSyncMs + d));
    updateSync();
    if (active && active.bVal === "file:") {
      applyPair(active.aVal, "file:", { fromAuto: true });
    }
  };
  const syncEarlier = el("button", { type: "button", "aria-label": "Subtitle file earlier" }, "−0.5s");
  syncEarlier.addEventListener("click", () => bumpSync(-500));
  const syncLater = el("button", { type: "button", "aria-label": "Subtitle file later" }, "+0.5s");
  syncLater.addEventListener("click", () => bumpSync(500));
  updateSync();
  const syncLabel = el("label", null, "File sync");
  const syncRow = el("div", { class: "row sync-row" }, syncEarlier, syncVal, syncLater);
  const updateSyncVisibility = () => {
    const show = selB.value === "file:";
    syncLabel.style.display = show ? "" : "none";
    syncRow.style.display = show ? "" : "none";
  };
  selB.addEventListener("change", updateSyncVisibility);

  const errEl = el("div", { class: "err" });
  const applyBtn = el("button", { class: "apply", type: "button" }, "Apply");
  applyBtn.addEventListener("click", () => { hidePanelError(); applyPair(selA.value, selB.value); });
  const offBtn = el("button", { type: "button" }, "Off");
  offBtn.addEventListener("click", turnOff);

  const panel = el("div", { class: "panel" },
    el("div", { class: "title" }, "Bilingual subtitles"),
    el("label", null, "Top line"), selA,
    el("label", null, "Bottom line"), selB,
    el("div", { class: "row" }, fileBtn),
    fileInput,
    el("label", null, "Text size"),
    el("div", { class: "row size-row" }, smaller, sizeVal, larger),
    syncLabel,
    syncRow,
    el("div", { class: "row" }, applyBtn, offBtn),
    errEl
  );
  shadow.appendChild(panel);
  updateSyncVisibility();

  for (const type of ["click", "dblclick", "keydown", "keyup", "mousedown", "mouseup", "pointerdown", "pointerup", "touchstart", "touchend"]) {
    panelHost.addEventListener(type, (e) => e.stopPropagation());
  }
  (buttonTarget() || current.container).appendChild(panelHost);
  // Netflix's React re-renders drop injected children from the player
  // container; the button survives via sync()'s re-append, the panel
  // needs its own keeper.
  panelKeeper = window.setInterval(() => {
    const root = buttonTarget() || current?.container;
    if (panelHost && root && panelHost.parentElement !== root) {
      log("panel keeper: re-mounting dropped panel");
      root.appendChild(panelHost);
    }
  }, 250);
  try {
    selA.selectedOptions[0]?.scrollIntoView({ block: "nearest" });
    selB.selectedOptions[0]?.scrollIntoView({ block: "nearest" });
  } catch { /* cosmetic */ }
  panelUi = { selA, selB, errEl };
  document.addEventListener("mousedown", onDocMousedown, true);
  showButtonBriefly();
  log("panel mounted | connected:", panelHost.isConnected,
      "| parent:", panelHost.parentElement?.className || "(none)",
      "| rect:", JSON.stringify(panelHost.getBoundingClientRect()));
  window.requestAnimationFrame(() => {
    if (!panelHost || !panelHost.isConnected) return;
    const r = panelHost.getBoundingClientRect();
    const cs = getComputedStyle(panelHost);
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    const name = top ? top.tagName + "." + (typeof top.className === "string" ? top.className : "(svg)") : "(none)";
    log("panel probe | display:", cs.display, "| z:", cs.zIndex, "| opacity:", cs.opacity,
        "| visibility:", cs.visibility, "| transform:", cs.transform, "| filter:", cs.filter,
        "| topmost@center:", name, "| isOurs:", top === panelHost);
  });
}

function showPanelError(msg) {
  if (!panelUi) { setButtonState("err", msg); return; }
  panelUi.errEl.textContent = msg;
  panelUi.errEl.classList.add("show");
}

function hidePanelError() {
  if (panelUi) panelUi.errEl.classList.remove("show");
}

// ---------- lifecycle ----------

function teardown() {
  teardownOverlay();
  closePanel();
  if (btn) { btn.remove(); btn = null; }
  current = null;
  lastSig = null;
}

function sync() {
  if (!featureOn) return;
  if (!/^\/watch\//.test(location.pathname)) {
    if (current || active || btn) teardown();
    return;
  }
  const video = activeVideo();
  if (!video) {
    if (current || active || btn) teardown();
    return;
  }
  const container = playerContainerFor(video);
  // Short/unloaded clips are browse-page previews or trailers, not the feature.
  const shortClip = !Number.isFinite(video.duration) || video.duration < 300;
  if (!container || shortClip) {
    if (lastSig !== "preview") {
      lastSig = "preview";
      teardownOverlay();
      if (btn) { btn.remove(); btn = null; }
      current = null;
    }
    return;
  }
  const entry = resolveCurrentEntry();
  const sig = titleIdFromUrl() + "|" + (video.currentSrc || "") + "|" +
    (entry ? entry.movieId + ":" + entry.tracks.length : "none");

  if (sig !== lastSig) {
    lastSig = sig;
    log("state change — resolved entry:",
        entry ? entry.movieId + " (" + entry.tracks.length + " tracks)" : "none");
    teardownOverlay();
    closePanel();
    current = entry ? { entry, video, container } : null;
    if (current) {
      ensureButton();
      autoApplyIfRemembered();
    } else if (btn) {
      btn.remove(); btn = null;
    }
  } else if (current) {
    current.video = video;
    current.container = container;
    ensureButton();
  }

  if (!entry) requestTracks();
}

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (settings) for (const k in changes) settings[k] = changes[k].newValue;
  if ("blFontScale" in changes && active && active.handle) active.handle.applyFontScale(fontScale());
  if ("blEnabled" in changes) {
    featureOn = changes.blEnabled.newValue !== false;
    if (!featureOn) teardown();
    else sync();
  }
});

document.addEventListener(TRACKS_EVENT, (e) => {
  if (!featureOn) return;
  let payload = null;
  try { payload = JSON.parse(e.detail); } catch { return; }
  if (payload && Array.isArray(payload.entries)) mergeEntries(payload.entries);
});

document.addEventListener("fullscreenchange", () => {
  if (current) ensureButton();
  if (active && active.handle && !active.handle.overlay.isConnected && current) {
    applyPair(active.aVal, active.bVal, { fromAuto: true });
  }
});

// DEBUG tracing: report who actually receives presses aimed at our button.
if (DEBUG) {
  for (const type of ["pointerdown", "click"]) {
    document.addEventListener(type, (e) => {
      if (!btn || !btn.isConnected) return;
      const r = btn.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
      const path = e.composedPath().slice(0, 4)
        .map(n => n.tagName ? n.tagName + "." + (typeof n.className === "string" ? n.className.slice(0, 40) : "(svg)") : String(n))
        .join(" > ");
      log(type, "inside button rect | hitsButton:", e.composedPath().includes(btn), "| path:", path);
    }, true);
  }
}

document.addEventListener("mousemove", () => { if (btn) showButtonBriefly(); }, true);
for (const ev of ["play", "pause", "seeked"]) {
  document.addEventListener(ev, () => { if (btn) showButtonBriefly(); }, true);
}

(async () => {
  const s = await sendMsg({ action: "getSettings" });
  if (s && s.ok !== false) settings = s;
  featureOn = !settings || settings.blEnabled !== false;
  log("nf-subs loaded | featureOn:", featureOn);
  if (!featureOn) return;
  ensurePageHook();
  if (!syncTimer) syncTimer = window.setInterval(sync, 1000);
  sync();
  requestTracks();
})();

})();
