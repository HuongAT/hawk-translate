"use strict";

// Hawk Bilingual — cue alignment (site-agnostic core).
//
// Pure functions over {start, end, text} cue lists (ms). Ported verbatim from
// hawk-translate's yt-subs.js, where the comments below were written against
// YouTube tracks; the same properties hold for any two subtitle tracks with
// independent segmentation.
//
// Wrapped in an IIFE because every core/ and sites/ script shares this
// extension's isolated world — top-level declarations would collide.
(() => {

// Rolling auto-generated cues overlap the following ones (each window stays
// up while the next few appear); clip every cue at the next cue's start so
// alignment sees clean, sequential windows instead of smearing each cue
// across all the neighbors it overlaps.
function clipCues(cues) {
  const out = cues.map(c => (c.rowBreaks
    ? { start: c.start, end: c.end, text: c.text, rowBreaks: c.rowBreaks }
    : { start: c.start, end: c.end, text: c.text }));
  for (let i = 0; i + 1 < out.length; i++) {
    if (out[i].end > out[i + 1].start) out[i].end = out[i + 1].start;
  }
  return out.filter(c => c.end > c.start);
}

// Index of the first cue in `a` past the end of a translation that stops
// early, or -1 when it covers the track. YouTube translates only a track's
// first 5000 cues and returns the rest blank (measured 2026-12, vi and es,
// on a 6.4h video: text ends at 3h02). A few untranslated cues at the very
// end (credits, music) don't count.
function translationCutoff(a, b) {
  if (!a.length || !b.length) return -1;
  const end = b[b.length - 1].end;
  const i = a.findIndex(c => c.start >= end - 50);
  if (i < 0 || a.length - i < 5 || a[a.length - 1].end - end < 60000) return -1;
  return i;
}

// True when the two cue lists sit on the same time grid (e.g. two tracks cut
// against the same master timing).
function sameTimeline(a, b) {
  if (Math.abs(a.length - b.length) > Math.max(2, a.length * 0.02)) return false;
  const n = Math.min(a.length, b.length);
  if (!n) return false;
  let match = 0;
  for (let i = 0; i < n; i++) {
    if (Math.abs(a[i].start - b[i].start) <= 50) match++;
  }
  return match >= n * 0.9;
}

// Nested grids: YouTube times an auto-translation off the original track's
// own events, so (almost) every translated cue starts exactly where an
// original cue starts, while either side may subdivide the other (the older
// two-row ASR format: one original cue ↔ two translated cues; the rolling
// one-row format: two original rows ↔ one translated cue). Windows between
// the start times both tracks share then hold exactly corresponding speech.
// Returns [linesA, linesB] on those windows, or null when the tracks don't
// share at least 90% of the smaller track's starts (independently timed
// human translations). 2026-11: bucketing by overlap (alignCues) repeated a
// translated cue under both original rows it spans.
function sharedStartWindows(a, b) {
  const TOL = 60;
  if (!a.length || !b.length) return null;
  const shared = [];
  let j = 0;
  for (const c of a) {
    while (j < b.length && b[j].start < c.start - TOL) j++;
    if (j < b.length && Math.abs(b[j].start - c.start) <= TOL) shared.push(c.start);
  }
  if (shared.length < 0.9 * Math.min(a.length, b.length)) return null;
  const firstStart = Math.min(a[0].start, b[0].start);
  if (shared[0] - firstStart > TOL) shared.unshift(firstStart);
  const outA = [], outB = [];
  let ia = 0, ib = 0;
  // Inner boundaries of a window's text (character offsets) — where each
  // later cue starts ({off, t}) and the row breaks inside a cue (cue.rowBreaks,
  // the two-row ASR format: {off, cue: its start, row: index}).
  const take = (list, i0, lim, parts) => {
    let i = i0, len = 0;
    const subs = [];
    while (i < list.length && list[i].start < lim) {
      const c = list[i];
      if (parts.length) { len += 1; subs.push({ off: len, t: c.start }); }
      (c.rowBreaks || []).forEach((rb, r) => subs.push({ off: len + rb, cue: c.start, row: r }));
      parts.push(c.text);
      len += c.text.length;
      i++;
    }
    return [i, subs];
  };
  // Pair them by time: a translated cue starting with an original cue
  // matches that cue's start; one starting inside an original cue matches
  // that cue's next unused row break (YouTube translates the two-row format
  // row by row). Returns equal-length offset lists, increasing on both sides.
  const pairSubs = (sa, sb, aStarts) => {
    const outA = [], outB = [], used = new Set();
    for (const q of sb) {
      let m = sa.find(x => x.t !== undefined && Math.abs(x.t - q.t) <= TOL);
      if (!m) {
        const host = aStarts.filter(t => t < q.t - TOL).pop();
        m = host === undefined ? null
          : sa.find(x => x.cue === host && !used.has(x));
      }
      if (!m || used.has(m)) continue;
      if (outA.length && (m.off <= outA[outA.length - 1] || q.off <= outB[outB.length - 1])) continue;
      used.add(m);
      outA.push(m.off);
      outB.push(q.off);
    }
    return [outA, outB];
  };
  for (let w = 0; w < shared.length; w++) {
    const lim = w + 1 < shared.length ? shared[w + 1] - TOL : Infinity;
    const ta = [], tb = [];
    let end = shared[w];
    for (let i = ia; i < a.length && a[i].start < lim; i++) end = Math.max(end, a[i].end);
    for (let i = ib; i < b.length && b[i].start < lim; i++) end = Math.max(end, b[i].end);
    let subsA, subsB;
    const aStarts = [];
    for (let i = ia; i < a.length && a[i].start < lim; i++) aStarts.push(a[i].start);
    [ia, subsA] = take(a, ia, lim, ta);
    [ib, subsB] = take(b, ib, lim, tb);
    [subsA, subsB] = pairSubs(subsA, subsB, aStarts);
    if (!ta.length && !tb.length) continue;
    if (w + 1 < shared.length) end = Math.min(end, shared[w + 1]);
    const start = shared[w];
    outA.push({ start, end, text: ta.join(" "), subs: subsA });
    outB.push({ start, end, text: tb.join(" "), subs: subsB });
  }
  return [outA, outB];
}

// Clause pieces for windows whose line A has no punctuation (older YouTube
// auto-captions) but whose translation does. Line B is cut at its clause
// marks (clausesOf, short pieces folded); line A, having nothing to cut on,
// is cut at the same character fraction, and for English the cut snaps up
// to 3 words to a natural break (before "but"/"which"/"and"…, never after
// "the"/"of"/"was"…). Each piece starts when its first word is spoken
// (opts.words: ASR word times, [{t, text}]), else at the same fraction of the
// window. Measured 2026-11 against punctuated ASR with its punctuation
// stripped (en → vi, video hGKLyaXYpTE): the A cut landed on a real clause
// boundary 61% of the time (84% within one word), vs 28% for the middle cut
// the lockstep pager makes; proportion alone 41%. With ASR word times a
// pause before a word (onset gap over ~300ms) adds to its score: 66%. Object pronouns
// ("love you ‖ same words") end clauses, so only subject ones block a cut. Windows whose B/A length
// ratio is more than 2× off the track's own ratio don't hold corresponding
// text (a translated cue spanning far more than its rows) and are left
// alone, as are windows that already have segs or fewer than two B clauses.
// Returns new [linesA, linesB] with `segs` shared by reference, the
// contract planJoint pages on.
const BREAK_BEFORE = new Set(("but and or so because which that who whom whose where when while if though " +
  "although unless until since whether then as like than what how why even").split(" "));
const NO_BREAK_AFTER = new Set(("the a an of to in on at for with from by about into over my your his her our " +
  "their its this these those is was are were be been being am have has had do does did will would can " +
  "could should may might must not no very more most i we they he she i'm you're we're they're " +
  "it's he's she's there's let's just really").split(" "));
// Auto-caption windows are short (one or two rows), so a lower fold limit
// than sentence windows use: 10 nearly doubled the windows that get pieces
// (95 → 182 on hGKLyaXYpTE) at the same accuracy.
const SEG_MIN_CLAUSE = 10;
const bareWord = (w) => w.toLowerCase().replace(/[^a-z']/g, "");
function clauseSegs(linesA, linesB, opts) {
  const words = (opts && opts.words) || null;
  const english = /^en\b/i.test((opts && opts.lang) || "");
  let totA = 0, totB = 0;
  const n = Math.min(linesA.length, linesB.length);
  for (let k = 0; k < n; k++) {
    if (linesA[k].text && linesB[k].text) { totA += linesA[k].text.length; totB += linesB[k].text.length; }
  }
  const ratio = totA ? totB / totA : 1;
  const outA = linesA.slice(), outB = linesB.slice();
  for (let k = 0; k < n; k++) {
    const a = linesA[k], b = linesB[k];
    if (a.segs || b.segs || !a.text || !b.text || Math.abs(a.start - b.start) > 50) continue;
    if (/[,;:.!?…]/.test(a.text)) continue;
    const r = (b.text.length / a.text.length) / ratio;
    if (r > 2 || r < 0.5) continue;
    const cb = clausesOf(b.text, 0, b.text.length, (opts && opts.minClause) || SEG_MIN_CLAUSE);
    if (cb.length < 2) continue;
    const aw = a.text.split(/\s+/).filter(Boolean);
    if (aw.length < 2) continue;
    const total = aw.join(" ").length;
    // Character offset where word i starts (in the space-joined text).
    const at = [0];
    for (let i = 1; i < aw.length; i++) at.push(at[i - 1] + aw[i - 1].length + 1);
    // Word onset times for this window, when the ASR word list lines up.
    let onsets = null;
    if (words) {
      const inWin = words.filter(w => w.t >= a.start && w.t < a.end);
      if (inWin.length === aw.length) onsets = inWin.map(w => w.t);
    }
    // Matching points: the windows' inner boundaries (sharedStartWindows
    // subs) when both lines have the same number. In the two-row ASR format
    // YouTube translates row by row, so its translated cue break sits where
    // the original's row break does ("…you belong" / "here because…" ↔
    // "…thuộc về" / "nơi này…"); estimating inside one row instead of the
    // whole window halves the room for drift.
    const pts = [[0, 0]];
    if (a.subs && b.subs && a.subs.length === b.subs.length) {
      for (let i = 0; i < a.subs.length; i++) pts.push([a.subs[i], b.subs[i]]);
    }
    pts.push([a.text.length, b.text.length]);
    // a.text and the space-joined words share offsets once whitespace is
    // collapsed; scale in case they don't.
    const aScale = total / a.text.length;
    const toA = (bPos) => {
      for (let i = 1; i < pts.length; i++) {
        const [a0, b0] = pts[i - 1], [a1, b1] = pts[i];
        if (bPos <= b1) return (a0 + (b1 > b0 ? (bPos - b0) / (b1 - b0) : 0) * (a1 - a0)) * aScale;
      }
      return total;
    };
    const cutsA = [], keepB = [0];
    for (let c = 1; c < cb.length; c++) {
      const target = toA(cb[c].s);
      let est = 1, bd = Infinity;
      for (let i = 1; i < aw.length; i++) {
        const d = Math.abs(at[i] - target);
        if (d < bd) { bd = d; est = i; }
      }
      let cut = est;
      // A clause break on a matched boundary: cut exactly at its partner.
      const pin = pts.find((q, i) => i > 0 && i < pts.length - 1 && Math.abs(q[1] - cb[c].s) <= 2);
      if (pin) {
        const pa = pin[0] * aScale;
        const k = at.findIndex((x, i) => i > 0 && Math.abs(x - pa) <= 2);
        if (k > 0) est = cut = k;
      }
      if (english && !(pin && cut === est && Math.abs(at[cut] - pin[0] * aScale) <= 2)) {
        let bs = -Infinity;
        for (let i = Math.max(1, est - 3); i <= Math.min(aw.length - 1, est + 3); i++) {
          let s = -Math.abs(i - est);
          if (BREAK_BEFORE.has(bareWord(aw[i]))) s += 1.6;
          if (NO_BREAK_AFTER.has(bareWord(aw[i - 1]))) s -= 1.6;
          // A pause before word i (onset gap beyond ~300ms) marks a break.
          if (onsets) s += Math.min(1.2, Math.max(0, (onsets[i] - onsets[i - 1] - 300) / 400));
          if (s > bs) { bs = s; cut = i; }
        }
      }
      // Cuts must advance; a B clause whose cut collides joins its neighbour.
      if (cut <= (cutsA[cutsA.length - 1] || 0) || cut >= aw.length) continue;
      cutsA.push(cut);
      keepB.push(c);
    }
    if (!cutsA.length) continue;
    const timeOf = (i) => onsets ? onsets[i]
      : Math.round(a.start + (at[i] / total) * (a.end - a.start));
    const segs = [];
    const aPts = [0, ...cutsA, aw.length];
    for (let p = 0; p < keepB.length; p++) {
      const bS = cb[keepB[p]].s;
      const bE = p + 1 < keepB.length ? cb[keepB[p + 1]].s : b.text.length;
      segs.push({
        start: p === 0 ? a.start : Math.max(a.start, Math.min(a.end - 1, timeOf(aPts[p]))),
        a: aw.slice(aPts[p], aPts[p + 1]).join(" "),
        b: b.text.slice(bS, bE).trim()
      });
    }
    if (segs.some((s, i) => !s.a || !s.b || (i && s.start < segs[i - 1].start))) continue;
    outA[k] = { ...a, segs };
    outB[k] = { ...b, segs };
  }
  return [outA, outB];
}

// For same-grid pairs, pair cue-for-cue by index — never by overlap, which
// can join neighbors. Translated text is placed sloppily against the audio
// (a cell often carries the tail of one sentence plus the head of the next),
// so merge consecutive cells into sentence-sized windows using line B's
// punctuation, capped so windows stay readable. Sentence-per-cue tracks
// (most manual ones) group into single cells and pass through unchanged.
// Each merged pair keeps its cell list in `segs` — a single array SHARED by
// reference between the A and B cue (yt-subs' planJoint pairing proof): cell
// k of A and cell k of B cover the same speech, so paging a too-long window
// at cell boundaries keeps original and translation matched in meaning, and
// each page can appear at its cell's real audio time. Consumers that don't
// page (pv/nf overlays) simply ignore the property.
// opts.maxChars caps line A's merged length (LinkedIn Learning: keep the
// original on one line of the player). When the cap stops a window before
// line B reaches a sentence end, the cut moves back to the last cell whose B
// text ends a clause (comma, semicolon, colon…), so both lines still end on
// the same clause instead of mid-thought. A single cell is never split.
const SENTENCE_END = /[.!?…。？！]\s*$/;
const CLAUSE_END = /[,;:，、；：—–)]\s*$/;
function groupSharedGrid(a, b, opts) {
  const maxChars = (opts && opts.maxChars) || Infinity;
  const outA = [], outB = [];
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n) {
    let j = i;
    let len = a[i].text.length;
    let capped = false;
    while (j < n - 1 && (j - i) < 5 &&
           !SENTENCE_END.test(b[j].text) &&
           (a[j + 1].start - a[i].start) < 15000) {
      const next = len + 1 + a[j + 1].text.length;
      if (next > maxChars) { capped = true; break; }
      len = next;
      j++;
    }
    if (capped && j > i && !CLAUSE_END.test(b[j].text)) {
      for (let k = j - 1; k >= i; k--) {
        if (CLAUSE_END.test(b[k].text)) { j = k; break; }
      }
    }
    const segs = [];
    for (let k = i; k <= j; k++) segs.push({ start: a[k].start, a: a[k].text, b: b[k].text });
    outA.push({ start: a[i].start, end: a[j].end, text: segs.map(s => s.a).join(" "), segs });
    outB.push({ start: a[i].start, end: a[j].end, text: segs.map(s => s.b).join(" "), segs });
    i = j + 1;
  }
  return [outA, outB];
}

// Re-bucket `other`'s text onto `base`'s cue windows so both lines always
// switch at the same instant. A cue lands in every window it substantially
// covers (a coarse translation of two base lines stays visible through
// both), with slight timing skew filtered out by the half-duration
// threshold; a cue that clears the bar nowhere falls back to its
// best-overlap window.
function alignCues(base, other) {
  const texts = base.map(() => []);
  let j = 0;
  for (const oc of other) {
    while (j < base.length && base[j].end <= oc.start) j++;
    const ocDur = oc.end - oc.start;
    let best = -1, bestOverlap = 0, placed = false;
    for (let k = j; k < base.length && base[k].start < oc.end; k++) {
      const overlap = Math.min(base[k].end, oc.end) - Math.max(base[k].start, oc.start);
      if (overlap <= 0) continue;
      if (overlap > bestOverlap) { bestOverlap = overlap; best = k; }
      if (overlap >= 0.5 * Math.min(base[k].end - base[k].start, ocDur)) {
        texts[k].push(oc.text);
        placed = true;
      }
    }
    if (!placed && best >= 0) texts[best].push(oc.text);
  }
  return base.map((c, i) => ({ start: c.start, end: c.end, text: texts[i].join(" ") }));
}

// Synchronize two independently-authored tracks. Most cues correspond 1:1
// across languages, just with slightly different in/out times; some exist in
// only one language (SDH sound effects, forced lines). Strategy:
//
//  1. Match cues across tracks by MUTUAL best overlap — a[i] and b[j] pair up
//     only if each is the other's best match. This is what prevents the
//     neighbor-mixing mismatch: a slightly-skewed cue still best-matches its
//     true partner, never a neighbor.
//  2. A matched pair becomes one shared window (the union of both cues'
//     windows) — both lines appear and disappear together.
//  3. Unmatched cues display alone over their own window, the other line
//     staying blank (or, when they fall inside a pair's window, alongside it).
//  4. Paint the resulting (possibly overlapping) events onto a flat,
//     non-overlapping segment timeline, preferring the latest-started text
//     per line, merging identical adjacent segments.
//
// Handles the coarser-track case too: when one Vietnamese cue spans two
// English cues, English switches mid-way while Vietnamese stays up.
function pairSynced(a, b) {
  if (!a.length || !b.length) {
    const blank = (cues) => cues.map(c => ({ start: c.start, end: c.end, text: "" }));
    return a.length ? [a, blank(a)] : [blank(b), b];
  }
  // Mutual best-overlap matching (single sweep; both lists are sorted).
  const bestForA = new Array(a.length).fill(-1), bestOvA = new Array(a.length).fill(0);
  const bestForB = new Array(b.length).fill(-1), bestOvB = new Array(b.length).fill(0);
  let lo = 0;
  for (let i = 0; i < a.length; i++) {
    while (lo < b.length && b[lo].end <= a[i].start) lo++;
    for (let j = lo; j < b.length && b[j].start < a[i].end; j++) {
      const ov = Math.min(a[i].end, b[j].end) - Math.max(a[i].start, b[j].start);
      if (ov > bestOvA[i]) { bestOvA[i] = ov; bestForA[i] = j; }
      if (ov > bestOvB[j]) { bestOvB[j] = ov; bestForB[j] = i; }
    }
  }
  const events = []; // { start, end, ta, tb }
  const pairedB = new Set();
  for (let i = 0; i < a.length; i++) {
    const j = bestForA[i];
    const mutual = j >= 0 && bestForB[j] === i &&
      bestOvA[i] >= 0.4 * Math.min(a[i].end - a[i].start, b[j].end - b[j].start);
    if (mutual) {
      pairedB.add(j);
      events.push({
        start: Math.min(a[i].start, b[j].start),
        end: Math.max(a[i].end, b[j].end),
        ta: a[i].text, tb: b[j].text
      });
    } else {
      events.push({ start: a[i].start, end: a[i].end, ta: a[i].text, tb: "" });
    }
  }
  for (let j = 0; j < b.length; j++) {
    if (!pairedB.has(j)) events.push({ start: b[j].start, end: b[j].end, ta: "", tb: b[j].text });
  }
  events.sort((x, y) => x.start - y.start);

  // Paint events onto non-overlapping segments.
  const bounds = [...new Set(events.flatMap(e => [e.start, e.end]))].sort((x, y) => x - y);
  const outA = [], outB = [];
  let first = 0;
  for (let k = 0; k + 1 < bounds.length; k++) {
    const s = bounds[k], e = bounds[k + 1];
    while (first < events.length && events[first].end <= s) first++;
    let ta = "", tb = "", taS = -Infinity, tbS = -Infinity;
    for (let q = first; q < events.length && events[q].start < e; q++) {
      const ev = events[q];
      if (ev.end <= s) continue;
      if (ev.ta && ev.start > taS) { ta = ev.ta; taS = ev.start; }
      if (ev.tb && ev.start > tbS) { tb = ev.tb; tbS = ev.start; }
    }
    if (!ta && !tb) continue;
    const la = outA[outA.length - 1];
    if (la && la.end === s && la.text === ta && outB[outB.length - 1].text === tb) {
      la.end = e;
      outB[outB.length - 1].end = e;
    } else {
      outA.push({ start: s, end: e, text: ta });
      outB.push({ start: s, end: e, text: tb });
    }
  }
  return [outA, outB];
}

// ---------- sentence-level pairing (LinkedIn Learning) ----------
//
// Some translated tracks share the original's cue grid but spread each
// sentence's text over the cells on their own terms: a cell's translation can
// begin a sentence the original only starts in the next cell (measured on
// LinkedIn Learning, 2026-11: "We're gonna share what we know and what we
// believe we know." showed under the tail "chúng tôi tin rằng chúng ta
// biết."). No grouping of whole cells can fix that, so pairSentences ignores
// the cell boundaries for meaning: it joins each track into one text stream,
// splits both into sentences, aligns the sentence lists (a Gale–Church-style
// DP on length ratio plus each sentence's time position — both tracks are
// timed, which anchors the alignment), and shows each aligned group with
// times interpolated from line A's cells. A group longer than opts.maxChars is
// paged at line A's clause punctuation (else a word boundary) and line B is
// cut at the proportional point, snapped to its own nearest clause break.

const SENT_RE = /[.!?…。？！]+["'”’)\]]*(?=\s|$)/g;
const CLAUSE_RE = /[,;:，、；：—–]\s/g;

// Cells → { text, spans: [{s, e, start, end}] } with single spaces between.
function streamOf(cells) {
  let text = "";
  const spans = [];
  for (const c of cells) {
    const t = c.text.replace(/\s+/g, " ").trim();
    if (!t) continue;
    if (text) text += " ";
    spans.push({ s: text.length, e: text.length + t.length, start: c.start, end: c.end });
    text += t;
  }
  return { text, spans };
}

// Media time (ms) at a character position, interpolated inside its cell.
function timeAt(st, pos) {
  const sp = st.spans;
  if (!sp.length) return 0;
  let lo = 0, hi = sp.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (sp[mid].s <= pos) lo = mid; else hi = mid - 1;
  }
  const c = sp[lo];
  if (pos >= c.e) return lo + 1 < sp.length ? sp[lo + 1].start : c.end;
  if (pos <= c.s) return c.start;
  return c.start + (pos - c.s) / (c.e - c.s) * (c.end - c.start);
}

function sentencesOf(text) {
  const out = [];
  let s = 0, m;
  SENT_RE.lastIndex = 0;
  while ((m = SENT_RE.exec(text))) {
    const e = m.index + m[0].length;
    if (text.slice(s, e).trim()) out.push({ s, e });
    s = e;
    while (s < text.length && text[s] === " ") s++;
  }
  if (text.slice(s).trim()) out.push({ s, e: text.length });
  return out;
}

// Align sentence lists. Moves: 1-1, 1-2, 2-1, 2-2, 1-0, 0-1. Cost: length
// ratio against the global ratio + start-time distance + a move penalty.
//
// Only states near the diagonal in TIME are visited: a sentence may not be
// passed while one on the other side that started ALIGN_BAND_MS earlier is
// still waiting. The full table was quadratic — a 6.4h video (4900 x 2400
// sentences) froze the tab for 11s (2026-12). A path always exists: taking
// sentences one-sided in time order never leaves the band.
const ALIGN_BAND_MS = 60000;
function alignSentences(sa, sb, stA, stB) {
  const n = sa.length, m = sb.length;
  const len = (x) => x.e - x.s;
  const totA = sa.reduce((t, x) => t + len(x), 0) || 1;
  const totB = sb.reduce((t, x) => t + len(x), 0) || 1;
  const r = totB / totA;
  const tA = sa.map(x => timeAt(stA, x.s));
  const tB = sb.map(x => timeAt(stB, x.s));
  const MOVES = [[1, 1, 0], [1, 2, 0.5], [2, 1, 0.5], [2, 2, 1.2], [1, 0, 3], [0, 1, 3]];
  const INF = 1e18;
  // Row i covers j in [lo[i], hi[i]], stored from off[i].
  const lo = new Int32Array(n + 1), hi = new Int32Array(n + 1), off = new Int32Array(n + 1);
  let size = 0;
  for (let i = 0, l = 0, h = 0; i <= n; i++) {
    while (i > 0 && l < m && tB[l] < tA[i - 1] - ALIGN_BAND_MS) l++;
    if (i === n) h = m;
    else while (h < m && tB[h] <= tA[i] + ALIGN_BAND_MS) h++;
    lo[i] = l; hi[i] = Math.max(l, h); off[i] = size;
    size += hi[i] - l + 1;
  }
  const at = (i, j) => (j < lo[i] || j > hi[i] ? -1 : off[i] + j - lo[i]);
  const cost = new Float64Array(size).fill(INF);
  const back = new Int8Array(size).fill(-1);
  cost[0] = 0;
  for (let i = 0; i <= n; i++) {
    for (let j = lo[i]; j <= hi[i]; j++) {
      const here = cost[at(i, j)];
      if (here >= INF) continue;
      for (let k = 0; k < MOVES.length; k++) {
        const [da, db, pen] = MOVES[k];
        const i2 = i + da, j2 = j + db;
        if (i2 > n || j2 > m) continue;
        const to = at(i2, j2);
        if (to < 0) continue;
        let la = 0, lb = 0;
        for (let x = i; x < i2; x++) la += len(sa[x]);
        for (let y = j; y < j2; y++) lb += len(sb[y]);
        let c = pen;
        if (da && db) {
          c += Math.abs(Math.log((lb + 10) / ((la + 10) * r)));
          c += Math.min(3, Math.abs(tA[i] - tB[j]) / 4000);
        }
        const tot = here + c;
        if (tot < cost[to]) { cost[to] = tot; back[to] = k; }
      }
    }
  }
  const groups = [];
  let i = n, j = m;
  while (i > 0 || j > 0) {
    const k = back[at(i, j)];
    if (k < 0) break;
    const [da, db] = MOVES[k];
    groups.push({ a: [i - da, i], b: [j - db, j] });
    i -= da; j -= db;
  }
  return groups.reverse();
}

// Cut points (absolute positions) paging [s, e) of `text` into the fewest
// pieces of at most ~maxChars, balanced in length: each cut aims at an equal
// share and snaps to a nearby clause break, else a space.
function pageCuts(text, s, e, maxChars) {
  const L = e - s;
  if (L <= maxChars) return [];
  const pieces = Math.ceil(L / maxChars);
  const cuts = [];
  let prev = s;
  for (let k = 1; k < pieces; k++) {
    const target = s + L * k / pieces;
    const cut = snapCut(text, prev + 1, e - 1, target, L / pieces * 0.3);
    if (cut <= prev || cut >= e) continue;
    cuts.push(cut);
    prev = cut;
  }
  return cuts;
}

// Position in [s, e) nearest `target`, preferring a clause break within
// `tol` characters, else the nearest space within it (or the raw position
// for scripts written without spaces). Positions are character indexes, so
// the target is rounded first.
function snapCut(text, s, e, target, tol) {
  target = Math.max(s, Math.min(e, Math.round(target)));
  if (tol == null) tol = Math.max(6, (e - s) * 0.2);
  let best = -1, bestD = Infinity;
  CLAUSE_RE.lastIndex = s;
  let m;
  while ((m = CLAUSE_RE.exec(text)) && m.index < e) {
    const p = m.index + 1, d = Math.abs(p - target);
    if (d <= tol && d < bestD) { best = p; bestD = d; }
  }
  if (best >= 0) return best;
  for (let d = 0; d <= tol; d++) {
    if (target - d > s && text[target - d] === " ") return target - d;
    if (target + d < e && text[target + d] === " ") return target + d;
  }
  return target;
}

// Clause spans of [s, e) in `text`: cut after each clause mark and after each
// inner sentence end, same {s, e} shape as sentencesOf.
function clausesOf(text, s, e, minWeight) {
  const minW = minWeight || MIN_CLAUSE;
  const cuts = new Set();
  for (const re of [CLAUSE_RE, SENT_RE]) {
    re.lastIndex = s;
    let m;
    while ((m = re.exec(text)) && m.index < e) {
      const p = re === CLAUSE_RE ? m.index + 1 : m.index + m[0].length;
      if (p > s && p < e) cuts.add(p);
    }
  }
  const out = [];
  let p = s;
  for (const c of [...[...cuts].sort((x, y) => x - y), e]) {
    let q = p;
    while (q < c && text[q] === " ") q++;
    if (text.slice(q, c).trim()) out.push({ s: q, e: c });
    p = c;
  }
  // Short clauses ("Hey,", "I guess,", "right?") are the ones translators
  // move around, and length can't tell where they went: fold each into the
  // following clause (the last one into the previous).
  for (let k = 0; k < out.length && out.length > 1;) {
    if (clauseWeight(text, out[k]) >= minW) { k++; continue; }
    if (k + 1 < out.length) { out[k + 1].s = out[k].s; out.splice(k, 1); }
    else { out[k - 1].e = out[k].e; out.splice(k, 1); }
  }
  return out;
}
const MIN_CLAUSE = 16;
// Character count with CJK/kana/hangul counted ~2.5×, so dense scripts get a
// comparable threshold.
function clauseWeight(text, c) {
  const t = text.slice(c.s, c.e);
  const dense = (t.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/g) || []).length;
  return t.length + dense * 1.5;
}

function pairSentences(cuesA, cuesB, opts) {
  const maxChars = (opts && opts.maxChars) || Infinity;
  const stA = streamOf(clipCues(cuesA)), stB = streamOf(clipCues(cuesB));
  const sa = sentencesOf(stA.text), sb = sentencesOf(stB.text);
  const groups = alignSentences(sa, sb, stA, stB);
  const outA = [], outB = [];
  const sub = (st, s, e) => st.text.slice(s, e).trim();
  for (let g = 0; g < groups.length; g++) {
    const G = groups[g];
    const hasA = G.a[1] > G.a[0], hasB = G.b[1] > G.b[0];
    const bS = hasB ? sb[G.b[0]].s : 0, bE = hasB ? sb[G.b[1] - 1].e : 0;
    if (!hasA) {
      // A translation sentence with no original: keep it with the previous
      // window rather than drop it.
      if (outB.length) outB[outB.length - 1].text += " " + sub(stB, bS, bE);
      continue;
    }
    const aS = sa[G.a[0]].s, aE = sa[G.a[1] - 1].e;
    const aCuts = pageCuts(stA.text, aS, aE, maxChars);
    const bCuts = hasB ? aCuts.map(c => snapCut(stB.text, bS, bE,
      bS + (c - aS) / (aE - aS) * (bE - bS))) : [];
    const aPts = [aS, ...aCuts, aE], bPts = [bS, ...bCuts, bE];
    // opts.segs (YouTube's one-row pager): give each window clause-level
    // pieces shared by reference between the A and B cue, the same contract
    // groupSharedGrid's segs follow (planJoint grows pages from them while
    // both lines fit). Both lines are cut into clauses (clause marks and
    // inner sentence ends) and the clause lists are aligned with the same DP
    // as sentences, so a clause can only pair with its counterpart — or two
    // with one — never drift: guessing line B's cut by length snapped
    // "When Thucydides sat down to write," onto "Khi Thucydides ngồi xuống
    // viết, ông nói:" and shifted every later piece (2026-11).
    const segsFor = (s0, e0, t0, t1) => {
      const ca = clausesOf(stA.text, s0, e0);
      if (!ca.length) return [];
      const cb = hasB ? clausesOf(stB.text, t0, t1) : [];
      const whole = () => [{ start: timeAt(stA, s0), a: sub(stA, s0, e0), b: hasB ? sub(stB, t0, t1) : "" }];
      if (ca.length === 1 || cb.length < 2) return whole();
      // Pieces with only one side join their neighbour: a line-A piece over
      // an empty line B (or the reverse) is exactly the drift this avoids.
      const groups = [];
      for (const g of alignSentences(ca, cb, stA, stB)) {
        const last = groups[groups.length - 1];
        if (last && (g.a[0] === g.a[1] || g.b[0] === g.b[1] || last.pend)) {
          last.a[1] = g.a[1]; last.b[1] = g.b[1];
          // Still one-sided after the join (several extra pieces in a row):
          // keep joining, or the cut below would index an empty side.
          last.pend = last.a[0] === last.a[1] || last.b[0] === last.b[1];
        } else {
          groups.push({ a: g.a.slice(), b: g.b.slice(), pend: g.a[0] === g.a[1] || g.b[0] === g.b[1] });
        }
      }
      if (groups.length < 2) return whole();
      return groups.map((g, k) => {
        const pa = k ? ca[g.a[0]].s : s0, ea = k + 1 < groups.length ? ca[g.a[1] - 1].e : e0;
        const pb = k ? cb[g.b[0]].s : t0, eb = k + 1 < groups.length ? cb[g.b[1] - 1].e : t1;
        return { start: timeAt(stA, pa), a: sub(stA, pa, ea), b: sub(stB, pb, eb) };
      });
    };
    for (let k = 0; k + 1 < aPts.length; k++) {
      const start = timeAt(stA, aPts[k]);
      let end = timeAt(stA, aPts[k + 1]);
      if (end <= start) end = start + 300;
      const text = sub(stA, aPts[k], aPts[k + 1]);
      if (!text) continue;
      const bLo = Math.min(bPts[k], bPts[k + 1]), bHi = Math.max(bPts[k], bPts[k + 1]);
      const ca = { start, end, text };
      const cb = { start, end, text: hasB ? sub(stB, bLo, bHi) : "" };
      if (opts && opts.segs) { const segs = segsFor(aPts[k], aPts[k + 1], bLo, bHi); if (segs.length) segs[0].start = start; ca.segs = cb.segs = segs; }
      outA.push(ca);
      outB.push(cb);
    }
  }
  // Interpolated window edges can overlap by a few ms; keep them sequential.
  for (let k = 0; k + 1 < outA.length; k++) {
    if (outA[k].end > outA[k + 1].start) outA[k].end = outB[k].end = outA[k + 1].start;
  }
  return [outA, outB];
}

// True when a track has real sentence punctuation (auto-captions often have
// none — one giant "sentence" would defeat the alignment).
function hasSentences(cues) {
  const st = streamOf(cues);
  return sentencesOf(st.text).length >= Math.max(2, cues.length / 8);
}

// Pair two cue lists for display. Same grid (line B derived from line A, e.g.
// a translation reusing A's exact timing): pair by index and merge into
// sentence windows. Independent tracks: synchronize via mutual best-overlap
// matching (pairSynced). opts.sentences pairs by aligned sentences instead
// (pairSentences — used for LinkedIn Learning) whenever both tracks carry
// sentence punctuation. opts.group === false keeps same-grid pairs cue-for-
// cue; opts.maxChars keeps the sentence grouping but caps line A's length
// (see groupSharedGrid). LinkedIn Learning's cues are ~10-word chunks that
// often stop mid-sentence: unbounded merging wrapped the top line onto two
// lines, while no merging at all left the translation out of step with the
// original (its text is spread across the cells loosely).
function pairCueLists(cuesA, cuesB, opts) {
  const clippedA = clipCues(cuesA), clippedB = clipCues(cuesB);
  if (opts && opts.sentences && hasSentences(clippedA) && hasSentences(clippedB)) {
    return pairSentences(cuesA, cuesB, opts);
  }
  if (sameTimeline(clippedA, clippedB)) {
    if (opts && opts.group === false) {
      const n = Math.min(clippedA.length, clippedB.length);
      return [clippedA.slice(0, n),
              clippedA.slice(0, n).map((c, i) => ({ start: c.start, end: c.end, text: clippedB[i].text }))];
    }
    return groupSharedGrid(clippedA, clippedB, opts);
  }
  return pairSynced(clippedA, clippedB);
}

// Index of the last cue whose start is <= tMs (-1 if none). Subtitle tracks
// often have overlapping cues; the most recently *started* cue wins.
function seekIndex(cues, tMs) {
  let lo = 0, hi = cues.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cues[mid].start <= tMs) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

// Advance a per-line cursor {cues, idx} to tMs and return the live cue object
// (null when between cues) — yt-subs' paging needs the whole cue for `segs`.
function cueFor(st, tMs, jumped) {
  const cues = st.cues;
  if (jumped) st.idx = seekIndex(cues, tMs);
  else while (st.idx + 1 < cues.length && cues[st.idx + 1].start <= tMs) st.idx++;
  const c = st.idx >= 0 ? cues[st.idx] : null;
  return c && tMs < c.end ? c : null;
}

function cueTextFor(st, tMs, jumped) {
  const c = cueFor(st, tMs, jumped);
  return c ? c.text : "";
}

globalThis.HawkBL = globalThis.HawkBL || {};
globalThis.HawkBL.align = {
  clipCues, translationCutoff, sameTimeline, sharedStartWindows, clauseSegs, groupSharedGrid, alignCues, pairCueLists, pairSentences, hasSentences,
  seekIndex, cueFor, cueTextFor
};

})();
