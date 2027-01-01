// Exercises core/dictation.js's answer checking by EXTRACTING the real
// functions from the source file (so this test cannot drift from the shipped
// code): caption cleanup, word tokenization (Intl.Segmenter and the regex
// fallback), the word-level LCS diff + score, and the spoken-word cut timing.
// Run from the repo root:  gjs test/dictation-diff.test.js
const GLib = imports.gi.GLib;
const CANDIDATES = [
  "src/core/dictation.js",
  "../src/core/dictation.js",
];
let src = null, SRC = null;
for (const c of CANDIDATES) {
  if (!GLib.file_test(c, GLib.FileTest.EXISTS)) continue;
  const [, bytes] = GLib.file_get_contents(c);
  src = new TextDecoder().decode(bytes); SRC = c; break;
}
if (src === null) throw new Error("cannot find dictation.js; run from the repo root");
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
  const m = new RegExp("^const " + name + " = (.+?);$", "m").exec(src);
  if (!m) throw new Error("const not found: " + name);
  return "const " + name + " = " + m[1] + ";";
}

const harness = `
  ${extractConst("segmenters")}
  ${extractConst("WORD_RE")}
  ${extractFn("cleanText")}
  ${extractFn("wordSegmenter")}
  ${extractFn("tokenize")}
  ${extractFn("diffWords")}
  ${extractFn("pickBlanks")}
  ${extractFn("gradeBlanks")}
  ${extractFn("pickHints")}
  ${["WORD_LEAD_MS", "WORD_GAP_MS", "WORD_MIN_MS", "WORD_TAIL_MS", "WORD_MAX_TAIL_MS"]
      .map(n => "const " + n + " = " + new RegExp("^const " + n + " = ([^;]+);", "m").exec(src)[1] + ";").join("\n")}
  ${extractFn("wordTokens")}
  ${extractFn("lowerBound")}
  ${extractFn("spokenWindow")}
  ${["MERGE_MIN_WORDS", "MERGE_MAX_WORDS", "MERGE_MAX_MS", "MERGE_GAP_MS"]
      .map(n => "const " + n + " = " + new RegExp("^const " + n + " = ([^;]+);", "m").exec(src)[1] + ";").join("\n")}
  ${extractConst("SENTENCE_END_RE")}
  ${extractFn("mergeLines")}
  return { cleanText, tokenize, diffWords, pickBlanks, gradeBlanks, pickHints, wordTokens, spokenWindow, mergeLines };
`;
const { cleanText, tokenize, diffWords, pickBlanks, gradeBlanks, pickHints, wordTokens, spokenWindow, mergeLines } = new Function(harness)();

let pass = 0, fail = 0;
function eq(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; return; }
  fail++;
  print("FAIL " + name + "\n  got:  " + g + "\n  want: " + w);
}
const words = (s, lang, noSeg) => tokenize(s, lang, noSeg).map(t => t.w);
const check = (ref, hyp, lang) => diffWords(tokenize(ref, lang), tokenize(hyp, lang));
const opsOf = (d) => d.ops.map(o =>
  o.op === "equal" ? o.ref.w :
  o.op === "wrong" ? o.ref.w + "→" + o.hyp.w :
  o.op === "missing" ? "-" + o.ref.w : "+" + o.hyp.w);

// ---- cleanText ----
eq("sound tags", cleanText("[Music] Hello (laughs) there ♪"), "Hello there");
eq("speaker label", cleanText("JOHN: Where are you?"), "Where are you?");
eq("dashed speaker label", cleanText("- MARY SMITH: over here"), "over here");
eq("multi-line labels", cleanText("ANA: hi\nBEN: hey"), "hi hey");
eq("mixed case is not a label", cleanText("Note: this stays"), "Note: this stays");
eq("curly apostrophe", cleanText("don’t"), "don't");
eq("NFKC full-width", cleanText("Ｈｉ"), "Hi");

// ---- tokenize ----
eq("punctuation dropped", words("Well, it's 3.5 km — right?!", "en"), ["Well", "it's", "3.5", "km", "right"]);
eq("fallback regex", words("Well, it's fine — right?", "en", true), ["Well", "it's", "fine", "right"]);
eq("CJK via Segmenter", words("私は学生です。", "ja").length > 1, true);
eq("keys ignore case + apostrophes", tokenize("Don't", "en")[0].k, tokenize("dont", "en")[0].k);
eq("keys keep accents", tokenize("café", "fr")[0].k === tokenize("cafe", "fr")[0].k, false);
eq("tag-only cue is empty", tokenize("[Music]", "en").length, 0);

// ---- diffWords ----
let d = check("I don't know what you mean.", "i dont know what you mean");
eq("exact (case/punct/apostrophe)", [d.correct, d.total, d.score], [6, 6, 1]);
eq("exact ops", opsOf(d), ["I", "don't", "know", "what", "you", "mean"]);

d = check("I don't know what you mean", "I know what you mean");
eq("missing word", opsOf(d), ["I", "-don't", "know", "what", "you", "mean"]);
eq("missing score", [d.correct, d.total], [5, 6]);

d = check("see you later", "see you much later");
eq("extra word", opsOf(d), ["see", "you", "+much", "later"]);
eq("extra lowers score", d.score, 3 / 4);

d = check("she sells sea shells", "she sells see shells");
eq("substitution", opsOf(d), ["she", "sells", "sea→see", "shells"]);

d = check("one two three", "");
eq("empty answer", [d.correct, d.score, opsOf(d)], [0, 0, ["-one", "-two", "-three"]]);

d = check("a b", "a b a b");
eq("typing twice is not 100%", d.score, 0.5);

d = check("私は学生です", "私は学生です", "ja");
eq("CJK exact", d.score, 1);
d = check("私は学生です", "私は先生です", "ja");
eq("CJK substitution caught", d.score < 1 && d.ops.some(o => o.op === "wrong"), true);

// ---- pickBlanks (fill-in mode) ----
eq("no given ratio = type all", pickBlanks(5, 0, 42), [0, 1, 2, 3, 4]);
eq("one word is always a blank", pickBlanks(1, 0.5, 42), [0]);
eq("half given, 6 words -> 3 blanks", pickBlanks(6, 0.5, 42).length, 3);
eq("half given, 5 words -> 3 blanks", pickBlanks(5, 0.5, 42).length, 3);
eq("2 words -> 1 blank", pickBlanks(2, 0.5, 7).length, 1);
eq("deterministic per seed", pickBlanks(6, 0.5, 1234), pickBlanks(6, 0.5, 1234));
let varied = false;
for (let seed = 1; seed < 40 && !varied; seed++) {
  varied = JSON.stringify(pickBlanks(6, 0.5, seed)) !== JSON.stringify(pickBlanks(6, 0.5, 1));
}
eq("seed changes the blanks", varied, true);
let sane = true;
for (let seed = 0; seed < 200; seed++) {
  const b = pickBlanks(6, 0.5, seed * 977);
  if (new Set(b).size !== b.length || b.some((i, k) => i < 0 || i > 5 || (k && b[k - 1] >= i))) sane = false;
}
eq("blanks unique, in range, sorted", sane, true);

// fill-in grading: only the blanks are compared
{
  const ref = tokenize("so you know I want to", "en");
  const blanks = [1, 4];
  const d = diffWords(blanks.map(i => ref[i]), tokenize("you went", "en"));
  eq("fill-in grading", opsOf(d), ["you", "want→went"]);
  eq("fill-in score", d.score, 0.5);
}

// ---- gradeBlanks (inline blanks, slot by slot) ----
{
  const ref = tokenize("I was a government major", "en");
  const targets = [1, 2, 3].map(i => ref[i]);
  let g = gradeBlanks(targets, ["Was", "a", "goverment"], "en");
  eq("slot grading", opsOf(g), ["was", "a", "government→goverment"]);
  eq("slot score", [g.correct, g.total], [2, 3]);
  g = gradeBlanks(targets, ["", "a", "government"], "en");
  eq("empty blank is missing, no shift", opsOf(g), ["-was", "a", "government"]);
  g = gradeBlanks(targets, ["was.", " A ", "government!"], "en");
  eq("punctuation/case/space ignored", g.score, 1);
  g = gradeBlanks(targets, ["was a", "", ""], "en");
  eq("two words in one blank is wrong", opsOf(g)[0], "was→was a");
  g = gradeBlanks([tokenize("don't", "en")[0]], ["dont"], "en");
  eq("apostrophe-insensitive", g.score, 1);
}

// ---- pickHints (Intermediate first-letter clues) ----
{
  const hintWords = (text, seed) => { const r = tokenize(text, "en"); return pickHints(r, 0.25, seed).map(i => r[i].w); };
  eq("quarter cap, longest first", hintWords("I think we should leave before it gets dark", 5), ["should", "before"]);
  eq("easy words: no forced hints", hintWords("I am so glad to see you", 5), []);
  eq("only 5+ letter words qualify", hintWords("we are going to the big zoo now", 5), ["going"]);
  eq("too short for a hint (n < 4)", hintWords("understand everything here", 5), []);
  eq("same seed, same hints", hintWords("people always remember stories about their childhood", 9),
     hintWords("people always remember stories about their childhood", 9));
  eq("no hintRatio: none", pickHints(tokenize("absolutely wonderful", "en"), 0, 1), []);
}

// ---- spokenWindow (cut at the spoken words) ----
{
  // YouTube auto-caption shape: one event per line, a time per word.
  const W = (pairs) => pairs.map(([t, text]) => ({ t, text }));
  const words = W([
    [3080, ">> You"], [3280, "understand"], [3920, "English"], [4400, "when"], [4520, "you"], [4640, "watch"],
    [4920, "videos,"], [5720, "you"], [5840, "know"], [6120, "hundreds"], [6680, "of"], [6840, "words,"],
    [13000, "you"], [13100, "understand"], [13900, "later"],
  ]);
  const toks = wordTokens(words, "en");
  const win = (text, start, end) => spokenWindow(toks, tokenize(text, "en"), { start, end, text });
  eq("exact asr cue: lead before word 1, stop before next line", win(">> You understand English when you watch", 3080, 4920), { start: 2980, end: 4880 });
  eq("approximate window still finds the words", win("videos, you know hundreds", 5400, 7000), { start: 4820, end: 6640 });
  eq("pause after the line: no long silence", win("of words,", 6680, 9000), { start: 6580, end: 8040 });
  eq("repeat elsewhere: nearest to the cue wins", win("you understand", 12900, 13900), { start: 12900, end: 13860 });
  eq("fast next word: last word keeps a minimum", win("you", 4520, 4600), { start: 4420, end: 4640 });
  eq("track's last word gets a fixed tail", win("later", 13900, 15000), { start: 13800, end: 14600 });
  eq("words not found: fall back", win("something else entirely", 3000, 5000), null);
  eq("no word times: fall back", spokenWindow(null, tokenize("you watch", "en"), { start: 0, end: 1 }), null);
}

eq("long line: blanks capped, rest given", pickBlanks(15, 0.5, 42, 3).length, 3);
eq("cap above the ratio's blanks changes nothing", pickBlanks(6, 0.5, 42, 3), pickBlanks(6, 0.5, 42));
eq("cap with no given ratio", pickBlanks(20, 0, 42, 12).length, 12);
eq("cap not reached: type all", pickBlanks(12, 0, 42, 12).length, 12);

// ---- mergeLines (passages) ----
{
  const mk = (rows) => rows.map(([start, end, text]) => ({ start, end, text }));
  const shape = (cues) => mergeLines(cues, "en").map(c => [c.start, c.end, c.text.replace(/\n/g, " | "), c.from, c.parts.length]);
  eq("short lines join up to a full sentence", shape(mk([
    [0, 1000, "Yes."], [1100, 2500, "I think we should"], [2600, 4000, "leave before it gets dark."],
    [4200, 5000, "Okay."], [5100, 7000, "Let me get my coat and my keys first."]
  ])), [
    [0, 4000, "Yes. | I think we should | leave before it gets dark.", 0, 3],
    [4200, 7000, "Okay. | Let me get my coat and my keys first.", 3, 2]
  ]);
  eq("a long sentence stays alone", shape(mk([
    [0, 3000, "This line already has more than eight words in it."], [3100, 4000, "Right."]
  ])), [[0, 3000, "This line already has more than eight words in it.", 0, 1], [3100, 4000, "Right.", 1, 1]]);
  eq("enough words but mid-sentence: runs on to the sentence end", shape(mk([
    [0, 3000, "one two three four five six seven eight nine"], [3100, 4000, "ten eleven."], [4100, 5000, "Next."]
  ])), [[0, 4000, "one two three four five six seven eight nine | ten eleven.", 0, 2], [4100, 5000, "Next.", 2, 1]]);
  eq("never across a long pause", shape(mk([[0, 1000, "Hello."], [2600, 3600, "Anyone there?"]])),
    [[0, 1000, "Hello.", 0, 1], [2600, 3600, "Anyone there?", 1, 1]]);
  eq("a sound-only line ends the passage and stays on its own", shape(mk([
    [0, 1000, "Wait."], [1100, 2000, "[Music]"], [2100, 3000, "Go on."]
  ])), [[0, 1000, "Wait.", 0, 1], [1100, 2000, "[Music]", 1, 1], [2100, 3000, "Go on.", 2, 1]]);
  eq("duration cap", shape(mk([[0, 7000, "one two three"], [7100, 13000, "four five six."]])),
    [[0, 7000, "one two three", 0, 1], [7100, 13000, "four five six.", 1, 1]]);
  {
    const twelve = "a b c d e f g h i j k l";
    eq("word cap", shape(mk([[0, 2000, twelve], [2100, 4000, twelve], [4100, 6000, "m n."]])),
      [[0, 4000, twelve + " | " + twelve, 0, 2], [4100, 6000, "m n.", 2, 1]]);
  }
  eq("no punctuation in the track: stops at the word count", shape(mk([
    [0, 1000, "so today we are"], [1000, 2000, "going to look at"], [2000, 3000, "something new and"], [3000, 4000, "rather interesting"]
  ])), [[0, 2000, "so today we are | going to look at", 0, 2], [2000, 4000, "something new and | rather interesting", 2, 2]]);
  eq("speaker labels still stripped per line", tokenize(mergeLines(mk([[0, 1000, "JOHN: Hi."], [1100, 2000, "MARY: Hello there."]]), "en")[0].text, "en").map(t => t.w),
    ["Hi", "Hello", "there"]);
  eq("empty track", mergeLines([], "en"), []);
  // Beginner / Intermediate: every line kept, short ones joined up to the range.
  const ranged = (cues, minWords, maxWords) => mergeLines(cues, "en", { minWords, maxWords, sentence: false })
    .map(c => [c.text.replace(/\n/g, " | "), c.parts.length]);
  const story = mk([
    [0, 800, "Yes."], [900, 2200, "I think we should"], [2300, 3800, "leave before it gets dark."],
    [4000, 4600, "Okay."], [4700, 7000, "Let me get my coat and my keys first."], [7100, 7800, "Hurry up."], [7900, 8600, "Coming."]
  ]);
  eq("beginner 3-6: nothing dropped, short lines joined within the max", ranged(story, 3, 6), [
    ["Yes. | I think we should", 2], ["leave before it gets dark.", 1],
    ["Okay. | Let me get my coat and my keys first.", 2], ["Hurry up. | Coming.", 2]
  ]);
  eq("under the minimum with a pause after it: stays alone, still practised", ranged(mk([[0, 500, "Okay."], [3000, 4000, "Now what?"]]), 3, 6),
    [["Okay.", 1], ["Now what?", 1]]);
  eq("at the minimum: does not grow past the max", ranged(mk([[0, 1000, "one two three"], [1100, 2000, "four five six seven"]]), 3, 6),
    [["one two three", 1], ["four five six seven", 1]]);
  eq("intermediate 4-12: joins further", ranged(story, 4, 12), [
    ["Yes. | I think we should", 2], ["leave before it gets dark.", 1], ["Okay. | Let me get my coat and my keys first.", 2],
    ["Hurry up. | Coming.", 2]
  ]);
  eq("every cue lands in exactly one passage", mergeLines(story, "en", { minWords: 3, maxWords: 6, sentence: false })
    .reduce((a, c) => a + c.parts.length, 0), story.length);
}

print(`${pass} passed, ${fail} failed`);
if (fail) imports.system.exit(1);
