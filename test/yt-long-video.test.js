// Long YouTube videos (measured on a 6.4h one, 2026-12). Evaluates the REAL
// shipped files. Pins: the pairing crash on one-sided clauses, the quadratic
// sentence alignment, the 5000-cue translation cutoff, playhead-first
// translation after a jump, and yt-page.js not cancelling its own slow
// caption request.
// Run from the repo root:  gjs test/yt-long-video.test.js [source-dir]
const GLib = imports.gi.GLib;
const DIR = (typeof ARGV !== "undefined" && ARGV[0]) || "src";
const read = (f) => new TextDecoder().decode(GLib.file_get_contents(DIR + "/" + f)[1]);
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) pass++;
  else { fail++; print("FAIL: " + name + (detail ? " — " + detail : "")); }
}
function attempt(name, fn) {
  try { fn(); } catch (e) { check(name, false, String(e)); }
}

globalThis.window = globalThis;
(0, eval)(read("core/align.js"));
const A = HawkBL.align;

// ---------- pairing ----------
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
function track(n, punct) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let w = "Word";
    for (let k = 0; k < 6 + rnd() * 10; k++) w += (punct && rnd() < 0.2 ? "," : "") + " " + "abcdefgh".slice(0, 2 + (rnd() * 6 | 0));
    out.push({ start: i * 4000, end: i * 4000 + 4000, text: w + "." });
  }
  return out;
}
// Clauses far apart in time (what a cut-off translation leaves the aligner
// with) make several leading clauses one-sided; that threw "reading 'e'".
attempt("clause pairing survives several one-sided clauses in a row", () => {
  const [a, b] = [[{"start":0,"end":12171,"text":"abc abc abcd ab,"},{"start":12171,"end":18504,"text":"abc abcd a abcdef abc ab,"},{"start":18504,"end":24341,"text":"abcd abc ab abcdef,"},{"start":24341,"end":36557,"text":"ab ab abcd abcd a a abc,"},{"start":36557,"end":39679,"text":"abcde abcd abcdef abcdef abcdef ab abcd abcdef abc."}],[{"start":30000,"end":36051,"text":"abcd ab ab abcde abcde,"},{"start":36051,"end":41001,"text":"a abc abc abc abcdef abc."}]];
  const [x, y] = A.pairSentences(a, b, { segs: true });
  check("clause pairing survives several one-sided clauses in a row",
    x.length === 1 && x[0].segs === y[0].segs && x[0].segs.every(s => s.a && s.b) &&
    x[0].segs.map(s => s.a).join(" ") === x[0].text, JSON.stringify(x));
});
attempt("5000 sentences pair quickly", () => {
  const a = track(5000), b = track(5000), t = Date.now();
  const [x] = A.pairSentences(a, b, { segs: true });
  const ms = Date.now() - t;
  check("5000 sentences pair quickly", ms < 4000 && x.length > 4900, ms + "ms, " + x.length);
});
attempt("a long untranslated gap still aligns after it", () => {
  const a = track(200), b = a.filter((c, i) => i < 50 || i >= 120); // 280s hole
  const [x, y] = A.pairSentences(a, b, { segs: true });
  const last = x.length - 1;
  check("a long untranslated gap still aligns after it",
    x[last].text === y[last].text && x[0].text === y[0].text && x.some((c, i) => !y[i].text));
});

// ---------- cutoff ----------
attempt("translationCutoff", () => {
  const a = track(300);
  check("cutoff: first cue past the translation", A.translationCutoff(a, a.slice(0, 100)) === 100);
  check("cutoff: full coverage is none", A.translationCutoff(a, a.slice()) === -1);
  check("cutoff: a few trailing cues don't count", A.translationCutoff(a, a.slice(0, 297)) === -1);
  check("cutoff: empty translation is none", A.translationCutoff(a, []) === -1);
});

// ---------- translate around the playhead ----------
const sent = [];
let playhead = 0;
let blank = () => false; // which cues the provider leaves empty this time
// Waits are simulated: a timer moves the clock instead of sleeping.
let clock = 1e6;
Date.now = () => clock;
window.setTimeout = (f, ms) => { clock += ms; Promise.resolve().then(f); return 0; };
globalThis.chrome = { runtime: { id: "x", sendMessage(msg, cb) {
  sent.push(msg.cues.map(c => c.i));
  if (sent.length === 2) playhead = 700 * 4000; // the viewer jumps
  cb({ ok: true, cues: msg.cues.map(c => ({ i: c.i, text: blank(c.i) ? "" : "T" + c.i })) });
} } };
(0, eval)(read("core/sitekit.js"));
async function translateTests() {
  const kit = HawkBL.kit({ site: "yt", tracks: () => [], settings: () => null });
  const a = track(1000);
  const run = async (over) => {
    sent.length = 0; playhead = 0;
    const b = a.map(c => ({ start: c.start, end: c.end, text: "" }));
    await kit.translateInto(Object.assign({ lineA: a, lineB: b, srcLang: "en", targetLang: "vi", titleId: "v",
      tMs: () => playhead, signal: { aborted: false }, refresh() {}, onError(m) { throw new Error(m); } }, over));
    return b;
  };
  let b = await run({});
  check("a jump is translated next", sent[2] && sent[2][0] === 700, JSON.stringify(sent[2] && sent[2][0]));
  const all = [].concat(...sent);
  check("every cue once", all.length === 1000 && new Set(all).size === 1000, String(all.length));
  check("every line filled in place", b.every((c, i) => c.text === "T" + i));
  b = await run({ from: 600 });
  check("from: only the uncovered part is sent", [].concat(...sent).every(i => i >= 600) && !b[599].text && b[600].text === "T600");
  await run({ tMs: 400 * 4000 });
  check("a fixed start time still works", sent[0][0] === 400 && [].concat(...sent).length === 1000);

  // Google answers 200 with blank lines; they must be asked again.
  const tries = new Map();
  const nth = (i) => { tries.set(i, (tries.get(i) || 0) + 1); return tries.get(i); };
  blank = (i) => nth(i) <= 2 && i >= 100 && i < 164;
  let t0 = clock;
  b = await run({});
  check("blank answers are asked again until filled", b.every((c, i) => c.text === "T" + i));
  check("filled lines are not re-sent", [...tries].every(([i, n]) => n === (i >= 100 && i < 164 ? 3 : 1)));
  check("retries go in small groups", sent.filter(s => sent.indexOf(s) !== sent.findIndex(o => o.includes(s[0]))).every(s => s.length <= 10));
  check("retries wait first", clock - t0 >= 4500, String(clock - t0));

  tries.clear();
  blank = (i) => { nth(i); return i === 5 || i === 6; };
  let errs = [];
  b = await run({ onError: (m) => errs.push(m) });
  check("a line that stays blank is given up on", tries.get(5) === 6 && tries.get(6) === 6, String(tries.get(5)));
  check("and reported once, the rest filled", errs.length === 1 && /2 lines/.test(errs[0]) &&
    b.every((c, i) => i === 5 || i === 6 ? !c.text : c.text === "T" + i), JSON.stringify(errs));

  blank = () => clock - t0 < 30000; errs = []; t0 = clock;
  b = await run({ onError: (m) => errs.push(m) });
  check("a 30s spell of blanks is survived", !errs.length && b.every((c, i) => c.text === "T" + i), JSON.stringify(errs));

  blank = () => true; errs = [];
  await run({ onError: (m) => errs.push(m) });
  check("a provider that only sends blanks is not flooded", sent.length === 12 && errs.length === 1, sent.length + " requests");

  blank = (i) => i === 3; errs = [];
  const notes = a.map((c, i) => i === 3 ? Object.assign({}, c, { text: "♪ ♪" }) : c);
  await run({ lineA: notes, onError: (m) => errs.push(m) });
  check("a line with nothing to translate is not retried", !errs.length && [].concat(...sent).filter(i => i === 3).length === 1);

  const signal = { aborted: false };
  blank = () => { signal.aborted = sent.length === 3; return true; };
  await run({ signal });
  check("turning subtitles off stops the retries", sent.length === 3, String(sent.length));
  blank = () => false;
}

// ---------- yt-page.js against a slow player ----------
// Simulated clock; the fake player cancels its running request on
// unloadModule, as YouTube's does.
function playerRun({ delay, seen, hold }) {
  let now = 1e6;
  const timers = new Map(); let tid = 0;
  const docL = {};
  const document = {
    addEventListener: (t, f) => (docL[t] = docL[t] || []).push(f),
    dispatchEvent: (e) => { (docL[e.type] || []).forEach(f => f(e)); },
    getElementById: () => player
  };
  class XHR {
    constructor() { this.l = {}; }
    addEventListener(t, f) { (this.l[t] = this.l[t] || []).push(f); }
    open() {} send() {}
    fire(t) { (this.l[t] || []).forEach(f => f.call(this)); }
  }
  const nativeOpen = XHR.prototype.open, nativeSend = XHR.prototype.send;
  let running = null, requests = 0, aborts = 0;
  const player = {
    querySelector: () => null, getOption: () => null, loadModule() {},
    unloadModule() { if (running) { const r = running; running = null; aborts++; r.fire("loadend"); } },
    setOption(_m, _k, o) {
      if (!o.languageCode || running) return;
      const x = new XHR(); requests++; running = x;
      const url = "/api/timedtext?v=V&lang=en&kind=asr&tlang=vi";
      // seen=false: Firefox, where the player holds unwrapped references
      if (seen) { x.open("GET", url); x.send(); } else { nativeOpen.call(x); nativeSend.call(x); }
      x.doneAt = now + delay;
    }
  };
  const win = { fetch: () => {}, addEventListener() {} };
  const setInterval = (f, ms) => { timers.set(++tid, { f, ms, at: now + ms }); return tid; };
  const clearInterval = (id) => timers.delete(id);
  new Function("window", "document", "location", "XMLHttpRequest", "URL", "URLSearchParams", "CustomEvent",
    "setInterval", "clearInterval", "setTimeout", "Date", read("yt-page.js"))(
    win, document, { origin: "https://y", search: "?v=V", pathname: "/other" }, XHR,
    class { constructor(u) { this.searchParams = { get: k => (new RegExp("[?&]" + k + "=([^&]*)").exec(u) || [])[1] || null }; } },
    class { get() { return "V"; } }, class { constructor(type, i) { this.type = type; this.detail = i && i.detail; } },
    setInterval, clearInterval, (f, ms) => 0, { now: () => now });
  let reply = null, pendings = 0;
  document.addEventListener("hawk-yt-cues", e => { const m = JSON.parse(e.detail); if (m.pending) pendings++; else reply = m; });
  document.dispatchEvent({ type: "hawk-yt-cues-request", detail: JSON.stringify({ id: "r", v: "V", lang: "en", kind: "asr", tlang: "vi" }) });
  const t0 = now;
  while (!reply && now - t0 < 90000) {
    now += 100;
    if (hold && running && (now - t0) % 700 === 0) {
      document.dispatchEvent({ type: "hawk-yt-cues-hold", detail: JSON.stringify({ id: "r" }) });
    }
    if (running && now >= running.doneAt) {
      const r = running; running = null; r.responseText = '{"events":[]}'; r.fire("load"); r.fire("loadend");
      if (!seen) break; // answered by the background tee
    }
    for (const [, t] of timers) if (now >= t.at) { t.at = now + t.ms; t.f(); }
  }
  return { reply, requests, aborts, pendings, ms: now - t0 };
}
attempt("slow request", () => {
  let r = playerRun({ delay: 6000, seen: true });
  check("a 6s caption request is not cancelled", r.aborts === 0 && r.requests === 1 && r.reply && !!r.reply.body, JSON.stringify(r));
  check("the isolated world is told to keep waiting", r.pendings > 5);
  r = playerRun({ delay: 20000, seen: true });
  check("a 20s one either", r.aborts === 0 && r.reply && !!r.reply.body, JSON.stringify(r));
  r = playerRun({ delay: 1e9, seen: true });
  check("a request that never ends gives up", r.reply && !r.reply.body && r.ms < 60000, JSON.stringify(r));
  r = playerRun({ delay: 6000, seen: false, hold: true });
  check("Firefox: held request is not cancelled", r.aborts === 0 && r.requests === 1, JSON.stringify(r));
});

const loop = GLib.MainLoop.new(null, false);
translateTests().catch(e => check("translateInto", false, String(e))).then(() => loop.quit());
GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20000, () => { check("finished in time", false); loop.quit(); return false; });
loop.run();
print(fail ? `${pass} passed, ${fail} failed` : `ALL ${pass} CHECKS PASSED`);
if (fail) imports.system.exit(1);
