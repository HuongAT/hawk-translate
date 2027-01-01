"use strict";

// Hawk Translate — dictation practice over a running subtitle overlay
// (site-agnostic, isolated world).
//
// Turns the bilingual-subtitle overlay into a listening drill: the overlay's
// text is hidden, one line-A cue at a time is replayed from the video itself,
// the learner types what they heard, and a word-level diff grades the answer.
// The site adapters (yt-subs.js, sites/pv/pv-subs.js) own the cues and the
// media↔content clock mapping; this module only seeks/plays/pauses the
// <video> and draws the input panel. The panel lives in a shadow root so the
// page can't restyle it, and every key/mouse event is stopped at the host so
// typing never reaches the player's own shortcuts (k, f, j, l, space…). Keys
// are additionally taken in the capture phase on the window (see onKey).
//
// Wrapped in an IIFE because all core/ and site scripts share this
// extension's isolated world with content.js.
(() => {

const LEAD_MS = 150;     // start a little early: cue starts are often late
const TAIL_MS = 300;     // ...and let the last syllable finish (never past the next line)
// With spoken-word times (YouTube auto-captions) the cut is made at the words:
const WORD_LEAD_MS = 100;      // start just before the first word
const WORD_GAP_MS = 40;        // stop just before the next line's first word
const WORD_MIN_MS = 120;       // ...but give the last word at least this long
const WORD_TAIL_MS = 700;      // the track's last word: no next word to stop at
const WORD_MAX_TAIL_MS = 1200; // a pause after the line: don't play the silence
const FADE_IN_S = 0.08;        // fade the sound in and out (media seconds) so
const FADE_OUT_S = 0.12;       // a cut never lands as a click
const SLOW_RATE = 0.75;
const THROUGH_NOTE_MS = 2500; // say so when this much video plays before the line
const WAIT_POLL_MS = 500;
const SEEK_TIMEOUT_MS = 3000; // never hang on a "seeked" that doesn't come
const SEEK_RETRIES = 2;

// Difficulty levels. Beginners get part of each line already written out
// (they type the blanks); having to type long lines is what makes dictation
// frustrating at the start. Intermediate gives no words, but every word is
// its own blank and up to a quarter of them show their first letter
// (pickHints), so it differs from Advanced even when a video's lines are all
// short.
// No level skips a line: the learner follows the whole video. minWords and
// maxWords shape the passages instead (mergeLines): short subtitle lines are
// joined with the next ones until the passage has minWords, staying within
// maxWords where it can. A passage longer than maxWords (a long line, or a
// short one that could only be joined to a long one) is played whole, with
// the typing capped at maxBlanks (the rest of its words are given).
const LEVELS = {
  beginner:     { label: "Beginner",     minWords: 3, maxWords: 6, givenRatio: 0.5, maxBlanks: 3 },
  intermediate: { label: "Intermediate", minWords: 4, maxWords: 12, givenRatio: 0, hintRatio: 0.25, maxBlanks: 12 },
  advanced:     { label: "Advanced",     givenRatio: 0, sentence: true } // the MERGE_* defaults
};
// Advanced passages: a subtitle line is often two or three words, too little
// to practise on, so they run to a full sentence.
const MERGE_MIN_WORDS = 8;    // keep joining until at least this many words...
const MERGE_MAX_WORDS = 25;   // ...ending on a sentence, but never past this,
const MERGE_MAX_MS = 12000;   // nor a passage longer than this,
const MERGE_GAP_MS = 1500;    // nor across a pause this long
const SENTENCE_END_RE = /[.!?…。！？]["'”’»)\]]*$/;
const DEFAULT_LEVEL = "advanced";
const FONT_MIN = 0.8, FONT_MAX = 2, FONT_DEFAULT = 1.2;

// Where the learner dragged the panel, as fractions of the container (so it
// survives fullscreen/theater resizes). Kept for the page's lifetime; null =
// the default bottom-centre spot.
let savedPos = null;

// ---------- checking (pure; covered by test/dictation-diff.test.js) ----------

// Strip what a learner can't be expected to type: [Music]/(laughs) sound
// tags, ALL-CAPS speaker labels at a line start ("JOHN:", "- MARY:"), music
// notes. Curly apostrophes become straight ones so "don’t" == "don't".
function cleanText(s) {
  return String(s || "")
    .normalize("NFKC")
    .replace(/\[[^\]]*\]|\([^)]*\)/g, " ")
    .replace(/^[\s>\-–—]*\p{Lu}[\p{Lu}\p{N} .'-]*:(?=\s)/gmu, " ")
    .replace(/[♪♫]/g, " ")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

const segmenters = new Map();
function wordSegmenter(lang) {
  if (typeof Intl === "undefined" || typeof Intl.Segmenter !== "function") return null;
  const key = lang || "";
  if (!segmenters.has(key)) {
    let seg = null;
    try { seg = new Intl.Segmenter(lang || undefined, { granularity: "word" }); }
    catch { try { seg = new Intl.Segmenter(undefined, { granularity: "word" }); } catch { /* none */ } }
    segmenters.set(key, seg);
  }
  return segmenters.get(key);
}

const WORD_RE = /[\p{L}\p{M}\p{N}]+(?:'[\p{L}\p{M}\p{N}]+)*/gu;

// Word tokens of a caption or an answer: { w: as written (for display),
// k: comparison key — case- and apostrophe-insensitive, accents kept }.
// Intl.Segmenter splits scripts written without spaces (CJK, Thai); the
// regex is the fallback where it's missing. Both sides of a comparison go
// through the same path, so they always split alike.
function tokenize(s, lang, noSegmenter) {
  const text = cleanText(s);
  const out = [];
  const push = (w) => {
    const k = w.toLowerCase().replace(/'/g, "");
    if (k) out.push({ w, k });
  };
  const seg = noSegmenter ? null : wordSegmenter(lang);
  if (seg) {
    for (const p of seg.segment(text)) if (p.isWordLike) push(p.segment);
  } else {
    for (const m of text.matchAll(WORD_RE)) push(m[0]);
  }
  return out;
}

// Word-level diff of an answer against the reference. LCS on the comparison
// keys; each run of unmatched words between two matches is paired up
// positionally into substitutions ("wrong"), the remainder is "missing" (said
// but not typed) or "extra" (typed but not said). Extras count against the
// score so typing everything twice can't reach 100%.
function diffWords(ref, hyp) {
  const n = ref.length, m = hyp.length;
  // L[i][j] = LCS length of ref[i..] and hyp[j..]
  const L = [];
  for (let i = 0; i <= n; i++) L.push(new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      L[i][j] = ref[i].k === hyp[j].k ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
    }
  }
  const ops = [];
  let gapRef = [], gapHyp = [];
  const flush = () => {
    const p = Math.min(gapRef.length, gapHyp.length);
    for (let x = 0; x < p; x++) ops.push({ op: "wrong", ref: gapRef[x], hyp: gapHyp[x] });
    for (let x = p; x < gapRef.length; x++) ops.push({ op: "missing", ref: gapRef[x] });
    for (let x = p; x < gapHyp.length; x++) ops.push({ op: "extra", hyp: gapHyp[x] });
    gapRef = [];
    gapHyp = [];
  };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && ref[i].k === hyp[j].k) {
      flush();
      ops.push({ op: "equal", ref: ref[i], hyp: hyp[j] });
      i++; j++;
    } else if (j >= m || (i < n && L[i + 1][j] >= L[i][j + 1])) {
      gapRef.push(ref[i++]);
    } else {
      gapHyp.push(hyp[j++]);
    }
  }
  flush();
  let correct = 0, extra = 0;
  for (const o of ops) {
    if (o.op === "equal") correct++;
    else if (o.op === "extra") extra++;
  }
  const denom = n + extra;
  return { ops, correct, total: n, score: denom ? correct / denom : 0 };
}

// ---------- passages (Advanced) ----------
// Join consecutive cues into passages: keep adding the next cue until the
// passage has minWords words (and, with `sentence`, ends a sentence), without
// crossing a pause, a line with nothing to type ([Music]), or the size caps. A
// track with no sentence punctuation at all (auto-captions) stops at the word
// count. A cue is never split, so one longer than maxWords stays whole.
// Returns new cue objects { start, end, text, from, parts }: `parts` are the
// original cues, `from` the index of the first.
function mergeLines(cues, lang, opts) {
  // No options = the Advanced defaults.
  const { minWords = MERGE_MIN_WORDS, maxWords = MERGE_MAX_WORDS, sentence = false } = opts || { sentence: true };
  const n = cues.map((c) => tokenize(c.text, lang).length);
  const ends = cues.map((c) => SENTENCE_END_RE.test(cleanText(c.text)));
  const punctuated = ends.some(Boolean);
  const out = [];
  for (let i = 0; i < cues.length;) {
    let j = i, words = n[i], end = cues[i].end;
    while (words && j + 1 < cues.length) {
      if (words >= minWords && (!sentence || !punctuated || ends[j])) break;
      const next = cues[j + 1];
      if (!n[j + 1] || next.start - end > MERGE_GAP_MS) break;
      // Over the level's range is still better than a passage under its
      // minimum (a lone "Okay." is one blank with nothing given): such a
      // passage takes the next line anyway, up to the hard cap.
      const cap = !sentence && words < minWords ? Math.max(maxWords, MERGE_MAX_WORDS) : maxWords;
      if (words + n[j + 1] > cap) break;
      if (Math.max(end, next.end) - cues[i].start > MERGE_MAX_MS) break;
      j++;
      words += n[j];
      end = Math.max(end, next.end);
    }
    const parts = cues.slice(i, j + 1);
    out.push({ start: cues[i].start, end, text: parts.map((c) => c.text).join("\n"), from: i, parts });
    i = j + 1;
  }
  return out;
}

// ---------- spoken-word timing ----------
// YouTube's auto-captions time every word (json3 seg offsets). The cue
// windows are only approximate: an auto-caption cue ends exactly where the
// next line's first word starts, and merged or translation-timed windows can
// be further off. host.words ([{t, text}] sorted, content ms) lets playback
// start and stop at the words themselves.

function wordTokens(words, lang) {
  const out = [];
  for (const w of words || []) {
    for (const tok of tokenize(w.text, lang)) out.push({ t: w.t, k: tok.k });
  }
  return out;
}

function lowerBound(toks, t) {
  let lo = 0, hi = toks.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (toks[mid].t < t) lo = mid + 1; else hi = mid; }
  return lo;
}

// Find the cue's words in the token timeline -> { start, end } in ms, or null
// when they can't be found with confidence (the cue window is used then).
function spokenWindow(toks, ref, cue) {
  if (!toks || !toks.length || !ref.length) return null;
  const hiT = cue.end + 2000;
  const first = ref[0].k, second = ref.length > 1 ? ref[1].k : null, last = ref[ref.length - 1].k;
  let i0 = -1;
  for (let i = lowerBound(toks, cue.start - 2000); i < toks.length && toks[i].t <= hiT; i++) {
    if (toks[i].k !== first) continue;
    if (second !== null && (!toks[i + 1] || toks[i + 1].k !== second)) continue;
    if (i0 < 0 || Math.abs(toks[i].t - cue.start) < Math.abs(toks[i0].t - cue.start)) i0 = i;
  }
  if (i0 < 0) return null;
  const want = i0 + ref.length - 1;
  let i1 = toks[want] && toks[want].k === last ? want : -1;
  if (i1 < 0) {
    for (let i = i0; i < toks.length && toks[i].t <= hiT; i++) {
      if (toks[i].k === last && (i1 < 0 || Math.abs(i - want) < Math.abs(i1 - want))) i1 = i;
    }
    if (i1 < 0) return null;
  }
  const s = toks[i0].t, lastT = toks[i1].t;
  // A stretch much longer than the cue means the match hit a repeat of the
  // words elsewhere.
  if (lastT < s || lastT - s > (cue.end - cue.start) + 4000) return null;
  let next = null;
  for (let i = i1 + 1; i < toks.length; i++) if (toks[i].t > lastT) { next = toks[i].t; break; }
  const end = next === null
    ? lastT + WORD_TAIL_MS
    : Math.min(lastT + WORD_MAX_TAIL_MS, Math.max(lastT + WORD_MIN_MS, next - WORD_GAP_MS));
  return { start: Math.max(0, s - WORD_LEAD_MS), end };
}

// Which word indices of an n-word line the learner must type. Without a
// givenRatio that's all of them; with one, floor(n * givenRatio) words are
// shown and the rest are blanks (always at least one). maxBlanks caps the
// blanks on a long line: the words over it are shown too. The choice is a
// seeded shuffle, so replaying a line keeps the same blanks.
function pickBlanks(n, givenRatio, seed, maxBlanks) {
  const all = [];
  for (let i = 0; i < n; i++) all.push(i);
  const keep = Math.max(Math.floor(n * (givenRatio || 0)), maxBlanks > 0 ? n - maxBlanks : 0);
  if (keep <= 0 || n < 2) return all;
  let x = (seed >>> 0) || 1;
  const rnd = () => { // xorshift32
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    return x / 4294967296;
  };
  for (let i = n - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = all[i]; all[i] = all[j]; all[j] = t;
  }
  return all.slice(0, n - keep).sort((a, b) => a - b);
}

// Which blanks show their first letter: at most floor(n * hintRatio), and
// only words of 5+ letters. A first letter on "a", "it" or "the" gives the
// word away, and most 4-letter words are everyday ones ("that", "know",
// "glad"), so a line of easy words gets no hints at all. Longest first, as a language-neutral stand-in for "hardest": long
// words are mostly the content words learners don't catch by ear. Ties keep
// a seeded order, so a replay shows the same hints.
function pickHints(ref, hintRatio, seed) {
  const max = Math.floor(ref.length * (hintRatio || 0));
  if (max <= 0) return [];
  const order = ref.map((_, i) => i);
  let x = (seed >>> 0) || 1;
  const rnd = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = order[i]; order[i] = order[j]; order[j] = t;
  }
  const len = (i) => Array.from(ref[i].w).length;
  return order.filter(i => len(i) >= 5)
    .sort((a, b) => len(b) - len(a)) // stable: equal lengths keep the shuffle
    .slice(0, max)
    .sort((a, b) => a - b);
}

// Fill-in grading: each blank is its own slot, so compare slot by slot
// instead of aligning (a skipped blank must not shift the rest). An answer is
// tokenized like the reference, so case, punctuation and apostrophes don't
// matter; several words typed into one blank simply don't match.
function gradeBlanks(targets, answers, lang) {
  const ops = [];
  let correct = 0;
  targets.forEach((t, i) => {
    const typed = tokenize(answers[i] || "", lang);
    if (!typed.length) { ops.push({ op: "missing", ref: t }); return; }
    const hyp = { w: typed.map((x) => x.w).join(" "), k: typed.map((x) => x.k).join(" ") };
    if (hyp.k === t.k) { correct++; ops.push({ op: "equal", ref: t, hyp }); }
    else ops.push({ op: "wrong", ref: t, hyp });
  });
  return { ops, correct, total: targets.length, score: targets.length ? correct / targets.length : 0 };
}

// ---------- panel ----------

const PANEL_CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  .panel {
    --fs: 1;
    background: rgba(18, 18, 18, 0.96);
    color: #e6e6e6;
    border: 1px solid rgba(255,255,255,0.14);
    border-radius: 8px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.45);
    padding: 10px 12px 12px;
    font-size: calc(14px * var(--fs));
    line-height: 1.4;
    overflow-y: auto; /* max-height is set from the player's size */
  }
  .head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; cursor: move; user-select: none; touch-action: none; }
  .grip { color: #666; font-size: 12px; letter-spacing: -2px; }
  .title { font-weight: 600; font-size: calc(13px * var(--fs)); }
  .meta { flex: 1; font-size: calc(12px * var(--fs)); color: #9c9c9c; }
  .x { flex: 0 0 auto; background: none; border: none; color: #9c9c9c; font-size: 18px; line-height: 1; padding: 0 2px; cursor: pointer; }
  .x:hover { color: #fff; }
  .inrow { display: flex; gap: 8px; align-items: flex-start; justify-content: flex-end; }
  textarea {
    flex: 1;
    min-width: 0;
    background: #111;
    color: #f2f2f2;
    border: 1px solid #4a4a4a;
    border-radius: 4px;
    padding: 0.45em 0.55em;
    font-size: calc(15px * var(--fs));
    line-height: 1.35;
    resize: none;
    overflow-y: hidden;
    white-space: pre-wrap;
    overflow-wrap: break-word;
  }
  textarea:focus { outline: none; border-color: var(--accent); }
  .row { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
  button.b {
    border-radius: 4px;
    padding: 0.35em 0.8em;
    font-size: calc(12px * var(--fs));
    cursor: pointer;
    border: 1px solid #4a4a4a;
    background: #222;
    color: #e6e6e6;
  }
  button.b:hover { background: #333; }
  button.b:disabled { opacity: 0.4; cursor: default; }
  button.main { background: var(--accent); border-color: var(--accent); color: #fff; font-size: calc(13px * var(--fs)); }
  button.main:hover { filter: brightness(1.15); background: var(--accent); }
  .status { margin-top: 8px; font-size: calc(12px * var(--fs)); color: #9c9c9c; min-height: 1.4em; }
  .prompt { flex: 1; min-width: 0; font-size: calc(17px * var(--fs)); line-height: 1.9; color: #f2f2f2; word-spacing: 0.15em; }
  /* Fill-in blanks: typed straight into the sentence. */
  .blankin {
    font: inherit;
    /* The host page's text styles inherit into the panel; a blank is sized to
       its text, so pin the ones that change how wide text runs. */
    font-weight: 400;
    font-style: normal;
    font-stretch: normal;
    font-variant: normal;
    letter-spacing: normal;
    text-transform: none;
    word-spacing: normal;
    color: #f0c27b;
    background: #111;
    border: none;
    border-bottom: 2px solid #666;
    border-radius: 3px 3px 0 0;
    padding: 0 0.2em;
    margin: 0 0.05em;
    text-align: center;
    box-sizing: content-box;
  }
  /* Off-screen twin of a blank, used to measure the typed word (sizeBlank). */
  .blankin.measure {
    position: absolute; left: 0; top: 0; visibility: hidden; pointer-events: none;
    white-space: pre; padding: 0; margin: 0; border: 0;
  }
  .blankin:focus { outline: none; border-bottom-color: var(--accent); background: #1d1d1d; }
  .blankin.hinted { color: #9c9c9c; }
  .blankin::placeholder { color: #8a8a8a; opacity: 1; }
  /* A first-letter clue sits where the word starts (right side for RTL),
     and the typed word starts from the same spot. */
  .blankin.lettered { text-align: start; }
  .hint { margin-top: 6px; font-size: calc(13px * var(--fs)); color: #cfcfcf; }
  .hint:empty, .res:empty, .tr:empty, .prompt:empty { display: none; }
  .res { margin-top: 8px; font-size: calc(17px * var(--fs)); line-height: 1.6; overflow-wrap: break-word; }
  .res { word-spacing: 0.1em; }
  .ok { color: #7bd88f; }
  .given { color: #9c9c9c; }
  /* A wrong word stacks what was typed under the right word, so long lines
     stay readable left to right. */
  .pair { display: inline-flex; flex-direction: column; align-items: center; line-height: 1.15; margin-bottom: 0.2em; }
  .wrong { color: #f4a47a; text-decoration: underline wavy rgba(244,164,122,0.6); }
  .typed { color: #b88; text-decoration: line-through; font-size: 0.7em; }
  .missing { color: #ff7b7b; text-decoration: underline dotted; }
  .extra { color: #b88; text-decoration: line-through; }
  .score { margin-top: 2px; font-size: calc(12px * var(--fs)); color: #cfcfcf; }
  .tr { margin-top: 4px; font-size: calc(14px * var(--fs)); color: #b9b9b9; font-style: italic; }
  .opts { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 10px; padding-top: 8px; border-top: 1px solid rgba(255,255,255,0.08); font-size: 11px; color: #9c9c9c; }
  .opts .lbl { margin-left: 4px; }
  .opts .lbl:first-child { margin-left: 0; }
  .seg { display: inline-flex; }
  .opts button.b { font-size: 11px; padding: 3px 8px; }
  .seg button.b { border-radius: 0; margin-left: -1px; }
  .seg button.b:first-child { border-radius: 4px 0 0 4px; margin-left: 0; }
  .seg button.b:last-child { border-radius: 0 4px 4px 0; }
  .seg button.b.on { background: var(--accent); border-color: var(--accent); color: #fff; }
  .fsval { min-width: 3.2em; text-align: center; }
  .keys { margin-top: 6px; font-size: 11px; color: #777; }
`;
function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
}

// start(host) -> { stop } | null
//   host.container         element the panel is appended to (the on-screen /
//                          fullscreen player node)
//   host.video             the <video> to drive
//   host.cues              line-A cues ({start,end,text}, content ms)
//   host.translations      optional line-B cues shown after checking
//   host.lang              line-A language code (word segmentation)
//   host.toMediaMs(ms)     content → media clock (Prime: + stitched-ad offset)
//   host.toContentMs(ms)   media → content clock
//   host.isSuppressed()    true while playback must not be touched (ads, or
//                          the adapter's clock mapping is unsure)
//   host.words             optional [{t, text}] spoken-word times (content ms,
//                          sorted) for exact cuts; YouTube auto-captions
//   host.beforeSeek(sec)   called right before each seek, so the adapter can
//                          tell its own jumps from the user's (Prime resets
//                          its ad-time offset on a large user seek)
//   host.setOverlayHidden(bool)
//   host.accent            panel accent color
//   host.prefs             { level, fontScale } saved choices (may be empty)
//   host.savePrefs(values) persist { dictLevel } / { dictFontScale }
//   host.onStop()          called once when the session ends, however it ends
function start(host) {
  const { container, video, cues } = host;
  if (!container || !video || !cues || !cues.length) return null;
  const lang = host.lang || "";
  const toMedia = host.toMediaMs || ((ms) => ms);
  const toContent = host.toContentMs || ((ms) => ms);
  const suppressed = () => !!(host.isSuppressed && host.isSuppressed());
  const seekIndex = globalThis.HawkBL.align.seekIndex;

  const prefs = host.prefs || {};
  const savePrefs = (v) => { try { if (host.savePrefs) host.savePrefs(v); } catch { /* ignore */ } };
  const s = {
    idx: -1,
    phase: "answer",     // "wait" (started during an ad) | "answer" | "result" | "done"
    level: LEVELS[prefs.level] ? prefs.level : DEFAULT_LEVEL,
    fontScale: Number.isFinite(prefs.fontScale)
      ? Math.min(FONT_MAX, Math.max(FONT_MIN, prefs.fontScale)) : FONT_DEFAULT,
    ref: [],
    blanks: [],          // indices into ref the learner types (all, unless fill-in)
    hintN: 0,
    throughFrom: null,   // content ms the last line stopped at, when moving on from it
    playing: false,
    rafId: null,
    waitTimer: null,
    rate0: video.playbackRate || 1,
    done: 0,
    scoreSum: 0,
    stopped: false
  };

  // ----- DOM -----
  const hostEl = el("div", "hawk-dict-host");
  const shadow = hostEl.attachShadow({ mode: "open" });
  const style = document.createElement("style");
  style.textContent = PANEL_CSS;
  shadow.appendChild(style);

  const meta = el("span", "meta");
  const closeBtn = el("button", "x", "×");
  closeBtn.type = "button";
  closeBtn.title = "Exit dictation (Esc)";
  // A textarea, not an input: long lines wrap instead of scrolling sideways
  // out of sight. Enter still checks; newlines are never inserted.
  const input = el("textarea");
  input.rows = 1;
  input.setAttribute("dir", "auto");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("spellcheck", "false");
  input.setAttribute("aria-label", "Type what you hear");
  if (lang) input.setAttribute("lang", lang);
  input.placeholder = "Type what you hear…";
  const mainBtn = el("button", "b main", "Check");
  mainBtn.type = "button";
  const mk = (label, title) => {
    const b = el("button", "b", label);
    b.type = "button";
    if (title) b.title = title;
    return b;
  };
  const replayBtn = mk("▶ Replay", "Replay the line (Tab)");
  const slowBtn = mk("Slow", "Replay at 0.75× (Shift+Tab)");
  const hintBtn = mk("Hint", "Reveal the next word");
  const answerBtn = mk("Show answer");
  const skipBtn = mk("Skip");
  const status = el("div", "status");
  const hint = el("div", "hint");
  hint.setAttribute("dir", "auto");
  const res = el("div", "res");
  res.setAttribute("dir", "auto");
  const score = el("div", "score");
  const tr = el("div", "tr");
  tr.setAttribute("dir", "auto");
  const prompt = el("div", "prompt");
  prompt.setAttribute("dir", "auto");

  // Settings row: level + text size, both remembered.
  const levelBtns = {};
  const seg = el("span", "seg");
  for (const key of Object.keys(LEVELS)) {
    const b = mk(LEVELS[key].label);
    b.title = key === "beginner" ? "Short lines (≤6 words), half the words given — type the blanks"
      : key === "intermediate" ? "Lines up to 12 words, typed in full"
      : "Every line, typed in full";
    b.addEventListener("click", () => setLevel(key));
    levelBtns[key] = b;
    seg.appendChild(b);
  }
  const fsVal = el("span", "fsval");
  const smaller = mk("A−", "Smaller text");
  const larger = mk("A+", "Larger text");
  smaller.addEventListener("click", () => setFontScale(s.fontScale - 0.1));
  larger.addEventListener("click", () => setFontScale(s.fontScale + 0.1));
  const opts = el("div", "opts");
  opts.append(el("span", "lbl", "Level"), seg, el("span", "lbl", "Text"), smaller, fsVal, larger);

  const head = el("div", "head");
  head.title = "Drag to move · double-click to reset";
  head.append(el("span", "grip", "⋮⋮"), el("span", "title", "Dictation"), meta, closeBtn);
  const inrow = el("div", "inrow");
  inrow.append(prompt, input, mainBtn);
  const row = el("div", "row");
  row.append(replayBtn, slowBtn, hintBtn, answerBtn, skipBtn);
  const panel = el("div", "panel");
  panel.style.setProperty("--accent", host.accent || "#873c1e");
  panel.append(head, inrow, row, hint, res, score, tr, status, opts,
    el("div", "keys", "Enter check / next · Tab replay · Shift+Tab slow · Esc exit"));
  shadow.appendChild(panel);

  // Fence the player off: its shortcuts listen for key events on the
  // document, and its click handler toggles play/pause.
  for (const type of ["click", "dblclick", "mousedown", "mouseup", "pointerdown", "pointerup",
                      "keydown", "keyup", "keypress"]) {
    hostEl.addEventListener(type, (e) => e.stopPropagation());
  }

  // ----- playback -----
  const cancelPlayback = () => {
    s.playing = false;
    if (s.rafId) { cancelAnimationFrame(s.rafId); s.rafId = null; }
    if (s.waitTimer) { clearTimeout(s.waitTimer); s.waitTimer = null; }
    if (s.seekCleanup) { s.seekCleanup(); s.seekCleanup = null; }
    if (s.fade) { s.fade = false; try { video.volume = s.vol0; } catch { /* ignore */ } }
  };

  // Volume envelope over the played span. Set on video.volume directly:
  // YouTube's own volume setting (getVolume, the saved level) is untouched,
  // and cancelPlayback restores the level on every exit.
  const applyFade = () => {
    if (!s.fade) return;
    const t = video.currentTime;
    const g = Math.max(0, Math.min(1, (t - fromSec) / FADE_IN_S, (untilSec - t) / FADE_OUT_S));
    try { video.volume = s.vol0 * g; } catch { /* ignore */ }
  };

  const finishPlayback = () => {
    if (!s.playing) return;
    try { video.pause(); } catch { /* ignore */ } // pause before the volume comes back
    cancelPlayback();
    video.playbackRate = s.rate0;
    setStatus("");
    if (s.phase === "answer") focusInput();
  };

  const waitThenPlay = (rate) => {
    cancelPlayback();
    setStatus("Waiting — an ad is playing or the subtitles are re-syncing…");
    s.waitTimer = setTimeout(() => { s.waitTimer = null; play(rate, 0, playThrough); }, WAIT_POLL_MS);
  };

  let fromSec = 0, untilSec = 0, playRate = 1, attempt = 0, playThrough = false;
  const reached = () => video.ended || video.currentTime >= untilSec;
  // The player ended up before the line (it overrode our seek): playing on
  // from there would run through every line in between.
  const offLine = () => video.currentTime < fromSec - 0.75;
  const checkPosition = () => {
    if (reached()) { finishPlayback(); return true; }
    if (offLine()) {
      if (attempt < SEEK_RETRIES) { play(playRate, attempt + 1, playThrough); return true; }
      try { video.pause(); } catch { /* ignore */ }
      cancelPlayback();
      video.playbackRate = s.rate0;
      setStatus("Couldn't jump to this line. Press Replay to try again.");
      return true;
    }
    return false;
  };
  const watch = () => {
    s.rafId = null;
    if (!s.playing) return;
    // Prime can resume an ad pod across a seek; never seek inside an ad.
    if (suppressed()) { waitThenPlay(video.playbackRate); return; }
    if (checkPosition()) return;
    applyFade();
    s.rafId = requestAnimationFrame(watch);
  };
  // rAF is suspended in hidden/occluded tabs; timeupdate still fires.
  // Not during an ad: its clock would read as "before the line" and get seeked.
  const onTimeUpdate = () => {
    if (s.playing && !s.seekCleanup && !suppressed() && !checkPosition()) applyFade();
  };
  video.addEventListener("timeupdate", onTimeUpdate);

  // `through` (moving on to the next line): don't jump to the line, carry on
  // from where the last one stopped, so the video between two lines (a scene
  // with no dialogue, a song) is watched rather than cut out. Replays play
  // the line alone.
  function play(rate, retry, through) {
    if (s.stopped || s.phase === "done" || s.phase === "wait") return;
    cancelPlayback();
    attempt = retry || 0;
    playRate = rate;
    playThrough = !!through && s.throughFrom !== null;
    if (suppressed()) { waitThenPlay(rate); return; }
    const span = playSpan(s.idx);
    let startMs = span.start;
    if (playThrough) {
      startMs = Math.min(s.throughFrom, span.start);
      // Already part-way there (paused just past the last line, or back from
      // an ad that interrupted the stretch): go on from here, no seek.
      const now = toContent(video.currentTime * 1000);
      if (now > startMs && now < span.start) startMs = now;
    }
    const lead = span.start - startMs;
    fromSec = Math.max(0, toMedia(startMs)) / 1000;
    untilSec = toMedia(span.end) / 1000;
    video.playbackRate = rate;
    s.vol0 = video.volume;
    s.fade = !video.muted && s.vol0 > 0;
    if (s.fade) { try { video.volume = 0; } catch { s.fade = false; } }
    s.playing = true;
    setStatus(rate < 1 ? "Playing slowly…"
      : lead > THROUGH_NOTE_MS ? "Playing on to the next line… Tab jumps to it." : "Playing…");
    const go = () => {
      if (s.seekCleanup) { s.seekCleanup(); s.seekCleanup = null; }
      if (!s.playing) return;
      const p = video.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          if (!s.playing) return;
          cancelPlayback();
          video.playbackRate = s.rate0;
          setStatus("The video wouldn't start — press play on the player once, then Replay.");
        });
      }
      s.rafId = requestAnimationFrame(watch);
    };
    // Seek first, play only once the seek has landed. YouTube on Firefox,
    // paused for more than a moment, answers a play() issued right after a
    // currentTime write by seeking back to where it paused.
    if (Math.abs(video.currentTime - fromSec) < 0.05) { go(); return; }
    const timer = setTimeout(go, SEEK_TIMEOUT_MS);
    video.addEventListener("seeked", go);
    s.seekCleanup = () => { clearTimeout(timer); video.removeEventListener("seeked", go); };
    try { if (host.beforeSeek) host.beforeSeek(fromSec); } catch { /* ignore */ }
    try { video.currentTime = fromSec; } catch { go(); }
  }

  // ----- flow -----
  function setStatus(t) { status.textContent = t; }
  let blankInputs = [];   // fill-in mode: one <input> per blank, in order
  function focusInput() {
    let t = input;
    if (isFillIn()) {
      if (s.phase === "result") t = mainBtn; // Enter on it moves on
      else {
        // Don't yank the caret out of the blank being typed in (playback
        // ending calls this too); otherwise go back to the last blank used.
        if (blankInputs.includes(shadow.activeElement)) return;
        t = (blankInputs.includes(s.lastBlank) && s.lastBlank) ||
          blankInputs.find((b) => !b.value) || blankInputs[0];
      }
    }
    try { if (t) t.focus({ preventScroll: true }); } catch { /* ignore */ }
  }
  // Grow with the answer up to about four lines, then scroll.
  function fitInput() {
    // A hidden textarea (fill-in mode) measures 0 high; sizing it then would
    // leave it crushed when it reappears. renderPrompt re-fits on show.
    if (input.style.display === "none" || !input.isConnected) { input.style.height = ""; return; }
    input.style.height = "auto";
    const lineH = parseFloat(getComputedStyle(input).lineHeight) || 20;
    const max = Math.round(lineH * 4 + 12);
    const h = Math.min(input.scrollHeight + 2, max);
    input.style.height = h + "px";
    input.style.overflowY = input.scrollHeight + 2 > max ? "auto" : "hidden";
  }
  input.addEventListener("input", () => {
    if (/[\r\n]/.test(input.value)) input.value = input.value.replace(/\s*[\r\n]+\s*/g, " ");
    fitInput();
  });

  // The lines being practised: passages joined from the cues to the level's
  // word range. Indexes (s.idx) are into this list, which differs per level.
  const linesMemo = new Map();
  const linesFor = (key) => {
    if (!linesMemo.has(key)) linesMemo.set(key, mergeLines(cues, lang, LEVELS[key]));
    return linesMemo.get(key);
  };
  let lines = linesFor(s.level);
  const refFor = (i) => tokenize(lines[i].text, lang);
  // Spoken-word token timeline, built on first use.
  let toksMemo;
  const wordToks = () => {
    if (toksMemo === undefined) toksMemo = host.words && host.words.length ? wordTokens(host.words, lang) : null;
    return toksMemo;
  };
  // What to play for line i (content ms): at the spoken words when their
  // times are known, else the cue window with a short lead and a tail that
  // stops at the next line.
  const playSpan = (i) => {
    const cue = lines[i];
    const w = spokenWindow(wordToks(), refFor(i), cue);
    if (w) return w;
    let end = cue.end + TAIL_MS;
    const next = lines[i + 1];
    if (next && next.start > cue.start) end = Math.min(end, Math.max(cue.end, next.start));
    return { start: Math.max(0, cue.start - LEAD_MS), end };
  };
  const level = () => LEVELS[s.level];
  // Fill-in follows the level, not the line, so the textarea never comes back
  // on Beginner.
  const isFillIn = () => (level().givenRatio > 0 || level().hintRatio > 0) && s.ref.length > 0;
  // Skip only what has nothing to type ([Music], ♪, speaker-only lines).
  const nextUsable = (i) => {
    while (i < lines.length && !refFor(i).length) i++;
    return i;
  };
  // The line on screen (the one just heard), else the next one.
  const indexAt = (t) => {
    const i = seekIndex(lines, t);
    return i < 0 || t >= lines[i].end ? i + 1 : i;
  };
  const indexAtPlayhead = () => indexAt(toContent(video.currentTime * 1000));

  function translationFor(cue) {
    const t = host.translations;
    if (!t || !t.length) return "";
    const one = (c, i) => {
      const same = t[i];
      if (same && same.start === c.start && same.end === c.end) return same.text || "";
      const mid = (c.start + c.end) / 2;
      const j = seekIndex(t, mid);
      const m = j >= 0 ? t[j] : null;
      return m && mid < m.end ? (m.text || "") : "";
    };
    if (!cue.parts) return one(cue, s.idx);
    // A passage: its lines' translations in order (a translation spanning two
    // of them is said once).
    const out = [];
    cue.parts.forEach((c, k) => {
      const text = one(c, cue.from + k);
      if (text && text !== out[out.length - 1]) out.push(text);
    });
    return out.join(" ");
  }

  function renderMeta() {
    const avg = s.done ? ` · avg ${Math.round((s.scoreSum / s.done) * 100)}% over ${s.done}` : "";
    meta.textContent = s.idx < lines.length ? `line ${s.idx + 1} of ${lines.length}${avg}` : avg.slice(3);
  }

  function renderOpts() {
    for (const key in levelBtns) levelBtns[key].classList.toggle("on", key === s.level);
    fsVal.textContent = Math.round(s.fontScale * 100) + "%";
    smaller.disabled = s.fontScale <= FONT_MIN + 1e-9;
    larger.disabled = s.fontScale >= FONT_MAX - 1e-9;
  }

  // Fill-in mode: the line itself is the answer form — given words as text,
  // each blank a small input typed into directly. The textarea is hidden.
  // A blank starts as wide as its word is long (in "0"s, so the size gives
  // little away) and then grows to the text typed into it. That text is
  // measured, not counted: a character count in ch is too narrow for wide
  // letters (m, w, capitals), bold faces and full-width scripts, and the
  // word's end slid out of sight.
  const measure = el("span", "blankin measure");
  measure.setAttribute("aria-hidden", "true");
  const sizeBlank = (b) => {
    const min = (Number(b.dataset.len) + 0.5) + "ch";
    let em = 0;
    if (b.value && measure.isConnected) {
      measure.textContent = b.value;
      const fs = parseFloat(getComputedStyle(measure).fontSize);
      if (fs > 0) em = measure.getBoundingClientRect().width / fs;
      measure.textContent = "";
    }
    // em, not px: the panel's text-size control rescales it with the text.
    b.style.width = em > 0 ? `max(${min}, ${(em + 0.35).toFixed(2)}em)` : min;
  };
  function renderPrompt() {
    prompt.textContent = "";
    blankInputs = [];
    s.lastBlank = null;
    input.style.display = isFillIn() ? "none" : "";
    fitInput();
    if (s.phase !== "answer" || !isFillIn()) return;
    prompt.append(measure);
    const blankSet = new Set(s.blanks);
    s.ref.forEach((t, i) => {
      if (!blankSet.has(i)) { prompt.append(el("span", null, t.w), " "); return; }
      const b = el("input", "blankin");
      b.type = "text";
      b.setAttribute("autocomplete", "off");
      b.setAttribute("spellcheck", "false");
      b.setAttribute("dir", "auto");
      if (lang) b.setAttribute("lang", lang);
      b.setAttribute("aria-label", `Missing word ${blankInputs.length + 1}`);
      if (s.hints && s.hints.has(i)) {
        // A grey first-letter clue; the learner still types the whole word.
        const first = Array.from(t.w)[0];
        b.placeholder = first;
        b.classList.add("lettered");
        b.setAttribute("aria-label", `Missing word ${blankInputs.length + 1}, starts with ${first}`);
      }
      b.dataset.len = String(Math.max(3, Math.min(14, t.w.length)));
      sizeBlank(b);
      b.addEventListener("input", () => onBlankInput(b));
      b.addEventListener("focus", () => { s.lastBlank = b; });
      blankInputs.push(b);
      prompt.append(b, " ");
    });
  }

  // A space ends the word and moves to the next blank; a pasted phrase is
  // spread over the following blanks (the last one keeps any overflow).
  function onBlankInput(b) {
    if (/\s/.test(b.value)) {
      const words = b.value.trim().split(/\s+/).filter(Boolean);
      let k = blankInputs.indexOf(b);
      if (!words.length) b.value = "";
      for (let w = 0; w < words.length; w++, k++) {
        const target = blankInputs[k];
        if (!target) break;
        const isLast = k === blankInputs.length - 1;
        target.value = isLast ? words.slice(w).join(" ") : words[w];
        target.classList.remove("hinted");
        sizeBlank(target);
        if (isLast) { k++; break; }
      }
      const next = words.length ? blankInputs[Math.min(k, blankInputs.length - 1)] : b;
      if (next !== b) { try { next.focus({ preventScroll: true }); next.select(); } catch { /* ignore */ } }
    }
    b.classList.remove("hinted");
    sizeBlank(b);
  }

  function moveBlank(from, dir) {
    const to = blankInputs[blankInputs.indexOf(from) + dir];
    if (!to) return false;
    to.focus({ preventScroll: true });
    const at = dir < 0 ? to.value.length : 0;
    try { to.setSelectionRange(at, at); } catch { /* ignore */ }
    return true;
  }

  function clearResult() {
    hint.textContent = "";
    res.textContent = "";
    score.textContent = "";
    tr.textContent = "";
  }

  // `through`: the learner moved on from the line they were on (Next, Skip).
  function goTo(i, through) {
    const from = through && s.phase !== "done" && s.phase !== "wait" && s.idx >= 0 && s.idx < lines.length
      ? { idx: s.idx, end: playSpan(s.idx).end } : null;
    s.idx = nextUsable(i);
    s.throughFrom = from && s.idx > from.idx ? from.end : null;
    clearResult();
    input.value = "";
    input.readOnly = false;
    fitInput();
    s.hintN = 0;
    if (s.idx >= lines.length) {
      s.phase = "done";
      s.ref = [];
      s.blanks = [];
      // Switching level mid-line can land here while the line is playing.
      if (s.playing) { try { video.pause(); } catch { /* ignore */ } }
      cancelPlayback();
      renderPrompt();
      mainBtn.textContent = "Done";
      for (const b of [mainBtn, replayBtn, slowBtn, hintBtn, answerBtn, skipBtn]) b.disabled = true;
      input.readOnly = true;
      renderMeta();
      setStatus("End of the subtitles.");
      return;
    }
    s.phase = "answer";
    s.ref = refFor(s.idx);
    s.blanks = pickBlanks(s.ref.length, level().givenRatio, Math.round(lines[s.idx].start) + s.idx, level().maxBlanks);
    s.hints = new Set(pickHints(s.ref, level().hintRatio, Math.round(lines[s.idx].start) + s.idx + 7));
    input.placeholder = "Type what you hear…";
    mainBtn.textContent = "Check";
    for (const b of [mainBtn, replayBtn, slowBtn, hintBtn, answerBtn, skipBtn]) b.disabled = false;
    renderPrompt();
    renderMeta();
    play(1, 0, true);
    focusInput();
  }

  const addWrong = (parent, refTok, hypTok) => {
    const pair = el("span", "pair");
    const typed = el("span", "typed", hypTok.w);
    typed.title = "you typed";
    pair.append(el("span", "wrong", refTok.w), typed);
    parent.append(pair, " ");
  };
  const opSpan = (o) => {
    if (o.op === "equal") return el("span", "ok", o.ref.w);
    if (o.op === "missing") { const m = el("span", "missing", o.ref.w); m.title = "missed"; return m; }
    if (o.op === "extra") { const x = el("span", "extra", o.hyp.w); x.title = "not in the line"; return x; }
    return null; // "wrong" — built by addWrong
  };

  function showResult(diff) {
    s.phase = "result";
    input.readOnly = true;
    mainBtn.textContent = "Next";
    hintBtn.disabled = true;
    answerBtn.disabled = true;
    hint.textContent = "";
    renderPrompt();
    res.textContent = "";
    if (isFillIn()) {
      // Whole line in order: given words grey, blanks graded; extras last.
      const byRef = new Map();
      for (const o of diff.ops) if (o.ref) byRef.set(o.ref, o);
      const blankSet = new Set(s.blanks);
      s.ref.forEach((t, i) => {
        if (!blankSet.has(i)) { res.append(el("span", "given", t.w), " "); return; }
        const o = byRef.get(t);
        if (o && o.op === "wrong") addWrong(res, o.ref, o.hyp);
        else res.append(opSpan(o || { op: "missing", ref: t }), " ");
      });
      for (const o of diff.ops) if (o.op === "extra") res.append(opSpan(o), " ");
    } else {
      for (const o of diff.ops) {
        if (o.op === "wrong") addWrong(res, o.ref, o.hyp);
        else res.append(opSpan(o), " ");
      }
    }
    const t = translationFor(lines[s.idx]);
    tr.textContent = t ? t.replace(/\s*\n\s*/g, " ") : "";
    renderMeta();
    focusInput(); // read-only now: Enter moves on
  }

  // The words the learner had to type (all of them, or the blanks).
  const targetWords = () => s.blanks.map((i) => s.ref[i]);

  function check() {
    if (s.phase !== "answer") return;
    const diff = isFillIn()
      ? gradeBlanks(targetWords(), blankInputs.map((b) => b.value), lang)
      : diffWords(targetWords(), tokenize(input.value, lang));
    s.done++;
    s.scoreSum += diff.score;
    showResult(diff);
    score.textContent = `${Math.round(diff.score * 100)}% · ${diff.correct}/${diff.total} ` +
      (s.blanks.length < s.ref.length ? "missing words" : "words");
  }

  function reveal() {
    if (s.phase !== "answer") return;
    // Not graded: the learner gave up on this line.
    showResult(diffWords(targetWords(), targetWords()));
    score.textContent = "Answer shown — not scored";
  }

  function giveHint() {
    if (s.phase !== "answer") return;
    const target = targetWords();
    if (isFillIn()) {
      // Fill the first blank that isn't already right.
      const i = blankInputs.findIndex((b, k) =>
        tokenize(b.value, lang).map((x) => x.k).join(" ") !== target[k].k);
      if (i < 0) return;
      const b = blankInputs[i];
      b.value = target[i].w;
      b.classList.add("hinted");
      sizeBlank(b);
      // Move the caret on to the next empty blank (explicitly: focusInput
      // leaves it alone while it's already inside a blank).
      const next = blankInputs.find((x, k) => k > i && !x.value) ||
        blankInputs.find((x) => !x.value) || b;
      s.lastBlank = next;
      try {
        next.focus({ preventScroll: true });
        next.setSelectionRange(next.value.length, next.value.length);
      } catch { /* ignore */ }
      return;
    }
    s.hintN = Math.min(target.length, s.hintN + 1);
    hint.textContent = target.slice(0, s.hintN).map((t) => t.w).join(" ") +
      (s.hintN < target.length ? " …" : "");
    focusInput();
  }

  function primary() {
    if (s.phase === "answer") check();
    else if (s.phase === "result") goTo(s.idx + 1, true);
  }

  function setLevel(key) {
    if (!LEVELS[key] || key === s.level) return;
    // Where the current line starts: the levels don't share one line list.
    const at = s.phase !== "done" && lines[s.idx] ? lines[s.idx].start : null;
    s.level = key;
    lines = linesFor(key);
    savePrefs({ dictLevel: key });
    renderOpts();
    // Re-pick the current line under the new rules; after the end of the
    // subtitles, start again from the playhead.
    if (s.phase !== "wait") goTo(at === null ? indexAtPlayhead() : indexAt(at));
  }

  // Never taller than the player: a long line scrolls inside the panel.
  function fitPanel() {
    const h = container.getBoundingClientRect().height;
    if (h) panel.style.maxHeight = Math.max(160, Math.round(h * 0.8)) + "px";
  }

  function applyFontScale() {
    panel.style.setProperty("--fs", String(s.fontScale));
    fitInput();
    // Bigger text needs a wider panel; stays within the player.
    hostEl.style.setProperty("width", `min(${Math.round(640 * Math.max(1, s.fontScale))}px, 92%)`, "important");
    if (savedPos) place(savedPos.fx, savedPos.fy);
  }

  function setFontScale(v) {
    s.fontScale = Math.min(FONT_MAX, Math.max(FONT_MIN, Math.round(v * 10) / 10));
    savePrefs({ dictFontScale: s.fontScale });
    applyFontScale();
    renderOpts();
    focusInput();
  }

  mainBtn.addEventListener("click", primary);
  replayBtn.addEventListener("click", () => { play(1); focusInput(); });
  slowBtn.addEventListener("click", () => { play(SLOW_RATE); focusInput(); });
  hintBtn.addEventListener("click", giveHint);
  answerBtn.addEventListener("click", reveal);
  skipBtn.addEventListener("click", () => goTo(s.idx + 1, true));
  closeBtn.addEventListener("click", stop);
  // Keys are taken in the capture phase on the window, not on the panel.
  // Prime Video's player runs its own key handling before a bubble-phase
  // listener in here gets a turn, and it pulls focus onto its controls when
  // playback starts or stops, so Tab walked its buttons and Enter pressed one
  // of them. From here we are ahead of any document/container listener, and
  // the session keys work even when focus has left the panel.
  const KEY_EVENTS = ["keydown", "keypress", "keyup"];
  const isEditable = (t) => !!t && t.nodeType === 1 &&
    (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable);
  let swallowCode = null; // key we took on keydown: its keypress/keyup are ours too
  const onKey = (e) => {
    if (s.stopped) return;
    const path = e.composedPath ? e.composedPath() : [e.target];
    const target = path[0];
    const inside = path.includes(hostEl);
    if (e.type !== "keydown") {
      // Also re-fit the blank here, in case its own input event never came.
      if (inside && e.type === "keyup" && blankInputs.includes(target)) sizeBlank(target);
      if (inside) e.stopImmediatePropagation();
      else if (swallowCode && e.code === swallowCode) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
      if (e.type === "keyup" && e.code === swallowCode) swallowCode = null;
      return;
    }
    swallowCode = null;
    const sessionKey = e.key === "Escape" || e.key === "Tab" || e.key === "Enter";
    if (!inside) {
      // Focus is elsewhere: only the session keys and, while an answer is
      // being typed, the typing itself. Never out of a field the learner is
      // typing in (search box, comments) or a browser chord.
      const typing = s.phase === "answer" && !e.isComposing &&
        (e.key.length === 1 || e.key === "Backspace");
      if (!(sessionKey || typing) || e.ctrlKey || e.altKey || e.metaKey || isEditable(target)) return;
      if (!sessionKey) {
        // Move focus into the answer before the key's default action, so the
        // character lands there instead of firing a player shortcut.
        e.stopImmediatePropagation();
        focusInput();
        return;
      }
    }
    // Typing must never reach the player's shortcuts, whatever phase they
    // listen in. Default actions (text entry, a button's own Enter) still run.
    e.stopImmediatePropagation();
    const take = () => { e.preventDefault(); if (!inside) swallowCode = e.code; };
    if (e.key === "Escape") { take(); stop(); return; }
    if (e.key === "Tab") {
      take();
      if (s.phase !== "done") play(e.shiftKey ? SLOW_RATE : 1);
      if (!inside) focusInput();
      return;
    }
    const inBlank = blankInputs.includes(target);
    if (inBlank && !e.isComposing) {
      const b = target;
      const caret0 = b.selectionStart === 0 && b.selectionEnd === 0;
      const atEnd = b.selectionStart === b.value.length;
      if ((e.key === "Backspace" && !b.value) || (e.key === "ArrowLeft" && caret0)) {
        if (moveBlank(b, -1)) e.preventDefault();
        return;
      }
      if (e.key === "ArrowRight" && atEnd) {
        if (moveBlank(b, 1)) e.preventDefault();
        return;
      }
    }
    // Enter on a focused panel button is that button's own click.
    if (e.key === "Enter" && (!inside || target === input || inBlank) && !e.isComposing) { // Shift+Enter too: no newlines
      take();
      primary();
      if (!inside) focusInput();
    }
  };
  for (const type of KEY_EVENTS) window.addEventListener(type, onKey, true);

  // The player can take focus without the learner doing anything (Prime Video
  // focuses its controls around play/pause), which silently sends the next
  // typed words nowhere. Take it back, unless the learner moved it themselves
  // with the mouse or it went to another field. Rate-limited so a page that
  // insists on holding focus is left alone instead of fought.
  let lastPointerAt = -1e9;
  let refocusAt = 0, refocusN = 0;
  const onPointerDown = () => { lastPointerAt = performance.now(); };
  window.addEventListener("pointerdown", onPointerDown, true);
  const deepActive = () => {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  };
  hostEl.addEventListener("focusout", () => {
    setTimeout(() => {
      if (s.stopped || shadow.activeElement || !document.hasFocus()) return;
      const now = performance.now();
      if (now - lastPointerAt < 500 || isEditable(deepActive())) return;
      if (now - refocusAt > 2000) { refocusAt = now; refocusN = 0; }
      if (++refocusN > 4) return;
      focusInput();
    }, 0);
  });

  function stop() {
    if (s.stopped) return;
    s.stopped = true;
    if (s.playing) { try { video.pause(); } catch { /* ignore */ } }
    cancelPlayback();
    video.playbackRate = s.rate0;
    video.removeEventListener("timeupdate", onTimeUpdate);
    resizeObs.disconnect();
    for (const type of KEY_EVENTS) window.removeEventListener(type, onKey, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    hostEl.remove();
    try { if (host.setOverlayHidden) host.setOverlayHidden(false); } catch { /* ignore */ }
    try { if (host.onStop) host.onStop(); } catch { /* ignore */ }
  }

  // ----- dragging (by the header) -----
  // The host's stylesheet rules are !important, so inline overrides must be too.
  const setPos = (prop, val) => hostEl.style.setProperty(prop, val, "important");
  const place = (fx, fy) => {
    const c = container.getBoundingClientRect();
    const w = hostEl.offsetWidth, h = hostEl.offsetHeight;
    const x = Math.min(Math.max(0, fx * c.width), Math.max(0, c.width - w));
    const y = Math.min(Math.max(0, fy * c.height), Math.max(0, c.height - h));
    setPos("left", x + "px");
    setPos("top", y + "px");
    setPos("bottom", "auto");
    setPos("transform", "none");
  };
  const resetPos = () => {
    savedPos = null;
    for (const prop of ["left", "top", "bottom", "transform"]) hostEl.style.removeProperty(prop);
  };
  let drag = null;
  head.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target === closeBtn) return;
    const r = hostEl.getBoundingClientRect();
    drag = { id: e.pointerId, dx: e.clientX - r.left, dy: e.clientY - r.top };
    try { head.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    e.preventDefault();
  });
  head.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const c = container.getBoundingClientRect();
    if (!c.width || !c.height) return;
    savedPos = { fx: (e.clientX - drag.dx - c.left) / c.width, fy: (e.clientY - drag.dy - c.top) / c.height };
    place(savedPos.fx, savedPos.fy);
  });
  const endDrag = (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    drag = null;
    try { head.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
  };
  head.addEventListener("pointerup", endDrag);
  head.addEventListener("pointercancel", endDrag);
  head.addEventListener("dblclick", (e) => { if (e.target !== closeBtn) resetPos(); });
  // Keep a moved panel inside the player when it resizes (fullscreen, theater).
  const resizeObs = new ResizeObserver(() => {
    fitPanel();
    if (savedPos) place(savedPos.fx, savedPos.fy);
  });
  resizeObs.observe(container);

  // ----- go -----
  if (host.setOverlayHidden) host.setOverlayHidden(true);
  container.appendChild(hostEl);
  renderOpts();
  fitPanel();
  applyFontScale();
  // During an ad the shared <video> runs the ad's clock, so the playhead
  // doesn't say where the user was: wait for the content to come back.
  const begin = () => {
    s.waitTimer = null;
    if (s.stopped) return;
    if (!suppressed()) { goTo(indexAtPlayhead()); return; }
    if (s.phase !== "wait") {
      s.phase = "wait";
      for (const b of [mainBtn, replayBtn, slowBtn, hintBtn, answerBtn, skipBtn]) b.disabled = true;
      setStatus("Waiting for the ad to finish…");
    }
    s.waitTimer = setTimeout(begin, WAIT_POLL_MS);
  };
  begin();

  return { stop };
}

globalThis.HawkBL = globalThis.HawkBL || {};
globalThis.HawkBL.dictation = { start };

})();
