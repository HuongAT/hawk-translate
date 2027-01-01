"use strict";

// Hawk Bilingual — subtitle overlay + sync loop (site-agnostic core).
//
// Adapted from hawk-translate's yt-subs.js startOverlay/stopOverlay. The
// overlay lives in the light DOM on purpose: its text must stay selectable so
// hawk-translate's select-to-translate bubble (which runs on <all_urls>,
// including Prime Video) keeps working on it — Chrome cannot read selections
// made inside shadow roots.
//
// The cue arrays are treated as live: the loop re-reads cue text every tick,
// so a caller may fill in texts after start() (progressive machine
// translation) and they appear as soon as the playhead enters them.
(() => {

function setLine(node, text) {
  // Collapse the caption's own hard line breaks into spaces: bilingual already
  // doubles the line count, so keeping each language to one (naturally
  // wrapping) line keeps the stack readable.
  const t = text ? text.replace(/\s*\n\s*/g, " ") : "";
  if (node.textContent === t) return;
  node.textContent = t;
  node.style.visibility = t ? "visible" : "hidden";
}

// start({container, video, cuesA, cuesB, classPrefix, fontScale, isSuppressed})
//   container:    element the overlay is appended to (should be the element
//                 that goes fullscreen)
//   video:        the <video> driving the clock
//   cuesA/cuesB:  equal-timeline cue lists ({start,end,text}, ms)
//   classPrefix:  CSS namespace, e.g. "hawk-bl"
//   fontScale:    initial scale factor (CSS var --<prefix>-scale)
//   isSuppressed: optional () => boolean; true blanks both lines (ads etc.)
// Returns a handle { stop, applyFontScale, refresh, stA, stB } or null.
function start(opts) {
  const { container, video, cuesA, cuesB, classPrefix: p, isSuppressed, timeOffset } = opts;
  if (!container || !video) return null;

  const lineA = document.createElement("div");
  lineA.className = `${p}-line ${p}-line-a`;
  const lineB = document.createElement("div");
  lineB.className = `${p}-line ${p}-line-b`;
  // dir=auto per line: either line can hold an RTL language.
  lineA.setAttribute("dir", "auto");
  lineB.setAttribute("dir", "auto");
  lineA.style.visibility = "hidden";
  lineB.style.visibility = "hidden";
  const overlay = document.createElement("div");
  overlay.className = `${p}-overlay`;
  overlay.append(lineA, lineB);
  // Keep clicks on subtitle text from toggling play/pause or fullscreen, but
  // let mouseup bubble — the selection bubble listens for it.
  overlay.addEventListener("click", (e) => e.stopPropagation());
  overlay.addEventListener("dblclick", (e) => e.stopPropagation());
  container.appendChild(overlay);

  const a = {
    video, container, overlay, lineA, lineB,
    stA: { cues: cuesA, idx: -1 },
    stB: { cues: cuesB, idx: -1 },
    lastT: -1, rafId: null, stopped: false
  };

  const cueTextFor = globalThis.HawkBL.align.cueTextFor;
  const tick = () => {
    // timeOffset maps media time to content time — e.g. subtracting time
    // consumed by ads stitched into the same media timeline, which subtitle
    // files know nothing about.
    const tMs = a.video.currentTime * 1000 - (timeOffset ? timeOffset() : 0);
    const jumped = a.lastT < 0 || Math.abs(tMs - a.lastT) > 1500;
    a.lastT = tMs;
    const off = isSuppressed ? isSuppressed() : false;
    setLine(a.lineA, off ? "" : cueTextFor(a.stA, tMs, jumped));
    setLine(a.lineB, off ? "" : cueTextFor(a.stB, tMs, jumped));
  };
  const loop = () => { tick(); a.rafId = requestAnimationFrame(loop); };
  const stopLoop = () => { if (a.rafId) { cancelAnimationFrame(a.rafId); a.rafId = null; } };

  a.onPlay = () => { if (!a.rafId) loop(); };
  a.onPause = () => { stopLoop(); tick(); };
  a.onSeeked = () => { if (!a.rafId) tick(); };
  // Always tick here: rAF is suspended while the page is hidden or occluded
  // (background tab, PiP), and a suspended loop still holds a rafId.
  a.onTimeUpdate = () => tick();
  video.addEventListener("play", a.onPlay);
  video.addEventListener("pause", a.onPause);
  video.addEventListener("seeked", a.onSeeked);
  video.addEventListener("timeupdate", a.onTimeUpdate);

  const applyFontScale = (scale) => {
    overlay.style.setProperty(`--${p}-scale`, String(scale));
  };
  if (opts.fontScale) applyFontScale(opts.fontScale);

  const stop = () => {
    if (a.stopped) return;
    a.stopped = true;
    stopLoop();
    a.video.removeEventListener("play", a.onPlay);
    a.video.removeEventListener("pause", a.onPause);
    a.video.removeEventListener("seeked", a.onSeeked);
    a.video.removeEventListener("timeupdate", a.onTimeUpdate);
    a.overlay.remove();
  };

  tick();
  if (!video.paused && !video.ended) loop();

  return {
    stop,
    applyFontScale,
    // Force a repaint after cue text was filled in behind the playhead.
    refresh: () => { a.lastT = -1; tick(); },
    stA: a.stA,
    stB: a.stB,
    overlay
  };
}

globalThis.HawkBL = globalThis.HawkBL || {};
globalThis.HawkBL.overlay = { start };

})();
