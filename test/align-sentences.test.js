// Exercises core/align.js's sentence-level pairing (pairSentences, used by the
// LinkedIn Learning adapter) by evaluating the REAL shipped file. Pins the
// case that motivated it — a translation whose sentence starts one cue before
// the original's — plus clause-aware paging, word-boundary cuts in line B and
// the fallback for tracks without sentence punctuation.
// Run from the repo root:  gjs test/align-sentences.test.js
const GLib = imports.gi.GLib;
const CANDIDATES = [
  "src/core/align.js",
  "../src/core/align.js",
];
let src = null, SRC = null;
for (const c of CANDIDATES) {
  if (!GLib.file_test(c, GLib.FileTest.EXISTS)) continue;
  const [, bytes] = GLib.file_get_contents(c);
  src = new TextDecoder().decode(bytes); SRC = c; break;
}
if (src === null) throw new Error("cannot find align.js; run from the repo root");
print("source: " + SRC);
(0, eval)(src);
const A = globalThis.HawkBL.align;

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; print("FAIL: " + name + (detail ? " — " + detail : "")); }
}

const c = (s, e, t) => ({ start: s * 1000, end: e * 1000, text: t });
const en = [
  c(0, 4, "In this course we will look at risk."),
  c(4, 7, "We are gonna share what we know"),
  c(7, 10, "and what we believe we know."),
  c(10, 14, "Sometimes, situations can escalate and a"),
  c(14, 18, "meeting is called. How can you best prepare for a"),
  c(18, 21, "face-to-face conversation with an angry"),
  c(21, 24, "executive in a live meeting?")
];
// Same grid, but each translated sentence starts a cell early.
const vi = [
  c(0, 4, "Trong khóa học này, chúng ta sẽ xem xét rủi ro. Chúng tôi sẽ chia sẻ"),
  c(4, 7, "những gì chúng tôi biết và những gì"),
  c(7, 10, "chúng tôi tin rằng chúng ta biết. Đôi khi,"),
  c(10, 14, "tình huống có thể leo thang và một cuộc họp"),
  c(14, 18, "được triệu tập. Làm thế nào để chuẩn bị tốt nhất"),
  c(18, 21, "cho cuộc trò chuyện trực tiếp, với một giám đốc"),
  c(21, 24, "tức giận trong cuộc họp?")
];

// 1. Wide budget: one window per sentence, translation complete.
{
  const [a, b] = A.pairCueLists(en, vi, { sentences: true, maxChars: 200 });
  check("one window per sentence", a.length === 4, "got " + a.length);
  const i = a.findIndex(x => x.text.startsWith("We are gonna share"));
  check("motivating sentence found", i >= 0);
  check("motivating sentence whole on line A", a[i].text === "We are gonna share what we know and what we believe we know.", a[i].text);
  check("its translation starts at the sentence start",
    b[i].text.startsWith("Chúng tôi sẽ chia sẻ"), b[i].text);
  check("its translation ends at the sentence end",
    b[i].text.endsWith("chúng ta biết."), b[i].text);
  check("timed from line A cells", a[i].start === 4000 && a[i].end === 10000, a[i].start + "-" + a[i].end);
  check("A and B windows share times", a.every((x, k) => x.start === b[k].start && x.end === b[k].end));
}

// 2. Budget forces paging: pieces fit, are balanced, prefer clause breaks,
//    and line B is never cut inside a word.
{
  const [a, b] = A.pairCueLists(en, vi, { sentences: true, maxChars: 60 });
  check("every line-A piece fits the budget", a.every(x => x.text.length <= 60),
    a.map(x => x.text.length).join(","));
  const words = new Set(vi.map(x => x.text).join(" ").split(/\s+/).map(w => w.replace(/[,.?]/g, "")));
  const broken = b.flatMap(x => x.text.split(/\s+/)).map(w => w.replace(/[,.?]/g, "")).filter(w => w && !words.has(w));
  check("line B never cut mid-word", broken.length === 0, broken.join(" | "));
  const q = a.findIndex(x => x.text.startsWith("How can you"));
  check("long sentence split at the translation's clause break",
    q >= 0 && b[q].text.endsWith("trực tiếp,"), q >= 0 ? b[q].text : "missing");
  check("windows are sequential", a.every((x, k) => k === 0 || a[k - 1].end <= x.start));
}

// 3. No sentence punctuation (auto-caption style): falls back to capped
//    cell grouping instead of one giant window.
{
  const raw = [c(0, 2, "hello there"), c(2, 4, "general kenobi"), c(4, 6, "you are bold")];
  const tr = [c(0, 2, "xin chào"), c(2, 4, "tướng quân"), c(4, 6, "bạn thật táo bạo")];
  const [a] = A.pairCueLists(raw, tr, { sentences: true, maxChars: 20 });
  check("fallback respects maxChars", a.every(x => x.text.length <= 20), a.map(x => x.text).join(" / "));
}

// 4. Without opts, pairCueLists keeps the old (YouTube/Prime/Netflix) path.
{
  const [a] = A.pairCueLists(en, vi);
  check("default path unchanged (sentence-grouped cells)", a[0].start === 0 && a.length >= 2);
}

// 5. opts.segs (YouTube's one-row pager): clause-level pieces shared by the
//    A and B cue, covering both texts exactly, starting at the window start.
{
  const [a, b] = A.pairSentences(en, vi, { segs: true });
  check("segs present and shared by reference", a.every((x, k) => Array.isArray(x.segs) && x.segs === b[k].segs));
  const norm = (t) => t.replace(/\s+/g, " ").trim();
  check("segs cover line A exactly", a.every(x => norm(x.segs.map(s => s.a).join(" ")) === norm(x.text)));
  check("segs cover line B exactly", b.every(x => norm(x.segs.map(s => s.b).filter(Boolean).join(" ")) === norm(x.text)));
  check("first seg starts with the window", a.every(x => x.segs[0].start === x.start));
  check("seg starts are ordered", a.every(x => x.segs.every((s, k) => k === 0 || s.start >= x.segs[k - 1].start)));
  const w = a.find(x => x.text.startsWith("Sometimes,"));
  const segB = w && w.segs.map(s => s.b);
  // "Sometimes," is a short clause: it folds into the rest of the sentence.
  check("short leading clause stays with its sentence", !!w && w.segs.length === 1 &&
    segB[0].startsWith("Đôi khi,"),
    w ? JSON.stringify(w.segs.map(s => [s.a, s.b])) : "missing");
  check("hasSentences exported", typeof A.hasSentences === "function");
}

// 6. Real YouTube cues (punctuated auto-captions + Vietnamese auto-translate,
//    video hGKLyaXYpTE): the translation has its own clause marks, so line B
//    must not be cut by length — that paired "he said," with '"Tôi'.
{
  const ms = (s, e, t) => ({ start: s, end: e, text: t });
  const en = [
    ms(233080, 238760, "of our friends right now are reading through Thucydides' History of the"),
    ms(236640, 242080, "Peloponnesian War. When Thucydides sat down to write, he said, \"I'm not writing"),
    ms(240120, 246240, "a book for this moment. I'm writing a book that will stand the test of time,"),
    ms(243960, 248902, "maybe even last forever.\""),
  ];
  const vi = [
    ms(235120, 238760, "Tôi và vợ tôi đang đọc cuốn Lịch sử"),
    ms(236640, 240120, "chiến tranh Peloponnesian của Thucydides.  Khi Thucydides ngồi"),
    ms(238760, 242080, "xuống viết, ông nói: \"Tôi không viết"),
    ms(240120, 246240, "một cuốn sách cho thời điểm hiện tại. Tôi đang viết một cuốn sách sẽ trường tồn theo thời gian,"),
    ms(243960, 248902, "thậm chí có thể tồn tại mãi mãi.\""),
  ];
  const [a] = A.pairSentences(en, vi, { segs: true });
  const w = a.find(x => x.text.startsWith("When Thucydides"));
  const pairs = w ? w.segs.map(s => [s.a, s.b]) : [];
  check("Thucydides window found", !!w);
  check("no clause piece is shifted", pairs.length >= 2 &&
    pairs[0][0] === "When Thucydides sat down to write," && pairs[0][1] === "Khi Thucydides ngồi xuống viết," &&
    pairs[pairs.length - 1][1].endsWith("thời điểm hiện tại."), JSON.stringify(pairs));
  check("no piece pairs a line with an empty line", a.every(x => x.segs.every(s => s.a && s.b)));
  // Short interjections fold into their neighbour instead of pairing alone.
  const [s] = A.pairSentences([c(0, 4, "No, great readers quit books all the time.")],
    [c(0, 4, "Không, những người đọc giỏi vẫn thường xuyên bỏ dở một cuốn sách.")], { segs: true });
  check("short clause folded", s[0].segs.length === 1, JSON.stringify(s[0].segs.map(x => [x.a, x.b])));
}

// 7. Nested grids (unpunctuated ASR + YouTube auto-translation, video
//    XKu_SEDAykw): translated cues start on original starts, either side
//    subdividing the other. Windows sit on the shared starts, so a
//    translated cue spanning two original rows is shown once with both.
{
  const ms = (s, e, t) => ({ start: s, end: e, text: t });
  const en = [
    ms(84720, 87759, "true it's example and in this case it is"),
    ms(87759, 89560, "because the four and four add up to"),
    ms(89560, 91520, "eight correct okay so this is this would"),
    ms(91520, 92960, "be like"),
    ms(92960, 97920, "uh no and this is like yes okay yes you"),
  ];
  const vi = [
    ms(84720, 87759, "đúng không? Ví dụ, nhưng trong trường hợp này thì có,"),
    ms(87759, 89560, "vì 4 và 4 cộng lại bằng"),
    ms(89560, 92960, "8, đúng không? Vậy thì đây sẽ là..."),
    ms(92960, 97920, "không, còn đây sẽ là... có. Vâng,"),
  ];
  const r = A.sharedStartWindows(en, vi);
  check("nested grids recognised", !!r);
  const [wa, wb] = r || [[], []];
  const k = wa.findIndex(x => x.start === 89560);
  check("spanning translated cue shown once, with both original rows",
    k >= 0 && wa[k].text === "eight correct okay so this is this would be like" &&
    wb[k].text === "8, đúng không? Vậy thì đây sẽ là..." && wa[k].end === 92960 &&
    wb.filter(x => x.text.startsWith("8, đúng")).length === 1, k >= 0 ? wa[k].text + " | " + wb[k].text : "missing");
  check("windows pair 1:1 with the same times", wa.length === 4 && wa.every((x, i) => x.start === wb[i].start && x.end === wb[i].end));
  // Independently timed tracks don't qualify.
  const off = vi.map(x => ms(x.start + 700, x.end + 700, x.text));
  check("independent timing falls back", A.sharedStartWindows(en, off) === null);
}

// 8. clauseSegs: unpunctuated ASR windows cut at the translation's clause
//    marks (videos XKu_SEDAykw, ReRcHdeUG9Y), timed from ASR word onsets.
{
  const ms = (s, e, t) => ({ start: s, end: e, text: t });
  const la = [ms(89560, 92960, "eight correct okay so this is this would be like")];
  const lb = [ms(89560, 92960, "8, đúng không? Vậy thì đây sẽ là...")];
  const words = "eight correct okay so this is this would be like".split(" ")
    .map((w, i) => ({ t: 89560 + [0, 480, 1040, 1199, 1360, 1480, 1720, 1800, 1960, 2160][i], text: w }));
  const [a, b] = A.clauseSegs(la, lb, { words, lang: "en" });
  const segs = a[0].segs || [];
  check("ASR window cut at the translation's clause", segs.length === 2 &&
    segs[0].a === "eight correct okay" && segs[0].b === "8, đúng không?" &&
    segs[1].a === "so this is this would be like" && segs[1].b === "Vậy thì đây sẽ là...",
    JSON.stringify(segs.map(s => [s.a, s.b])));
  check("second piece starts at its first spoken word", segs[1] && segs[1].start === 89560 + 1199,
    segs[1] && String(segs[1].start));
  check("pieces shared by reference with line B", a[0].segs === b[0].segs);
  check("input windows not mutated", !la[0].segs && !lb[0].segs);

  // An object pronoun can end a clause: "love you ‖ same words".
  const [c] = A.clauseSegs(
    [ms(0, 6000, "belong and we really love you same words same intention")],
    [ms(0, 6000, "thuộc về nơi này và bố mẹ thực sự yêu con.\" Cùng một lời nói, cùng một ý định,")],
    { lang: "en" });
  check("cut after an object pronoun", !!c[0].segs && c[0].segs[0].a === "belong and we really love you",
    c[0].segs ? JSON.stringify(c[0].segs.map(s => s.a)) : "no segs");

  // Left alone: punctuated line A, a single B clause, and a window whose
  // B/A length ratio is far off the track's (mismatched text).
  const [p] = A.clauseSegs([ms(0, 3000, "Hello, world and more words here")], [ms(0, 3000, "Xin chào, thế giới và nhiều chữ hơn ở đây")], { lang: "en" });
  check("punctuated line A left alone", !p[0].segs);
  const [o] = A.clauseSegs([ms(0, 3000, "just one clause here today")], [ms(0, 3000, "chỉ một mệnh đề ở đây hôm nay")], { lang: "en" });
  check("single B clause left alone", !o[0].segs);
  const norm = [0, 1, 2, 3].map(i => [ms(i * 3000, i * 3000 + 3000, "some ordinary words spoken in this row"), ms(i * 3000, i * 3000 + 3000, "vài từ bình thường, được nói trong hàng này")]);
  const odd = [ms(12000, 15000, "philosophy teacher Rusticus at"), ms(12000, 15000, "ở đầu tác phẩm Những suy ngẫm, Marcus Aurelius, hoàng đế La Mã, đã cảm ơn thầy dạy triết học của mình, Rusticus,")];
  const [g] = A.clauseSegs([...norm.map(x => x[0]), odd[0]], [...norm.map(x => x[1]), odd[1]], { lang: "en" });
  check("length-ratio guard skips a mismatched window", !g[4].segs && !!g[0].segs);
}

// 9. Two-row ASR (video RyTQ5-SQYTo): YouTube translates row by row, so a
//    translated cue starting inside an original cue matches that cue's row
//    break, and clauseSegs cuts line A there instead of guessing by length.
{
  const ms = (s, d, t, rb) => { const c = { start: s, end: s + d, text: t.replace("\n", " ") }; if (t.includes("\n")) c.rowBreaks = [t.indexOf("\n") + 1]; return c; };
  // Six aligned cells first: a real track shares ≥90% of its starts.
  const fill = (t) => [0, 1, 2, 3, 4, 5].map(i => ms(80000 + i * 3000, 3000, t + " " + i));
  const en = A.clipCues([
    ...fill("filler row number"),
    ms(98360, 7759, "people train for this when we're Junior\nour only responsibility is to be good at"),
    ms(103600, 7280, "our jobs that's all we really have to do\nand some people actually go get Advanced"),
    ms(108759, 6201, "educations and so that they can be\nreally good at their jobs accountants or"),
    ms(112640, 7519, "whatever right and you show up and you\nwork hard and the company will give us"),
  ]);
  const vi = A.clipCues([
    ...fill("hàng đệm số"),
    ms(98360, 5240, "đào tạo về điều này khi còn là nhân viên cấp dưới."),
    ms(101320, 4799, "Trách nhiệm duy nhất của chúng ta là làm tốt"),
    ms(103600, 5159, "công việc, đó là tất cả những gì chúng ta thực sự phải làm."),
    ms(106119, 4761, "Một số người còn đi học cao hơn để có thể thực sự"),
    ms(110880, 4080, "giỏi trong công việc của họ, ví dụ như kế toán hoặc"),
    ms(112640, 4399, "bất cứ công việc nào khác. Bạn đến"),
  ]);
  check("clipCues keeps rowBreaks", en[7].rowBreaks && en[7].rowBreaks[0] === 41, JSON.stringify(en[7].rowBreaks));
  const [wa, wb] = A.sharedStartWindows(en, vi);
  const k = wa.findIndex(x => x.start === 103600);
  check("row breaks paired with translated cue breaks by time", k >= 0 &&
    wa[k].subs.length === 2 && wb[k].subs.length === 2 &&
    wa[k].text.slice(wa[k].subs[0]).startsWith("and some people") &&
    wa[k].text.slice(wa[k].subs[1]).startsWith("really good") &&
    wb[k].text.slice(wb[k].subs[0]).startsWith("Một số người") &&
    wb[k].text.slice(wb[k].subs[1]).startsWith("giỏi trong"),
    k >= 0 ? JSON.stringify([wa[k].subs, wb[k].subs]) : "missing");
  const [sa] = A.clauseSegs(wa, wb, { lang: "en" });
  const segs = (sa[k] && sa[k].segs) || [];
  check("cut lands on the row break the translation breaks at",
    segs.some(s => s.a.endsWith("have to do") && s.b.endsWith("phải làm.")) &&
    segs.some(s => s.a.startsWith("and some people") && s.b.startsWith("Một số người")),
    JSON.stringify(segs.map(s => [s.a, s.b])));
}

print(fail ?`${pass} passed, ${fail} failed` : `ALL ${pass} CHECKS PASSED`);
if (fail) imports.system.exit(1);
