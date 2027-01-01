// Exercises pv-subs.js's seek-bar semantics classifier by EXTRACTING the real
// functions from the source file (so this test cannot drift from the shipped
// code) and driving them with simulated stitched-stream scenarios — including a
// class-"feature" title, which cannot be observed in the wild.
// Run from the repo root:  gjs test/pv-bar-semantics.test.js
const GLib = imports.gi.GLib;
const CANDIDATES = [
  "src/sites/pv/pv-subs.js",
  "../src/sites/pv/pv-subs.js",
];
let src = null, SRC = null;
for (const c of CANDIDATES) {
  if (!GLib.file_test(c, GLib.FileTest.EXISTS)) continue;
  const [, bytes] = GLib.file_get_contents(c);
  src = new TextDecoder().decode(bytes); SRC = c; break;
}
if (src === null) throw new Error("cannot find pv-subs.js; run from the repo root");
print("source: " + SRC);

function extractFn(name) {
  const sig = "function " + name + "(";
  const i = src.indexOf(sig);
  if (i < 0) throw new Error("function not found: " + name);
  let depth = 0, started = false;
  for (let j = i; j < src.length; j++) {
    const c = src[j];
    if (c === "{") { depth++; started = true; }
    else if (c === "}") { depth--; if (started && depth === 0) return src.slice(i, j + 1); }
  }
  throw new Error("unterminated: " + name);
}
function extractConst(name) {
  const m = new RegExp("^const " + name + " = (.+?);", "m").exec(src);
  if (!m) throw new Error("const not found: " + name);
  return "const " + name + " = " + m[1] + ";";
}

const FNS = ["barTracksClock", "barCredible", "barTargetMs", "classifyBar",
             "castBarVote", "validateBarLatch", "resetBarSemantics", "noteSureOffset",
             "offsetPlausible", "trustFallbackMs", "offsetUsable", "distrustOffset"];
const harness = `
  ${extractConst("BAR_CLASS_MIN_LEAD")}
  ${extractConst("BAR_QUANT_MS")}
  ${extractConst("TRUST_FALLBACK_MS")}
  ${extractConst("TRUST_FALLBACK_OK_MS")}
  ${extractConst("TRUST_ERR_OK_MS")}
  let barSemantics = null, barSemSrc = "", barLatchedAt = 0, barChanges = 0;
  let barVote = null, barAnchor = null, barDisagreeSince = 0, lastClamped = null;
  let sureOffsetMs = 0, sureErrMs = Infinity, adAccumMs = 0, offsetTrusted = true;
  let distrustAt = 0, adShowing = false;
  const barSemCache = new Map();
  let LEAD = 0, NOW = 0, LOGS = [];
  const baseOffsetMs = () => LEAD;
  const titleKey = () => "t1";
  const log = (...a) => LOGS.push(a.join(" "));
  const performance = { now: () => NOW };
  let RUNTIME = 0, BUDGET = null, CLOCK = 0;
  const runtimeMs = () => RUNTIME;
  const adBudgetMs = () => BUDGET;
  const clockMs = () => CLOCK;
  const applyOffset = (ms, source, opts) => {
    if (!(opts && opts.trusted) && !offsetPlausible(ms, source)) return false;
    adAccumMs = ms; return true;
  };
  ${FNS.map(extractFn).join("\n")}
  return {
    set lead(v) { LEAD = v; }, set now(v) { NOW = v; },
    get sem() { return barSemantics; }, get src() { return barSemSrc; },
    get applied() { return adAccumMs; }, get logs() { return LOGS; },
    clearLogs() { LOGS = []; },
    sure(ms, err) { noteSureOffset(ms, err); },
    reset() { barSemantics = null; barSemSrc = ""; barChanges = 0; barVote = null;
              barAnchor = null; barDisagreeSince = 0; lastClamped = null;
              barLatchedAt = 0; barSemCache.clear(); },
    // one watcher tick with a live bar reading
    tick(ct, clock) {
      NOW += 1000;   // monotonic wall time; each tick here is 1s of playback
      const clamped = Math.max(0, clock - ct);
      const tracked = barTracksClock(ct, clock);
      if (tracked) { lastClamped = clamped; validateBarLatch(clamped); classifyBar(clamped); }
      adAccumMs = barTargetMs(clamped);
      return tracked;
    },
    target(clamped) { return barTargetMs(clamped); },
    set runtime(v) { RUNTIME = v; }, set budget(v) { BUDGET = v; }, set clock(v) { CLOCK = v; },
    apply(ms, source, opts) { return applyOffset(ms, source, opts); },
    setApplied(v) { adAccumMs = v; },
    get disagree() { return barDisagreeSince; },
    get now() { return NOW; },
    get anchor() { return barAnchor ? barAnchor.clock : null },
    // post-ad / post-seek subtitle hold
    distrust(reason) { distrustOffset(reason || "test"); },
    trustAgain() { offsetTrusted = true; },
    get held() { return !offsetUsable(); },
    get fallbackMs() { return trustFallbackMs(); },
    setErr(v) { sureErrMs = v; },
    advance(ms) { NOW += ms; },
    // the extracted constants, so assertions read against the real values
    consts: { TRUST_FALLBACK_MS, TRUST_FALLBACK_OK_MS, TRUST_ERR_OK_MS }
  };
`;
const H = new Function(harness)();

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; print("  PASS  " + name); }
  else { fail++; print("  FAIL  " + name + (detail ? "  [" + detail + "]" : "")); }
}

const LEAD = 6006;

// Drive `secs` seconds of feature playback. `barOf` maps content time -> bar value.
function play(barOf, opts) {
  const o = opts || {};
  const startFeature = o.startFeature || 0;
  const preAds = o.preAds || 0;
  for (let t = startFeature; t < startFeature + (o.secs || 12); t += 1) {
    const clock = LEAD + preAds + t * 1000;
    H.tick(barOf(t * 1000, preAds), clock);
  }
}

print("\n=== 1. class A (bar counts the bumper) — the verified title's semantics ===");
H.reset(); H.lead = LEAD;
// Joined at top, no pod yet => referee provably exact at lead.
H.sure(LEAD, 0);
play((feat) => LEAD + feat, { secs: 12 });
check("latches \"lead\"", H.sem === "lead", "got " + H.sem);
check("latch graded exact", H.src === "exact", "got " + H.src);

print("\n=== 2. class B (feature-relative bar) — never seen in the wild ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 0);
play((feat) => feat, { secs: 12 });
check("latches \"feature\"", H.sem === "feature", "got " + H.sem);
check("offset excludes lead", H.target(LEAD) === LEAD, "target(" + LEAD + ")=" + H.target(LEAD));

print("\n=== 3. undecided default is a referee PICK, not an assumption ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 0);                        // exact referee, no votes cast yet
check("class-A reading -> +lead", H.target(0) === LEAD, "got " + H.target(0));
check("class-B reading -> as-is", H.target(LEAD) === LEAD, "got " + H.target(LEAD));
H.reset(); H.lead = LEAD; H.sure(LEAD, Infinity);   // referee not credible
check("no credible referee falls back to \"lead\"", H.target(0) === LEAD, "got " + H.target(0));

print("\n=== 4. THE TRAP: bar frozen inside a pod must not vote \"feature\" ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 0);
// Pre-roll pod: bar pinned at 0 while the clock climbs through leadMs. Without
// the 1:1 gate this mimics class B exactly (clamped sweeps up through lead).
let votedDuringPod = false;
for (let clock = 0; clock <= 40000; clock += 1000) {
  H.tick(0, clock);
  if (H.sem !== null) votedDuringPod = true;
}
check("no latch while the bar is frozen", !votedDuringPod, "got " + H.sem);

print("\n=== 5. verified title's real trace: 34s pre-roll, then W1 abstains ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 0);
H.sure(LEAD + 34000, 0 + 2000);          // one measured pod => err 2000 > 1803
play((feat) => LEAD + feat, { secs: 12, preAds: 34000 });
check("W1 abstains (referee too fuzzy)", H.sem === null, "got " + H.sem);
check("still applies the \"lead\" formula", H.target(34000) === 34000 + LEAD,
      "got " + H.target(34000));
// ...then the mid-roll snap makes the referee exact and it latches.
H.sure(LEAD + 34000, 0);
play((feat) => LEAD + feat, { secs: 12, preAds: 34000, startFeature: 2684 });
check("snap-grade referee then latches \"lead\"", H.sem === "lead", "got " + H.sem);
check("graded exact", H.src === "exact", "got " + H.src);

print("\n=== 6. a wrong latch is retracted by continuous validation ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 0);
play((feat) => LEAD + feat, { secs: 8 });           // latch "lead", exact
check("precondition: exact \"lead\" latch", H.sem === "lead" && H.src === "exact");
H.clearLogs();
// Feed 30s of class-B-looking readings against the exact latch (the validator
// deliberately requires 15s of SUSTAINED disagreement before acting).
play((feat) => feat, { secs: 30 });
check("exact latch is kept, with a warning",
      H.sem === "lead" && H.logs.some(l => l.indexOf("WARN") === 0),
      "sem=" + H.sem + " logs=" + JSON.stringify(H.logs.slice(0, 2)));

print("\n=== 7. a MEASURED (non-exact) wrong latch does get retracted ===");
H.reset(); H.lead = LEAD;
H.sure(LEAD, 1000);                       // credible but not exact -> "measured"
play((feat) => LEAD + feat, { secs: 8 });
check("precondition: measured \"lead\" latch", H.sem === "lead" && H.src === "measured",
      "sem=" + H.sem + " src=" + H.src);
play((feat) => feat, { secs: 25 });        // sustained disagreement > 15s
check("retracted or corrected away from a wrong \"lead\"", H.sem !== "lead" || H.src === "exact",
      "sem=" + H.sem + " src=" + H.src);

print("\n=== 8. small lead is left alone (inside the ±1s bar quantisation) ===");
H.reset(); H.lead = 2000;
H.sure(2000, 0);
play((feat) => 2000 + feat, { secs: 12 });
check("no classification below BAR_CLASS_MIN_LEAD", H.sem === null, "got " + H.sem);

print("\n=== 9. a wrong-latch write is refused by the referee-agreement guard ===");
H.reset(); H.lead = LEAD; H.runtime = 0; H.budget = null; H.clock = 0;
H.sure(LEAD + 34000, 0);                       // exact referee (post-snap)
H.setApplied(LEAD + 34000);
check("agreeing write accepted", H.apply(LEAD + 34000 + 1000, "seek bar", {}) === true);
check("write a whole leadMs off is refused",
      H.apply(LEAD + 34000 + LEAD, "seek bar", {}) === false);
H.sure(LEAD + 34000, Infinity);                // no credible referee
check("with no referee the bar is trusted",
      H.apply(LEAD + 34000 + LEAD, "seek bar", {}) === true);

print("\n=== 10. content-time and ad-budget bounds (need runtimeMs) ===");
H.reset(); H.lead = LEAD; H.sure(0, Infinity); H.setApplied(0);
H.runtime = 3251000; H.budget = 60000; H.clock = 100000;
check("offset implying negative content time is refused",
      H.apply(120000, "seek bar", {}) === false);
check("offset beyond lead+ad budget is refused",
      H.apply(LEAD + 60000 + 10000, "seek bar", {}) === false);
check("plausible offset accepted", H.apply(40000, "seek bar", {}) === true);
H.runtime = 0; H.budget = null;
check("bounds are skipped when runtimeMs is unknown (old capture)",
      H.apply(120000, "seek bar", {}) === true);

print("\n=== 11. post-ad subtitle hold scales with how wrong the guess could be ===");
// A cleanly measured pod bounds the fallback offset to a couple of seconds, so
// holding text for the full unbounded window is a pure blackout. An unbounded
// estimate can be a whole pod out (30-90s: text from a different scene), so
// that case must keep holding. The floor matters too: barTracksClock needs a
// >=2.5s baseline before any bar reading may vote, so a window under ~3s would
// release the guess before the accurate path could ever win.
H.reset(); H.lead = LEAD; H.setApplied(0);
const K = H.consts;

H.setErr(2000);                                  // one measured pod
check("bounded error uses the short window",
      H.fallbackMs === K.TRUST_FALLBACK_OK_MS, "got " + H.fallbackMs);
check("short window still clears the bar's 2.5s vote baseline",
      H.fallbackMs >= 3000, "got " + H.fallbackMs);
H.distrust("ad break ended");
check("subtitles held immediately after the break", H.held === true);
H.advance(K.TRUST_FALLBACK_OK_MS - 500);
check("still held just before the short window elapses", H.held === true);
H.advance(1000);
check("released after the short window", H.held === false);

H.setErr(Infinity);                              // pod dropped / joined mid-stream
check("unbounded error uses the long window",
      H.fallbackMs === K.TRUST_FALLBACK_MS, "got " + H.fallbackMs);
H.distrust("ad break ended");
H.advance(K.TRUST_FALLBACK_OK_MS + 500);
check("unbounded estimate is NOT released on the short window", H.held === true);
H.advance(K.TRUST_FALLBACK_MS - K.TRUST_FALLBACK_OK_MS);
check("released after the long window", H.held === false);

H.setErr(K.TRUST_ERR_OK_MS + 1);
check("error just over the bound takes the long window",
      H.fallbackMs === K.TRUST_FALLBACK_MS, "got " + H.fallbackMs);
H.setErr(K.TRUST_ERR_OK_MS);
check("error exactly at the bound takes the short window",
      H.fallbackMs === K.TRUST_FALLBACK_OK_MS, "got " + H.fallbackMs);

// A boundary snap sets sureErrMs to 0 and trusts the offset outright — no
// hold at all, which is the common mid-roll path on a stitched title.
H.setErr(0); H.trustAgain();
check("a trusted offset is never held", H.held === false);

print("\n=== 12. joining the ad watch late (the pre-roll undercount) ===");
// The watch starts after the TTML fetch, so a title that opens with an ad is
// usually joined mid-pod. Measuring that pod from the first tick undercounts
// it and runs subtitles early; worse, the old "joined at top" test then
// claimed an EXACT referee, so offsetPlausible refused the seek bar's correct
// reading for good. A user seek happened to repair it (unbounded referee).
const J = new Function(`
  ${extractConst("MAX_POD_MS")}
  ${extractConst("PRE_ROLL_SLACK_MS")}
  ${extractFn("planJoin")}
  return { planJoin, MAX_POD_MS, PRE_ROLL_SLACK_MS };
`)();
const pj = (clock, preRollAt, adSlots, ad, fb) => J.planJoin(clock, LEAD, preRollAt, adSlots, ad, fb);

let p = pj(3000, 0, 2, true);                       // 3s into a pre-roll at clock 0
check("mid-pre-roll join anchors the pod to its declared start",
      p.anchorMs === 0 && p.exact && !p.hold, JSON.stringify(p));
p = pj(LEAD + 2000, LEAD, 2, true);                 // pre-roll after a bumper
check("anchor honours a bumper ahead of the pre-roll", p.anchorMs === LEAD, JSON.stringify(p));
p = pj(0, 0, 2, false);                             // ad not on screen yet
check("join before the pre-roll keeps an anchor for it",
      p.anchorMs === 0 && p.exact && !p.hold, JSON.stringify(p));
p = pj(J.PRE_ROLL_SLACK_MS - 100, 0, 2, false);     // indicator still animating in
check("indicator latency is inside the slack", p.anchorMs === 0, JSON.stringify(p));
p = pj(LEAD + 5000, 0, 2, false);                  // a short pre-roll already over
check("join after the pre-roll is unbounded and held, even inside lead+8s " +
      "(the old test called this exact)",
      !p.exact && p.hold && p.anchorMs === null, JSON.stringify(p));
p = pj(J.MAX_POD_MS + 60000, 0, 2, true);           // resume-point ad, far from the pre-roll
check("an ad far past the pre-roll is not anchored to it",
      !p.exact && p.hold && p.anchorMs === null, JSON.stringify(p));
p = pj(150000, 0, 2, true, 120000);                 // mid-roll after a 2-min opening segment
check("an ad past the first boundary is not anchored to the pre-roll",
      !p.exact && p.hold && p.anchorMs === null, JSON.stringify(p));
p = pj(90000, 0, 2, true, 120000);                  // long pre-roll, still short of it
check("a long pre-roll short of the first boundary is still anchored",
      p.anchorMs === 0 && p.exact, JSON.stringify(p));
p = pj(4000, null, 2, true);                        // no declared position
check("mid-pod join with no pre-roll position is unbounded and held",
      !p.exact && p.hold && p.anchorMs === null, JSON.stringify(p));
p = pj(1000, null, 0, false);
check("plain join at top is still exact", p.exact && !p.hold, JSON.stringify(p));
p = pj(600000, null, 0, false);
check("mid-stream Apply on an ad-free stream is not held", !p.exact && !p.hold, JSON.stringify(p));
p = pj(600000, null, 3, false);
check("mid-stream Apply on an ads stream is held", !p.exact && p.hold, JSON.stringify(p));

print("\n=== 13. playlist parser declares the pre-roll position ===");
function loadSrc(rel) {
  for (const base of ["", "../"]) {
    if (!GLib.file_test(base + rel, GLib.FileTest.EXISTS)) continue;
    const [, bytes] = GLib.file_get_contents(base + rel);
    return new TextDecoder().decode(bytes);
  }
  throw new Error("cannot find " + rel);
}
function fnFrom(text, name) {
  const i = text.indexOf("function " + name + "(");
  if (i < 0) throw new Error("function not found: " + name);
  let depth = 0, started = false;
  for (let j = i; j < text.length; j++) {
    if (text[j] === "{") { depth++; started = true; }
    else if (text[j] === "}") { depth--; if (started && depth === 0) return new Function("return " + text.slice(i, j + 1))(); }
  }
  throw new Error("unterminated: " + name);
}
const PARSERS = {
  "pv-page.js": fnFrom(loadSrc("src/sites/pv/pv-page.js"), "timelineFromPlaylist"),
  "platform/firefox/background.js": fnFrom(loadSrc("platform/firefox/background.js"), "pvTimelineFromPlaylist"),
  "platform/chromium/background.js": fnFrom(loadSrc("platform/chromium/background.js"), "pvTimelineFromPlaylist"),
};
const AD = {}, BUMP = { startMs: 0, endMs: LEAD };
const F1 = { startMs: 0, endMs: 1500000 }, F2 = { startMs: 1500000, endMs: 3000000 };
const wrap = (items) => ({ vodPlaylistedPlaybackUrls: { result: { playbackUrls: { intraTitlePlaylist: items } } } });
const PL_CASES = [
  ["ad, bumper, feature",        [AD, BUMP, F1, AD, F2],     0],
  ["bumper, ad, feature",        [BUMP, AD, F1, AD, F2],     LEAD],
  ["two contiguous pre-roll ads", [AD, AD, BUMP, F1, AD, F2], 0],
  ["pre-roll split by a bumper", [AD, BUMP, AD, F1, F2],     null],
  ["no pre-roll",                [BUMP, F1, AD, F2],         null],
];
for (const [name, items, want] of PL_CASES) {
  for (const [file, parse] of Object.entries(PARSERS)) {
    const tl = parse(wrap(items));
    check(name + " -> " + want + " (" + file + ")",
          tl && tl.preRollAtMs === want && tl.leadMs === LEAD,
          JSON.stringify(tl));
  }
}

print("\n" + (fail ? "FAILED " + fail + " / " + (pass + fail) : "ALL " + pass + " CHECKS PASSED"));
