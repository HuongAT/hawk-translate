"use strict";

// Hawk Bilingual — Prime Video adapter (isolated world, document_idle).
//
// Consumes the subtitle-track lists captured by pv-page.js (and the Firefox
// background tee), lets the user pick two tracks (or one track + a
// machine-translated second line), fetches and parses the TTML, and drives
// the shared overlay/alignment core. Runs in all frames; frames without a
// player quietly do nothing.
//
// Wrapped in an IIFE because all core/ and sites/ scripts share this
// extension's isolated world.
(() => {

const DEBUG = false; // flip to true to trace capture/placement/timing in the console
const log = (...a) => { if (DEBUG) { try { console.log("[hawk-bl]", ...a); } catch {} } };
log("pv-subs.js injected (isolated world) on", location.href);

const RES_EVENT = "hawk-bl-resources";
const RES_REQUEST_EVENT = "hawk-bl-resources-request";
const FETCH_EVENT = "hawk-bl-fetch";
const FETCH_REQUEST_EVENT = "hawk-bl-fetch-request";

const EMPTY_ERR = "This subtitle track came back empty.";
const GENERIC_ERR = "Couldn't start bilingual subtitles. Reload the page and try again.";

// All Prime player selectors in one place — Amazon's class names churn, so
// everything here matches loosely on the stable `atvwebplayersdk-` prefix.
const SEL = {
  playerContainer: '.webPlayerSDKContainer, [class*="webPlayerSDKContainer"], [id^="dv-web-player"]',
  atvAny: '[class*="atvwebplayersdk"]',
  // Ad-break indicators (countdown timer / "Ad" badge). Loose fragments only —
  // deliberately NOT a bare [class*="ad"], which matches "loading", "shadow"…
  adIndicator: '[class*="atvwebplayersdk-ad"], [class*="adtimeindicator"], [class*="ad-timer"], [class*="adTimer"], [class*="advertisement"]'
};

const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: "Amazon Ember", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .panel {
    width: 300px;
    background: rgba(18, 20, 24, 0.97);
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
  /* Inline list boxes, not popup dropdowns: the player steals focus back and
     instantly closes native popups (worst in fullscreen). An always-open list
     has nothing to dismiss. */
  select[size] { height: auto; overflow-y: auto; }
  select option { padding: 3px 6px; border-radius: 3px; }
  select option:checked { background: #1a5fb4; color: #fff; }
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
  button:disabled { opacity: 0.4; cursor: default; background: #222; }
  button.apply { background: #1a5fb4; border-color: #1a5fb4; color: #fff; }
  button.apply:hover { background: #2472d4; }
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
// run lazily, only after a capture has landed.
const kit = HawkBL.kit({
  site: "pv",
  fetchEvent: FETCH_EVENT,
  fetchRequestEvent: FETCH_REQUEST_EVENT,
  tracks: () => current?.entry?.subtitleUrls || [],
  settings: () => settings,
  sdhTag: true,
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
let resources = [];       // captured entries [{titleId, materialType, when, subtitleUrls}]
let current = null;       // { entry, video, container }
let active = null;        // { handle, abortCtl, aVal, bVal }
let fileTrack = null;     // user-loaded subtitle file { name, cues } (session-only)
let fileSyncMs = 0;       // shift applied to the file's timestamps before pairing
let btn = null;
let btnObserver = null;
let btnTries = 0;
let panelHost = null;
let panelUi = null;
let lastSig = null;
let syncTimer = null;
let dict = null;          // running dictation session (core/dictation.js) { stop }

// ---------- player discovery ----------

function activeVideo() {
  const vids = document.getElementsByTagName("video");
  let best = null, bestArea = 0;
  for (const v of vids) {
    const r = v.getBoundingClientRect();
    const area = r.width * r.height;
    // Ignore hover-preview and hidden mini players.
    if (r.width > 240 && area > bestArea) { bestArea = area; best = v; }
  }
  return best;
}

// The real Prime web player is wrapped in a webPlayerSDKContainer /
// atvwebplayersdk element. The detail-page auto-preview (and ads) use a plain
// hashed-class container — returning null for those makes sync ignore them.
function playerContainerFor(video) {
  return video.closest(SEL.playerContainer) ||
         video.closest(SEL.atvAny)?.parentElement ||
         null;
}

// ---------- resource matching ----------

function titleIdFromUrl() {
  const m = location.pathname.match(/\/detail\/([A-Za-z0-9]+)/) ||
            location.pathname.match(/\/gp\/video\/detail\/([A-Za-z0-9]+)/);
  if (m) return m[1];
  try {
    const q = new URLSearchParams(location.search);
    return q.get("gti") || q.get("titleId") || q.get("asin") || "";
  } catch { return ""; }
}

function isPlayable(entry) {
  return !/trailer|livestream|live/i.test(entry.materialType || "");
}

// Match a captured resource set to the video that's actually playing. Exact
// title-id match from the URL wins; otherwise the newest non-trailer capture
// (an episode's resources arrive right before its playback, and the URL often
// still shows the season, not the episode).
function resolveCurrentEntry() {
  const usable = resources.filter(e => !e.suspect);
  if (!usable.length) return null;
  const urlId = titleIdFromUrl();
  if (urlId) {
    const hit = usable.find(e => e.titleId && e.titleId === urlId);
    if (hit) return hit;
  }
  const playable = usable.filter(isPlayable);
  const pool = playable.length ? playable : usable;
  return pool.reduce((a, b) => ((b.when || 0) >= (a.when || 0) ? b : a));
}

function mergeResources(incoming) {
  let changed = false;
  for (const e of incoming) {
    if (!e || !Array.isArray(e.subtitleUrls) || !e.subtitleUrls.length) continue;
    const key = e.titleId || e.subtitleUrls[0].url;
    const i = resources.findIndex(x => (x.titleId || x.subtitleUrls[0].url) === key);
    if (i >= 0) {
      if ((e.when || 0) >= (resources[i].when || 0)) { resources[i] = e; changed = true; }
    } else {
      resources.push(e); changed = true;
    }
  }
  if (resources.length > 12) resources = resources.slice(-12);
  if (changed) { log("resources merged; now holding", resources.length, "capture(s)"); sync(); }
}

async function requestResources() {
  document.dispatchEvent(new CustomEvent(RES_REQUEST_EVENT));
  const res = await sendMsg({ action: "pvResources.get" });
  if (res && res.ok && Array.isArray(res.entries)) mergeResources(res.entries);
}

// ---------- TTML fetching ----------

async function loadTrack(track, signal) {
  if (!track || !track.url) throw mkErr("That subtitle track isn't available.");
  const cues = HawkBL.parseTtml(await fetchBody(track.url, signal));
  if (!cues.length) throw mkErr(EMPTY_ERR);
  log("track", track.languageCode, `(${track.displayName}${track.type ? ", " + track.type : ""})`,
      "cues:", cues.length,
      "span:", fmtMs(cues[0].start), "→", fmtMs(cues[cues.length - 1].end),
      "url:", track.url);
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

// Ad-break watch: a cheap 200ms poll for a visible ad indicator inside the
// player. Two jobs:
//  - isSuppressed: subtitles blank for the whole ad break.
//  - time correction: Prime stitches ads into the same media timeline, so
//    after a break video.currentTime runs ahead of the *content* by the ad's
//    length — while the subtitle files are timed to content only. We measure
//    how much media time each break consumed (adAccumMs) and the overlay
//    subtracts it. (Limitation: breaks that played before Apply, or skipped
//    by seeking, can't be measured — the pairing is only as good as what we
//    observed. The exception is the pre-roll, whose start the playlist
//    declares: see planJoin. Otherwise a late join leaves the offset
//    unbounded, so the seek bar is free to correct it.)
let adShowing = false;
let adWatchTimer = null;
let adStartClock = null;
let adLastClock = 0;
let adSeekVideo = null;
let adOnSeeking = null;
let adOnWaiting = null;
// Playback stalls mark the exact content<->ad switch points; the ad indicator
// fades in/out around a second late. Anchor measurements to the last stall.
let adStallClock = null;
let adStallAt = 0;
let adEndedAt = 0;
// After an ad break or a big seek the media↔content offset is unknown until
// the seek bar confirms it — show nothing rather than wrong text. Falls back
// to the best guess if the controls stay hidden too long.
//
// How long to hold depends on how wrong the guess could be, which is exactly
// what sureErrMs bounds — so don't use one constant for both cases:
//
//   bounded (a cleanly measured pod: sureErrMs finite and small) — releasing
//     early costs a couple of seconds of misalignment, which beats a blackout.
//     Hold only long enough that a VISIBLE seek bar can still confirm first
//     and win: barTracksClock needs a >=2.5s baseline of 1:1 bar/clock
//     tracking before any reading may vote, so anything under ~3s would
//     release before the accurate path could ever land, and the guess would
//     always ship.
//   unbounded (sureErrMs Infinity: an implausible pod was dropped, or the
//     watch joined mid-stream before any boundary snap) — the guess can be a
//     whole pod out, 30-90s, i.e. text from a different scene. Keep holding.
let offsetTrusted = true;
let distrustAt = 0;
let lastUiCt = null;
const TRUST_FALLBACK_MS = 8000;      // error unbounded — wrong text would be badly wrong
const TRUST_FALLBACK_OK_MS = 3500;   // error bounded — >= the bar's 2.5s vote baseline
const TRUST_ERR_OK_MS = 4000;        // "bounded" = within two pod measurements

// ---------- the two offset accumulators ----------
//
//   adAccumMs     the APPLIED offset (media clock → content time). This is what
//                 adTimeOffset() hands the overlay, and the seek bar is allowed
//                 to refine it because the bar is the most precise source there
//                 is (it is the player's own content clock).
//   sureOffsetMs  the SAME offset derived without ever consulting the seek bar:
//                 the static lead, plus pod durations measured by the watcher,
//                 plus exact boundary snaps. sureErrMs bounds its error, 0 means
//                 provably exact.
//
// INVARIANT: nothing derived from the seek bar may write sureOffsetMs/sureErrMs/
// adMeasuredMs — `noteSureOffset` is their only writer and every call site is
// bar-independent by construction. That separation is the whole point: while the
// bar wrote the only accumulator, comparing the bar against it was
// self-fulfilling, so the bar's ambiguous semantics could never be checked.
let adAccumMs = 0;
let sureOffsetMs = 0;
let sureErrMs = Infinity;
let adMeasuredMs = 0;
let joinedAtTop = false;
// A single pod longer than this is a misread indicator, not an ad break (a
// latched indicator once blanked a whole title). Never added to the offset.
const MAX_POD_MS = 240000;
const POD_ERR_MS = 2000; // stall-anchored pod measurement is good to ~±2s
// The ad indicator animates in ~1s late, so a declared pre-roll is still
// "about to start" this far past its playlist position.
const PRE_ROLL_SLACK_MS = 2500;
// Media-clock start (ms) of the declared pre-roll while it is still expected:
// the start of the first pod the watch sees, in place of the late moment the
// indicator showed. Cleared once used, on a user seek, or when the pre-roll
// fails to show up in time.
let preRollAnchorMs = null;

function distrustOffset(reason) {
  offsetTrusted = false;
  distrustAt = performance.now();
  log("offset needs calibration (" + reason + ") — subtitles held until the seek bar " +
      "confirms, or " + trustFallbackMs() + "ms (est \u00b1" +
      (Number.isFinite(sureErrMs) ? Math.round(sureErrMs) + "ms" : "unbounded") + ")");
}

// Stitched-playlist metadata captured with the subtitle tracks (ads-plan
// streams): { leadMs, runtimeMs, boundaries, adSlots }. Null on plain streams.
function streamTimeline() {
  return (current && current.entry && current.entry.timeline) || null;
}

function baseOffsetMs() {
  const tl = streamTimeline();
  return (tl && tl.leadMs) || 0;
}

// Media-clock position of the pre-roll pod, or null: no pre-roll declared, a
// pre-roll split by a bumper (ambiguous), or a capture predating the field.
function preRollAtMs() {
  const tl = streamTimeline();
  return (tl && Number.isFinite(tl.preRollAtMs)) ? tl.preRollAtMs : null;
}

// What is already known about the offset at the moment the ad watch starts.
// The watch only starts after the TTML fetch, so on a title that opens with an
// ad it usually joins mid-pod: the pod's head played unseen, and measuring from
// the first tick undercounts it — subtitles then run early by exactly that.
//
//   exact     no ad time can have played unmeasured, so the lead-only referee
//             is exact (sureErrMs 0)
//   anchorMs  the declared pre-roll's media-clock start, used as the first
//             pod's start instead of the late moment the watch saw it
//   hold      hold subtitles until the seek bar confirms (the guess is unbounded)
//
// Claiming "exact" when it isn't is the costly mistake: offsetPlausible then
// refuses the seek bar's correct reading for good. An unbounded referee lets
// the first visible bar reading fix the offset — the state a user seek leaves
// behind, which is why jumping back to the start used to repair it.
//
// An ad on screen counts as the pre-roll only while the clock is within one
// pod of its start AND short of the first feature boundary — no mid-roll can
// begin before content reaches it, so a short opening segment can't pass a
// mid-roll off as the pre-roll.
function planJoin(clock, lead, preRollAt, adSlots, adOnScreen, firstBoundary) {
  if (preRollAt != null) {
    const into = clock - preRollAt;
    const maxInto = Math.min(MAX_POD_MS, firstBoundary > 0 ? firstBoundary : Infinity);
    if (adOnScreen && into >= -PRE_ROLL_SLACK_MS && into < maxInto) {
      return { exact: true, anchorMs: preRollAt, hold: false, reason: "joined mid-pre-roll" };
    }
    if (!adOnScreen && into <= PRE_ROLL_SLACK_MS) {
      return { exact: true, anchorMs: preRollAt, hold: false, reason: "joined before the pre-roll" };
    }
    return { exact: false, anchorMs: null, hold: true,
             reason: adOnScreen ? "joined mid-pod" : "joined after the pre-roll" };
  }
  // No usable pre-roll position: a pod already on screen has an unknown head.
  if (adOnScreen) return { exact: false, anchorMs: null, hold: true, reason: "joined mid-pod" };
  if (clock <= lead + 8000) return { exact: true, anchorMs: null, hold: false, reason: "joined at top" };
  // Mid-stream: pods before here went unmeasured. Hold only where ads exist.
  return { exact: false, anchorMs: null, hold: adSlots > 0, reason: "joined mid-stream" };
}

// Total FEATURE content runtime, when the capture carried it. isFinite-gated on
// purpose: entries captured before the field existed (a stale storage.session
// mirror, or an already-open tab whose MAIN-world pv-page.js predates an
// extension update) report "unknown", which only disables the bounds below.
function runtimeMs() {
  const tl = streamTimeline();
  return (tl && Number.isFinite(tl.runtimeMs) && tl.runtimeMs > 0) ? tl.runtimeMs : 0;
}

// video.duration counts ALL stitched material, so once the feature runtime is
// known the stream's total ad load is known at t=0 — and the offset can never
// legitimately exceed lead + that.
function adBudgetMs() {
  const rt = runtimeMs();
  const v = current && current.video;
  const d = v && Number.isFinite(v.duration) ? v.duration * 1000 : 0;
  if (!rt || !d) return null;
  const budget = d - rt - baseOffsetMs();
  return budget > 0 ? budget : null;
}

function clockMs() {
  const v = current && current.video;
  return v && Number.isFinite(v.currentTime) ? v.currentTime * 1000 : 0;
}

// The ONLY writer of the bar-independent referee. Keep every call site
// bar-independent — see the invariant above.
function noteSureOffset(ms, err) {
  sureOffsetMs = Math.max(0, ms);
  sureErrMs = err;
}

// Sanity bounds for a BAR-DERIVED offset. Unambiguous sources (lead seed, pod
// measurement, boundary snap, seek reset) pass { trusted: true } and skip these;
// they are the ground truth these bounds are written in terms of. Violations log
// and reject the write — never clamp silently, never throw.
function offsetPlausible(ms, source) {
  const rt = runtimeMs();
  if (rt) {
    const feat = clockMs() - ms;
    if (feat < -3000 || feat > rt + 5000) {
      log("offset rejected (" + source + "): content time", Math.round(feat / 1000) + "s outside 0–" +
          Math.round(rt / 1000) + "s");
      return false;
    }
  }
  const budget = adBudgetMs();
  if (budget != null && ms > baseOffsetMs() + budget + 3000) {
    log("offset rejected (" + source + "):", Math.round(ms / 1000) + "s exceeds lead+ad budget",
        Math.round((baseOffsetMs() + budget) / 1000) + "s");
    return false;
  }
  // A bar-derived offset must agree with the bar-independent estimate to within
  // that estimate's own error bound (plus the bar's ±1s quantisation). This is
  // the check that contains a wrong semantics latch: mis-adding leadMs puts the
  // target a whole leadMs away from an exact referee, so the write is refused and
  // the exact value stands until validateBarLatch retracts the latch. With no
  // credible referee (sureErrMs = Infinity, e.g. after a user seek) there is
  // nothing to check against and the bar is trusted, as before.
  if (Number.isFinite(sureErrMs) && Math.abs(ms - sureOffsetMs) > sureErrMs + 2500) {
    log("offset rejected (" + source + "):", Math.round(ms / 1000) + "s disagrees with the",
        Math.round(sureOffsetMs / 1000) + "s referee (±" + Math.round(sureErrMs / 1000) + "s)");
    return false;
  }
  return true;
}

// The one door for the APPLIED offset.
function applyOffset(ms, source, opts) {
  opts = opts || {};
  if (!opts.trusted && !offsetPlausible(ms, source)) return false;
  adAccumMs = Math.max(0, ms);
  return true;
}

// The hold on subtitles after a distrust, in ms — short when the offset we
// would fall back to is provably close, long when it could be a whole pod out.
function trustFallbackMs() {
  return Number.isFinite(sureErrMs) && sureErrMs <= TRUST_ERR_OK_MS
    ? TRUST_FALLBACK_OK_MS
    : TRUST_FALLBACK_MS;
}

function offsetUsable() {
  return offsetTrusted || performance.now() - distrustAt > trustFallbackMs();
}

// ---------- seek-bar semantics ----------
//
// The bar's ABSOLUTE value is ambiguous on stitched streams:
//   "lead"     BAR = leadMs + contentTime  (counts the bumper as content) → offset = clamped + leadMs
//   "feature"  BAR = contentTime           (feature-relative)             → offset = clamped
// The two differ by exactly leadMs, so any bar-independent estimate with error
// under leadMs/2 separates them outright — that is what sureOffsetMs is for. A
// third case, a bar that merely mirrors the media clock, needs no branch: it
// yields clamped == 0, so the "lead" formula gives exactly leadMs (correct until
// ads accrue) and the ambiguity guard in calibrateFromUi then protects it.
//
// Only "lead" has ever been measured on a real title (verified against the
// player's own captions, 2026-07); "feature" is inferred-possible, so the code
// determines the class from evidence and logs it rather than assuming.
let barSemantics = null;   // null = undecided | "lead" | "feature"
let barSemSrc = "";        // "" | "measured" | "exact" ("exact" freezes the latch)
let barLatchedAt = 0;
let barChanges = 0;
let barVote = null;        // { verdict, at } — one tick is never enough
let barAnchor = null;      // { ct, clock } baseline for barTracksClock
let barDisagreeSince = 0;
let lastClamped = null;
const barSemCache = new Map(); // titleId → verdict, so re-Apply doesn't re-guess
const BAR_CLASS_MIN_LEAD = 4000; // below this the two classes are inside the noise
const BAR_QUANT_MS = 1200;       // aria-valuetext is whole seconds: ±1000ms, plus slack

function titleKey() {
  return (current && current.entry && current.entry.titleId) || "";
}

// A reading only witnesses content time if the bar is LIVE and tracking content.
// d(BAR)/d(CLOCK) == 1 during the feature under BOTH semantics, and 0 inside a
// pod — so this test is hypothesis-independent.
//
// LOAD-BEARING: inside a pod (including the ~1s before the indicator animates
// in, where calibrateFromUi still runs) the bar is frozen while the clock runs,
// so `clamped` sweeps upward through leadMs and mimics "feature" exactly. This
// gate is what makes the classifier safe there. Do not weaken it.
function barTracksClock(ct, clock) {
  if (!barAnchor) { barAnchor = { ct, clock }; return false; }
  const dc = clock - barAnchor.clock, db = ct - barAnchor.ct;
  if (dc < 0 || dc > 20000) { barAnchor = { ct, clock }; return false; }
  if (dc < 2500) return false;                 // need a seconds-long baseline
  if (Math.abs(db - dc) <= BAR_QUANT_MS) return true;
  // The 1:1 relationship broke — a pod, a seek, or the player relocating the
  // clock at a pod edge. The baseline is stale, so start a fresh one rather than
  // waiting out the 20s window with a poisoned anchor (which would block every
  // vote and the latch validator for that whole stretch).
  barAnchor = { ct, clock };
  return false;
}

// Is the referee sharp enough to tell the two classes apart?
function barCredible() {
  const lead = baseOffsetMs();
  return lead >= BAR_CLASS_MIN_LEAD && sureErrMs <= lead / 2 - BAR_QUANT_MS;
}

// Offset implied by a bar reading under the decided (or best-refereed) semantics.
function barTargetMs(clamped) {
  const lead = baseOffsetMs();
  if (barSemantics === "feature") return clamped;
  if (barSemantics === "lead") return clamped + lead;
  // Undecided: pick the candidate nearer the referee instead of assuming a
  // class. The candidates differ by exactly leadMs, so with a credible referee
  // the pick is unambiguous — and a class-"feature" title is therefore handled
  // correctly from the first frame, before any latch exists. With no credible
  // referee, fall back to "lead": the only class ever measured.
  if (!barCredible()) return clamped + lead;
  return Math.abs(clamped - sureOffsetMs) < Math.abs(clamped + lead - sureOffsetMs)
    ? clamped : clamped + lead;
}

function classifyBar(clamped) {
  const lead = baseOffsetMs();
  if (lead < BAR_CLASS_MIN_LEAD) return;
  if (barSemSrc === "exact") return;           // proven against an exact referee
  if (!barCredible()) return;
  const resid = clamped - (sureOffsetMs - lead); // ≈0 under "lead", ≈+leadMs under "feature"
  const tol = lead / 2 - BAR_QUANT_MS;
  let verdict = null;
  if (Math.abs(resid) <= tol) verdict = "lead";
  else if (Math.abs(resid - lead) <= tol) verdict = "feature";
  if (verdict) castBarVote(verdict, sureErrMs === 0, resid);
}

function castBarVote(verdict, exact, resid) {
  if (barSemantics === verdict) {
    if (exact && barSemSrc !== "exact") {
      barSemSrc = "exact";
      log("bar semantics CONFIRMED exactly (" + verdict + ", resid " + Math.round(resid) + "ms)");
    }
    barVote = null;
    return;
  }
  if (!exact) {
    // Two agreeing readings at least a second apart.
    if (!barVote || barVote.verdict !== verdict) { barVote = { verdict, at: performance.now() }; return; }
    if (performance.now() - barVote.at < 1000) return;
  }
  if (barSemantics) {
    if (barChanges >= 2) { log("bar semantics frozen after 2 changes — ignoring", verdict); return; }
    if (performance.now() - barLatchedAt < 10000) return; // cool-down
  }
  const was = barSemantics;
  barSemantics = verdict;
  barSemSrc = exact ? "exact" : "measured";
  barLatchedAt = performance.now();
  barVote = null;
  barDisagreeSince = 0;
  if (was) barChanges++;
  const key = titleKey();
  if (key) {
    barSemCache.set(key, verdict);
    if (barSemCache.size > 8) barSemCache.delete(barSemCache.keys().next().value);
  }
  log("bar semantics " + (was ? "CORRECTED " + was + "→" + verdict : "LATCHED " + verdict) +
      " (" + barSemSrc + ", resid " + Math.round(resid) + "ms)" +
      (verdict === "feature" ? " — feature-relative bar, first ever observed" : ""));
  // Re-derive the applied offset from the newest reading. core/overlay.js reads
  // timeOffset() every tick, so the correction lands on the next frame.
  if (lastClamped != null) {
    applyOffset(barTargetMs(lastClamped), "semantics latch", { trusted: true });
    offsetTrusted = true;
  }
}

// A latch that keeps disagreeing with a credible referee is wrong, not noisy.
function validateBarLatch(clamped) {
  const lead = baseOffsetMs();
  if (!barSemantics || !barCredible()) { barDisagreeSince = 0; return; }
  const expect = barSemantics === "feature" ? sureOffsetMs : sureOffsetMs - lead;
  if (Math.abs(clamped - expect) <= lead / 2) { barDisagreeSince = 0; return; }
  if (!barDisagreeSince) { barDisagreeSince = performance.now(); return; }
  if (performance.now() - barDisagreeSince < 15000) return;
  barDisagreeSince = 0;
  if (barSemSrc === "exact") { log("WARN bar disagrees with an exactly-confirmed latch — keeping it"); return; }
  log("bar latch retracted (" + barSemantics + " kept disagreeing with the referee)");
  barSemantics = null;
  barSemSrc = "";
  barVote = null;
  const key = titleKey();
  if (key) barSemCache.delete(key);
}

function resetBarSemantics() {
  barAnchor = null;
  barVote = null;
  barChanges = 0;
  barDisagreeSince = 0;
  lastClamped = null;
  barLatchedAt = 0;
  barSemantics = barSemCache.get(titleKey()) || null;
  barSemSrc = barSemantics ? "measured" : "";
}

// A layout box is NOT enough to call a player element "showing": Prime keeps
// ad-transition UI (e.g. atvwebplayersdk-ad-resume-message) mounted and hides
// it with the `atvwebplayersdk-visibility-hidden` class (visibility:hidden),
// which still reports a non-zero getBoundingClientRect. Honour the computed
// visibility/display so a hidden element never reads as present.
//
// Deliberately does NOT consider opacity — see elementOnScreen. Ad indicators
// can be drawn in the control-bar layer that Prime fades out when the mouse
// goes idle; treating a faded-but-present indicator as "gone" mid-pod would
// end the ad break early, double-count the pod's duration and corrupt the
// offset. visibility/display is the behaviour verified against live ad pods.
function elementVisible(node) {
  const r = node.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  const cs = getComputedStyle(node);
  return cs.visibility !== "hidden" && cs.display !== "none";
}

// Stricter test for "is this actually on screen right now", used only for the
// seek bar: Prime hides the control bar by FADING AN ANCESTOR to opacity:0,
// which own-node visibility/display cannot see. checkVisibility() resolves
// opacity/visibility/display/content-visibility including ancestors. Present
// in Firefox 128+ and Chrome 116+ (both builds' floors), so the fallback is
// only a safety net — and an approximate one, since `opacity` does not
// inherit and a faded ancestor leaves this node's computed opacity at 1.
function elementOnScreen(node) {
  if (typeof node.checkVisibility === "function") {
    const r = node.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    return node.checkVisibility({
      visibilityProperty: true,
      opacityProperty: true,
      contentVisibilityAuto: true
    });
  }
  return elementVisible(node);
}

function adIndicatorVisible(root) {
  for (const node of root.querySelectorAll(SEL.adIndicator)) {
    if (elementVisible(node)) {
      if (DEBUG) {
        const sig = node.tagName + "." + String(node.className);
        if (sig !== lastAdSig) { lastAdSig = sig; log("ad-indicator MATCH:", sig, node); }
      }
      return true;
    }
  }
  if (DEBUG && lastAdSig !== "") { lastAdSig = ""; log("ad-indicator: no visible match"); }
  return false;
}
let lastAdSig = "";

// Prime's seek bar exposes the true CONTENT position as aria-valuetext
// ("0:40:19"). It's the only reliable content-time source on ad-supported
// streams (the media clock gets relocated around ad pods). Amazon keeps the
// slider MOUNTED and fades the control bar out, so a found element is not
// proof the bar is on screen — only a visibly-rendered one is a live reading
// (else the overlay stays raised after the bar has gone).
const UI_TIME_RE = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/;

// The seek bar is identified by value SHAPE, not by class or role: the first
// element whose aria-valuetext parses as a timecode and is actually on screen.
// `anyVisibility` is for the DEBUG dump only, which wants the node even while
// the controls are faded out.
function sliderNode(root, anyVisibility) {
  for (const s of root.querySelectorAll("[aria-valuetext]")) {
    // Match the timecode BEFORE the visibility test: the regex is pure string
    // work, while elementOnScreen forces style/layout. Most candidates (volume
    // slider et al.) never match, so this keeps the 200ms watcher cheap.
    if (!UI_TIME_RE.test((s.getAttribute("aria-valuetext") || "").trim())) continue;
    if (!anyVisibility && !elementOnScreen(s)) continue;
    return s;
  }
  return null;
}

function contentTimeFromUi(root) {
  const s = sliderNode(root);
  if (!s) return null;
  const m = UI_TIME_RE.exec((s.getAttribute("aria-valuetext") || "").trim());
  if (!m) return null;
  return ((m[1] ? Number(m[1]) : 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000;
}

// Runs outside ad breaks. Returns whether the player controls are on screen
// (the seek bar only exists in the DOM while they are). Skipped while seeking
// (during a scrub the valuetext shows the drag target, not the playing
// position); while paused, a reading is only trusted when it's stable across
// two consecutive ticks (a drag changes it every tick).
function calibrateFromUi(root, video) {
  const ct = contentTimeFromUi(root);
  if (ct == null) { lastUiCt = null; barAnchor = null; return false; }
  if (video.seeking) { lastUiCt = null; barAnchor = null; return true; }
  if (video.paused && ct !== lastUiCt) { lastUiCt = ct; return true; }
  lastUiCt = ct;
  const clock = video.currentTime * 1000;
  const off = clock - ct;
  if (off < -5000) return true; // content ahead of media time is nonsense; stale read
  const clamped = Math.max(0, off);
  // Only a live, content-tracking bar may vote on the semantics (see
  // barTracksClock — this is what keeps a frozen in-pod bar from mimicking the
  // "feature" class). Applying the offset does not need the gate; that path is
  // protected by the ambiguity guard and offsetPlausible instead.
  if (barTracksClock(ct, clock)) {
    lastClamped = clamped;
    validateBarLatch(clamped);
    classifyBar(clamped);
  }
  const target = barTargetMs(clamped);
  // A bar that DISAGREES with the clock is proof of content time — calibrate
  // from it. A bar that AGREES with the clock is ambiguous (offset truly zero,
  // or the bar mirrors stitched time), so it must never zero a nonzero believed
  // offset — the static lead, pod measurements and boundary snaps own the
  // offset in that case.
  //
  // Compare LIKE WITH LIKE, and against the bar-INDEPENDENT belief: `clamped` is
  // ads-only under the "lead" class, while sureOffsetMs is lead+ads. Using the
  // raw values would make this guard fire forever on a stitched title before its
  // first ad — clamped 0 vs lead — so the bar could never confirm the offset and
  // every post-ad/post-seek hold would run the full TRUST_FALLBACK_MS instead.
  if (clamped < 2000 && sureOffsetMs - baseOffsetMs() > 2000) return true;
  if (Math.abs(target - adAccumMs) > 1200) {
    const was = adAccumMs;
    if (applyOffset(target, "seek bar", {})) {
      log("content-time calibration:", Math.round(target / 1000) + "s (was",
          Math.round(was / 1000) + "s)");
    }
  }
  if (!offsetTrusted) log("offset confirmed by seek bar — subtitles released");
  offsetTrusted = true;
  return true;
}

function adTimeOffset(video) {
  if (adShowing && adStartClock != null) {
    return adAccumMs + Math.max(0, video.currentTime - adStartClock) * 1000;
  }
  return adAccumMs;
}

function startAdWatch(root, video) {
  stopAdWatch();
  adLastClock = video.currentTime;
  adMeasuredMs = 0;
  resetBarSemantics();
  // Stitched-playlist streams carry fixed non-feature material (bumpers)
  // before the feature — that part of the offset is known statically.
  //
  // "Joined at top" (plan.exact) means no pod can have played unmeasured, so
  // the lead-only offset is provably exact — which makes the referee exact,
  // and lets the very first live bar reading settle the semantics outright.
  // See planJoin for when that holds.
  const lead = baseOffsetMs();
  const tl = streamTimeline();
  const plan = planJoin(video.currentTime * 1000, lead, preRollAtMs(),
                        (tl && tl.adSlots) || 0, root.isConnected && adIndicatorVisible(root),
                        tl && tl.boundaries && tl.boundaries.length ? tl.boundaries[0] : null);
  joinedAtTop = plan.exact;
  preRollAnchorMs = plan.anchorMs;
  noteSureOffset(lead, plan.exact ? 0 : Infinity);
  applyOffset(lead, "static lead", { trusted: true });
  log("ad watch " + plan.reason + " at clock", Math.round(video.currentTime) + "s" +
      (plan.anchorMs != null ? "; pre-roll anchored at " + Math.round(plan.anchorMs) + "ms" : "") +
      (plan.exact ? "" : "; offset unbounded"));
  if (plan.hold) distrustOffset(plan.reason);
  if (adAccumMs) {
    log("stitched-playlist stream — static lead", Math.round(adAccumMs) + "ms applied" +
        (tl.adSlots ? "; " + tl.adSlots + " ad slot(s) declared" : "") +
        (tl.boundaries && tl.boundaries.length
          ? "; boundaries at " + tl.boundaries.map(b => Math.round(b / 1000) + "s").join(", ") : ""));
  }
  if (DEBUG) {
    log("stitched start — " + JSON.stringify({
      leadMs: lead,
      preRollAtMs: preRollAtMs(),
      runtimeMs: runtimeMs() || null,
      boundaries: (tl && tl.boundaries) || null,
      adSlots: (tl && tl.adSlots) || 0,
      durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : null,
      adBudgetMs: adBudgetMs(),
      clockAtStart: Math.round(video.currentTime * 1000),
      joinedAtTop,
      cachedSemantics: barSemantics
    }));
    // Dump the matched slider verbatim once: whether Prime exposes a usable
    // aria-valuemax (and in what unit, content or stitched) is unknown, and one
    // real log settles it. Nothing depends on it yet.
    const slider = sliderNode(root, true);
    if (slider) log("seek-bar node:", slider.outerHTML.slice(0, 300));
  }
  // A LARGE seek re-anchors the timeline: offsets measured before the seek
  // don't apply at the new position (unwatched pods unmeasured, watched pods
  // maybe collapsed), and Prime's post-seek catch-up ad gets measured fresh.
  // Small nudges (back-10s and the like) keep the correction — they stay in
  // the region where it was measured.
  adSeekVideo = video;
  const noteStall = () => { adStallClock = video.currentTime; adStallAt = performance.now(); };
  adOnWaiting = noteStall;
  video.addEventListener("waiting", adOnWaiting);
  adOnSeeking = () => {
    noteStall();
    const delta = Math.abs(video.currentTime - adLastClock);
    if (delta < 30) return;
    // The PLAYER seeks the media clock when entering/leaving ad pods — those
    // are not user seeks, and resetting on them wipes a valid offset at the
    // worst moment. Only genuine content-time user seeks reset.
    if (adShowing || performance.now() - adEndedAt < 5000) {
      log("player ad-seek (" + Math.round(delta) + "s) to clock",
          Math.round(video.currentTime) + "s");
      adLastClock = video.currentTime;
      return;
    }
    const resetTo = baseOffsetMs();
    log("large seek (" + Math.round(delta) + "s) to clock", Math.round(video.currentTime) + "s —",
        "ad-time offset reset (was", Math.round(adAccumMs / 1000) + "s → " +
        Math.round(resetTo / 1000) + "s)");
    // Pods beyond the seek are unmeasured, so the referee is no longer bounded.
    // barSemantics is deliberately KEPT: it describes the title's bar, not the
    // playhead, and re-deriving it costs a fresh pair of votes for nothing.
    adMeasuredMs = 0;
    preRollAnchorMs = null;
    noteSureOffset(resetTo, Infinity);
    applyOffset(resetTo, "user seek", { trusted: true });
    barAnchor = null;
    distrustOffset("user seek");
    if (adStartClock != null) adStartClock = video.currentTime;
    adLastClock = video.currentTime;
  };
  video.addEventListener("seeking", adOnSeeking);
  // A stall within this window of an indicator toggle is taken as the true
  // switch moment (the indicator animates in/out late).
  const STALL_WINDOW_MS = 4000;
  const recentStall = () =>
    adStallClock != null && performance.now() - adStallAt < STALL_WINDOW_MS;
  let diagTick = 0;
  adWatchTimer = window.setInterval(() => {
    const now = root.isConnected && adIndicatorVisible(root);
    let controlsUp = false;
    if (!now) controlsUp = calibrateFromUi(root, video);
    // Lift the subtitles clear of the control/progress bar while it's shown.
    if (active && active.handle && active.handle.overlay) {
      active.handle.overlay.classList.toggle("hawk-bl-raised", controlsUp);
    }
    // DEBUG heartbeat: the full timing picture every ~5s, as one greppable line.
    // `resid` is the whole ballgame — ≈0 means the bar counts the bumper
    // ("lead"), ≈leadMs means it is feature-relative ("feature").
    if (DEBUG && ++diagTick % 25 === 0) {
      const ct = contentTimeFromUi(root);
      const clamped = ct == null ? null : Math.max(0, video.currentTime * 1000 - ct);
      log("diag — " + JSON.stringify({
        clock: Math.round(video.currentTime * 1000),
        bar: ct == null ? null : Math.round(ct),
        clamped: clamped == null ? null : Math.round(clamped),
        applied: Math.round(adAccumMs),
        sure: Math.round(sureOffsetMs),
        err: Number.isFinite(sureErrMs) ? sureErrMs : "inf",
        resid: clamped == null ? null : Math.round(clamped - (sureOffsetMs - baseOffsetMs())),
        feature: Math.round(video.currentTime * 1000 - adAccumMs),
        sem: barSemantics || "undecided",
        src: barSemSrc || "-",
        ad: now
      }));
    }
    // The declared pre-roll never showed. Either the slot was empty (the
    // lead-only offset is then right) or the indicator went undetected (it
    // is then a whole pod short). Can't tell which, so stop calling the
    // referee exact — that leaves the seek bar free to correct it.
    if (preRollAnchorMs != null && !now &&
        video.currentTime * 1000 > preRollAnchorMs + PRE_ROLL_SLACK_MS) {
      log("declared pre-roll never showed — anchor dropped, offset unbounded");
      preRollAnchorMs = null;
      noteSureOffset(sureOffsetMs, Infinity);
    }
    if (now === adShowing) { adLastClock = video.currentTime; return; }
    if (now) {
      const anchored = preRollAnchorMs != null;
      adStartClock = anchored ? preRollAnchorMs / 1000
        : recentStall() ? adStallClock : video.currentTime;
      preRollAnchorMs = null;
      barAnchor = null;
      log("ad break detected — subtitles hidden (clock",
          Math.round(adStartClock) + "s" +
          (anchored ? ", pre-roll-anchored" : recentStall() ? ", stall-anchored" : "") + ")");
    } else if (adStartClock != null) {
      const endClock = recentStall() ? Math.max(adStartClock, adStallClock) : video.currentTime;
      const consumed = Math.max(0, endClock - adStartClock) * 1000;
      adStartClock = null;
      adEndedAt = performance.now();
      barAnchor = null;
      if (consumed > MAX_POD_MS) {
        // A latched/misread indicator, not an ad break. Adding it would corrupt
        // the offset outright, so drop it and mark the referee unbounded.
        log("ad break over — implausible", Math.round(consumed / 1000) + "s ignored; offset left at",
            Math.round(adAccumMs / 1000) + "s");
        sureErrMs = Infinity;
      } else {
        // The referee advances from ITS OWN value, never from the bar-refined
        // applied offset — that is what keeps it independent. The applied offset
        // advances by the same amount, keeping any refinement the bar has made.
        adMeasuredMs += consumed;
        noteSureOffset(sureOffsetMs + consumed, sureErrMs + POD_ERR_MS);
        applyOffset(adAccumMs + consumed, "pod measured", { trusted: true });
        log("ad break over —", Math.round(consumed / 1000) + "s consumed (interim); total",
            Math.round(adAccumMs / 1000) + "s");
      }
      // On stitched-playlist streams a mid-roll pod sits exactly at a feature
      // segment boundary — content resumes at a KNOWN position, so the offset
      // can be snapped exactly. (est > 30s keeps the pre-roll pod, which is
      // followed by the bumper rather than the feature, on the lead-based
      // accounting.)
      const tl = streamTimeline();
      const est = video.currentTime * 1000 - adAccumMs;
      let snap;
      if (tl && tl.boundaries && tl.boundaries.length && est > 30000) {
        const near = tl.boundaries
          .filter(b => Math.abs(b - est) < 45000)
          .sort((a, b) => Math.abs(a - est) - Math.abs(b - est));
        // Only snap when the choice is unambiguous. Two boundaries within
        // ~leadMs of each other cannot be told apart by the semantics test, so a
        // wrong pick there would poison the exact referee.
        const margin = 2 * Math.max(baseOffsetMs(), 1000);
        if (near.length === 1 || (near.length > 1 &&
            Math.abs(near[1] - est) - Math.abs(near[0] - est) > margin)) {
          snap = near[0];
        } else if (near.length > 1) {
          log("snap skipped — boundaries", Math.round(near[0] / 1000) + "s and",
              Math.round(near[1] / 1000) + "s are too close to tell apart");
        }
      }
      if (snap !== undefined) {
        const snapped = video.currentTime * 1000 - snap;
        // Exact by construction: content provably resumes at this boundary. This
        // is the strongest referee there is, and it retires the semantics
        // question on the next live bar reading.
        noteSureOffset(snapped, 0);
        applyOffset(snapped, "boundary snap", { trusted: true });
        offsetTrusted = true;
        log("offset snapped to segment boundary", Math.round(snap / 1000) + "s — total",
            Math.round(adAccumMs / 1000) + "s");
      } else {
        // The player may have relocated the clock at the break's edge, so the
        // measured value is only an interim guess — hold subtitles until the
        // seek bar confirms the real offset (or the fallback timer releases
        // them on stitched streams, where the seek bar can't confirm).
        distrustOffset("ad break ended");
      }
    }
    adShowing = now;
    adLastClock = video.currentTime;
  }, 200);
}

function stopAdWatch() {
  if (adWatchTimer) { window.clearInterval(adWatchTimer); adWatchTimer = null; }
  if (adSeekVideo && adOnSeeking) adSeekVideo.removeEventListener("seeking", adOnSeeking);
  if (adSeekVideo && adOnWaiting) adSeekVideo.removeEventListener("waiting", adOnWaiting);
  adSeekVideo = null;
  adOnSeeking = null;
  adOnWaiting = null;
  adShowing = false;
  adAccumMs = 0;
  adStartClock = null;
  adStallClock = null;
  adStallAt = 0;
  offsetTrusted = true;
  lastUiCt = null;
  // barSemCache survives (keyed by titleId) so re-Apply on the same title does
  // not throw away a determination and start guessing again.
  adMeasuredMs = 0;
  joinedAtTop = false;
  preRollAnchorMs = null;
  sureOffsetMs = 0;
  sureErrMs = Infinity;
  resetBarSemantics();
}

function mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts) {
  teardownOverlay();
  // Attach to the on-screen element (fullscreen node when fullscreen) so the
  // overlay is visible for the same reason the button is.
  const container = buttonTarget() || current.container;
  const video = current.video;
  const handle = HawkBL.overlay.start({
    container,
    video,
    cuesA: lineA,
    cuesB: lineB,
    classPrefix: "hawk-bl",
    fontScale: fontScale(),
    isSuppressed: () => adShowing || !offsetUsable(),
    timeOffset: () => adTimeOffset(video)
  });
  if (!handle) throw mkErr("Couldn't attach the subtitle overlay.");
  container.classList.add("hawk-bl-active");
  startAdWatch(container, video);
  active = { handle, abortCtl, aVal, bVal };
  setButtonState("on");
  // A loaded file can't be re-resolved on the next video, so don't persist it
  // as the remembered pair (it would clobber a usable one).
  if (!opts.fromAuto) { if (bVal !== "file:") persistPair(aVal, bVal); closePanel(); }
  return handle;
}

function teardownOverlay() {
  stopDictation();
  stopAdWatch();
  if (active) {
    if (active.abortCtl) active.abortCtl.abort();
    if (active.handle) active.handle.stop();
    active = null;
  }
  document.querySelectorAll(".hawk-bl-active")
    .forEach(node => node.classList.remove("hawk-bl-active"));
}

// ---------- apply / persist ----------

async function applyPair(aVal, bVal, opts = {}) {
  if (!current) return;
  const entry = current.entry;
  const sigAtStart = lastSig;
  const abortCtl = new AbortController();
  const signal = abortCtl.signal;
  // Abort any in-flight apply before starting a new one.
  if (active && active.abortCtl) active.abortCtl.abort();
  try {
    const trackA = entry.subtitleUrls[Number(aVal.slice(2))];
    const cuesA = await loadTrack(trackA, signal);
    if (signal.aborted || lastSig !== sigAtStart) return;

    // Wrong-entry guard: a feature's subtitles span roughly the whole runtime,
    // a trailer/preview's end after a couple of minutes. If this track ends
    // way before the playing video does, we resolved a stale capture (e.g. the
    // detail-page preview) — reject it and ask for fresh resources instead of
    // overlaying the trailer's text on the movie.
    const vidDurMs = current.video && Number.isFinite(current.video.duration)
      ? current.video.duration * 1000 : 0;
    const trackEnd = cuesA[cuesA.length - 1].end;
    if (vidDurMs > 20 * 60 * 1000 && trackEnd < vidDurMs * 0.4) {
      entry.suspect = true;
      log("rejecting entry — track ends", fmtMs(trackEnd), "but video runs", fmtMs(vidDurMs));
      requestResources();
      throw mkErr("These subtitles look like the trailer's, not the movie's. Play a few seconds and try again.");
    }

    if (bVal === "file:") {
      if (!fileTrack || !fileTrack.cues.length) throw mkErr("No subtitle file is loaded.");
      // Shift the file's timestamps BEFORE matching: downloaded subs are often
      // timed to a different release, and the pairing must see corrected times.
      const cuesB = fileSyncMs
        ? fileTrack.cues.map(c => ({ start: c.start + fileSyncMs, end: c.end + fileSyncMs, text: c.text }))
        : fileTrack.cues;
      const [lineA, lineB] = HawkBL.align.pairCueLists(cuesA, cuesB);
      mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts);
    } else if (bVal.startsWith("mt:")) {
      await applyMT(cuesA, trackA.languageCode, bVal.slice(3), abortCtl, aVal, bVal, opts);
    } else {
      const trackB = entry.subtitleUrls[Number(bVal.slice(2))];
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
  // Translating a line into its own language is a no-op that just duplicates
  // the top line. Catch it instead of silently showing the same text twice.
  if (srcLang && baseLang(srcLang) === baseLang(targetLang)) {
    throw mkErr("The bottom line translates into the same language as the top line. Set a different “Translate into” language in Options, or pick a subtitle track for the bottom line.");
  }
  const lineA = HawkBL.align.clipCues(cuesA);
  const lineB = lineA.map(c => ({ start: c.start, end: c.end, text: "" }));
  const handle = mountOverlay(lineA, lineB, abortCtl, aVal, bVal, opts);
  await kit.translateInto({
    lineA, lineB, srcLang, targetLang,
    titleId: current.entry.titleId || (current.entry.subtitleUrls[0] || {}).url || "",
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
  if (active || !current || !current.entry.subtitleUrls.length) return;
  if (!isPlayable(current.entry)) return; // never auto-apply over a trailer
  const pair = resolvePair(settings?.blLastPairs?.pv);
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
    if (b.classList.contains("hawk-bl-disabled")) return;
    togglePanel();
  });
  return b;
}

// The on-screen root: in fullscreen, ONLY descendants of the fullscreen
// element are visible, so anything parented elsewhere vanishes.
function buttonTarget() {
  const fs = document.fullscreenElement;
  if (fs && current?.video && fs.contains(current.video)) return fs;
  return current?.container || null;
}

// The button floats docked to the bottom-right, near Prime's subtitle/CC
// control, and fades with the player controls. Embedding it as a real child of
// Prime's bar wrapped their fixed layout (the "triangle"), so we stay a
// sibling overlay that can't distort the native controls.
function ensureButton() {
  const root = buttonTarget();
  if (!root) return;
  if (btn && btn.parentElement === root) { setButtonState(active ? "on" : "normal"); return; }
  if (!btn) btn = makeButton();
  btn.classList.add("hawk-bl-btn-float");
  root.appendChild(btn);
  showButtonBriefly();
  log("button placed (floating, bottom-right) in", root.className || root.tagName);
  setButtonState(active ? "on" : "normal");
}

// Mirror Prime's controls: reveal the button on pointer activity, hide it after
// a few idle seconds — but keep it up while paused or while the panel is open.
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

function clearBtnObserver() {
  if (btnObserver) { btnObserver.disconnect(); btnObserver = null; }
}

// ---------- chooser panel (shadow DOM) ----------

function togglePanel() { if (panelHost) closePanel(); else openPanel(); }

function closePanel() {
  if (!panelHost) return;
  document.removeEventListener("mousedown", onDocMousedown, true);
  panelHost.remove();
  panelHost = null;
  panelUi = null;
  showButtonBriefly(); // panel no longer pins the button visible; restart fade
}

function onDocMousedown(e) {
  if (!panelHost) return;
  const path = e.composedPath();
  if (path.includes(panelHost) || (btn && path.includes(btn))) return;
  closePanel();
}

function openPanel() {
  if (!current || !current.container || !current.entry.subtitleUrls.length) return;
  closePanel();

  panelHost = el("div", { class: "hawk-bl-panel-host" });
  const shadow = panelHost.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  shadow.appendChild(style);

  const tracks = current.entry.subtitleUrls;
  // Inline list boxes (size > 1): see the PANEL_CSS note — native popup
  // dropdowns get closed by the player's focus grabs.
  const selA = el("select", { size: Math.min(Math.max(tracks.length, 2), 4) });
  tracks.forEach((t, i) => selA.appendChild(el("option", { value: "t:" + i }, trackLabel(t))));

  const selB = el("select", { size: 6 });
  const langs = globalThis.HAWK_LANGS || [];
  // Bottom-line sources: a loaded file (if any), Amazon's own tracks (perfect
  // timing), then machine translation.
  const fillB = () => {
    selB.textContent = "";
    if (fileTrack) {
      const g = el("optgroup", { label: "Your subtitle file" });
      g.appendChild(el("option", { value: "file:" }, fileTrack.name));
      selB.appendChild(g);
    }
    const amazonGroup = el("optgroup", { label: "Amazon subtitles — best sync" });
    tracks.forEach((t, i) => amazonGroup.appendChild(el("option", { value: "t:" + i }, trackLabel(t))));
    selB.appendChild(amazonGroup);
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

  // Load-your-own-file: a hidden input driven by a button. On success the file
  // becomes a "file:" option and is selected.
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

  // File sync: only for a loaded .srt/.vtt, which is often timed to a
  // different release of the movie. Shifts the file's timestamps and re-pairs
  // live. Amazon-track and MT bottom lines never need this — the pairing
  // absorbs their timing differences.
  const syncVal = el("span", { class: "size-val" });
  const fmtOffset = (ms) => (ms > 0 ? "+" : ms < 0 ? "−" : "") + Math.abs(ms / 1000).toFixed(1) + "s";
  const updateSync = () => { syncVal.textContent = fmtOffset(fileSyncMs); };
  const bumpSync = (d) => {
    fileSyncMs = Math.max(-60000, Math.min(60000, fileSyncMs + d));
    updateSync();
    if (active && active.bVal === "file:") {
      applyPair(active.aVal, "file:", { fromAuto: true }); // re-pair with shifted times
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
    el("div", { class: "row" }, fileBtn),
    fileInput,
    el("label", null, "Text size"),
    el("div", { class: "row size-row" }, smaller, sizeVal, larger),
    syncLabel,
    syncRow,
    el("div", { class: "row" }, applyBtn, offBtn),
    el("div", { class: "row" }, dictBtn),
    errEl
  );
  shadow.appendChild(panel);
  updateSyncVisibility();

  // Keep Prime's hotkeys and click-to-pause out of the panel.
  for (const type of ["click", "dblclick", "keydown", "keyup", "mousedown"]) {
    panelHost.addEventListener(type, (e) => e.stopPropagation());
  }
  // Parent to the on-screen element (the fullscreen node when fullscreen), so
  // the panel is visible for the same reason the button is.
  (buttonTarget() || current.container).appendChild(panelHost);
  // Inline list boxes need the current choice scrolled into view (the
  // machine-translate group alone has ~130 languages).
  try {
    selA.selectedOptions[0]?.scrollIntoView({ block: "nearest" });
    selB.selectedOptions[0]?.scrollIntoView({ block: "nearest" });
  } catch { /* cosmetic */ }
  panelUi = { selA, selB, errEl };
  document.addEventListener("mousedown", onDocMousedown, true);
  showButtonBriefly(); // pins the button visible while the panel is open
}

// ---------- dictation ----------

function startDictation() {
  if (dict || !active || !active.handle || !current || !globalThis.HawkBL.dictation) return;
  const h = active.handle;
  const video = current.video;
  const trackA = current.entry.subtitleUrls[Number(String(active.aVal).slice(2))];
  dict = HawkBL.dictation.start({
    container: buttonTarget() || current.container,
    video,
    cues: h.stA.cues,
    translations: h.stB.cues,
    lang: (trackA && trackA.languageCode) || "",
    // Subtitle time = media clock − stitched ads.
    toMediaMs: (ms) => ms + adTimeOffset(video),
    toContentMs: (ms) => ms - adTimeOffset(video),
    isSuppressed: () => adShowing || !offsetUsable(),
    // Skipping past long lines can jump minutes; adOnSeeking would take
    // that for a user seek and drop the measured pods. Ours stay inside the
    // offset's region, so mark them as already accounted for.
    beforeSeek: (sec) => { if (adSeekVideo === video) adLastClock = sec; },
    setOverlayHidden: (on) => h.overlay.classList.toggle("hawk-dict-hidden", on),
    prefs: { level: settings?.dictLevel, fontScale: settings?.dictFontScale },
    savePrefs: (values) => {
      if (settings) Object.assign(settings, values);
      sendMsg({ action: "setSettings", values });
    },
    accent: "#1a5fb4",
    onStop: () => { dict = null; }
  });
}

function stopDictation() {
  const d = dict;
  dict = null;
  if (d) d.stop();
}

// Keyboard shortcut (manifest command "toggle-dictation"). Every frame gets
// the message; only the one holding the player acts. Without subtitles
// running there is nothing to practice on, so open the chooser instead.
function toggleDictation() {
  if (dict) stopDictation();
  else if (active) { closePanel(); startDictation(); }
  else if (current) openPanel();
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
  clearBtnObserver();
  if (btn) { btn.remove(); btn = null; }
  current = null;
  lastSig = null;
}

// One reconciliation pass: find the player, match its resources, and react to
// any change (new episode, trailer→feature, player gone). Prime is an SPA with
// no reliable navigation event, so this runs on a timer, on a body mutation
// observer, and whenever fresh resources arrive.
function ancestorChain(node, depth) {
  const out = [];
  let el = node;
  for (let i = 0; i < depth && el; i++) {
    const cls = typeof el.className === "string" ? el.className.trim().replace(/\s+/g, ".") : "";
    out.push((el.tagName || "?").toLowerCase() + (cls ? "." + cls : "") + (el.id ? "#" + el.id : ""));
    el = el.parentElement;
  }
  return out.join(" < ");
}

function sync() {
  if (!featureOn) return;
  const video = activeVideo();
  if (!video) {
    if (current || active || btn) teardown();
    return;
  }
  const container = playerContainerFor(video);
  // Not a recognized Prime player, or a short clip (the detail-page
  // auto-preview and trailers run a few minutes; a feature runs 20+). Ignore
  // both — the feature player passes once its metadata loads.
  const shortClip = !Number.isFinite(video.duration) || video.duration < 300;
  if (!container || shortClip) {
    if (lastSig !== "preview") {
      lastSig = "preview";
      log("ignoring video —", !container
        ? "not a recognized Prime player; ancestors: " + ancestorChain(video, 8)
        : "short/unloaded clip (duration " + video.duration + "s), likely a preview or trailer");
      teardownOverlay();
      if (btn) { btn.remove(); btn = null; }
      current = null;
    }
    return;
  }
  const entry = resolveCurrentEntry();
  const sig = (video.currentSrc || "") + "|" +
    (entry ? entry.titleId + ":" + entry.subtitleUrls.length : "none");

  if (sig !== lastSig) {
    lastSig = sig;
    log("state change — player found | resolved entry:",
        entry ? entry.subtitleUrls.map(s => s.languageCode).join(",") : "none",
        "| captures held:", resources.length,
        "| container:", container.className || container.tagName);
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

  if (!entry) requestResources();
}

chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.action === "hotkeyDictation" && featureOn) toggleDictation();
  return false;
});

// storage changes: font scale live-applies; the enable toggle tears down or
// re-arms; a target-language change just affects the next default pair.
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

document.addEventListener(RES_EVENT, (e) => {
  if (!featureOn) return;
  let payload = null;
  try { payload = JSON.parse(e.detail); } catch { return; }
  if (payload && Array.isArray(payload.entries)) mergeResources(payload.entries);
});

// Entering/leaving fullscreen re-roots what's visible: move the button (and,
// if it got detached, the overlay) into the element that's now on screen.
document.addEventListener("fullscreenchange", () => {
  if (current) ensureButton();
  if (active && active.handle && !active.handle.overlay.isConnected && current) {
    applyPair(active.aVal, active.bVal, { fromAuto: true });
  }
});

// Reveal the button whenever the player controls would be showing: on pointer
// activity, and on play/pause/seek (media events fire in the capture phase).
document.addEventListener("mousemove", () => { if (btn) showButtonBriefly(); }, true);
for (const ev of ["play", "pause", "seeked"]) {
  document.addEventListener(ev, () => { if (btn) showButtonBriefly(); }, true);
}

let bodyObserver = null;
function startObservers() {
  if (!syncTimer) syncTimer = window.setInterval(sync, 1000);
  if (!bodyObserver) {
    bodyObserver = new MutationObserver(() => sync());
    try { bodyObserver.observe(document.body, { childList: true, subtree: false }); }
    catch { /* body not ready */ }
  }
}

(async () => {
  const s = await sendMsg({ action: "getSettings" });
  if (s && s.ok !== false) settings = s;
  featureOn = !settings || settings.blEnabled !== false;
  log("pv-subs loaded on", location.href, "| featureOn:", featureOn);
  if (!featureOn) return;
  startObservers();
  sync();
  requestResources();
})();

})();
