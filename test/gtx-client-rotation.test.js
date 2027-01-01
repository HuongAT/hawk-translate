// Exercises lib/providers.js's google-gtx client-string rotation, refusal
// classification and batch-fallback cap by loading the REAL source file (so
// this test cannot drift from the shipped code) against a scripted fetch.
//
// Background: Google gates translate_a per `client` value. `client=gtx` is
// refused — HTTP 429 carrying the "Sorry..." abuse page — for any client whose
// TLS fingerprint is not Chrome's, so Firefox is locked out of that bucket
// permanently while Chrome still passes; `client=dict-chrome-ex` is a separate,
// open bucket. That refusal is NOT a rate limit, and the old code both
// hardcoded `gtx` and reported the refusal as "HTTP 429 (rate-limited, backing
// off)" — a fabricated cause that hid the real one for 30s at a time.
//
// Run from the repo root:  gjs test/gtx-client-rotation.test.js
const GLib = imports.gi.GLib;

const CANDIDATES = [
  "src/lib/providers.js",
  "../src/lib/providers.js",
];
let RAW = null, SRC = null;
for (const c of CANDIDATES) {
  if (!GLib.file_test(c, GLib.FileTest.EXISTS)) continue;
  const [, bytes] = GLib.file_get_contents(c);
  RAW = new TextDecoder().decode(bytes); SRC = c; break;
}
if (RAW === null) throw new Error("cannot find lib/providers.js; run from the repo root");
print("source: " + SRC);

// gjs has no URL. providers.js only needs set/append/toString off searchParams.
class FakeURL {
  constructor(href) { this._base = href; this._q = []; }
  get searchParams() {
    const q = this._q;
    return {
      set: (k, v) => { const i = q.findIndex(e => e[0] === k); i < 0 ? q.push([k, v]) : (q[i][1] = v); },
      append: (k, v) => q.push([k, v]),
    };
  }
  toString() {
    const qs = this._q.map(([k, v]) => encodeURIComponent(k) + "=" + encodeURIComponent(v)).join("&");
    return qs ? this._base + "?" + qs : this._base;
  }
}
globalThis.URL = FakeURL;

// Drop the inter-request gap so the suite doesn't spend real seconds asleep.
// Everything else runs exactly as shipped.
const PATCHED = RAW.replace(/const GTX_MIN_GAP_MS = \d+;/, "const GTX_MIN_GAP_MS = 0;");
if (PATCHED === RAW) throw new Error("could not patch GTX_MIN_GAP_MS — did the constant move?");

const ABUSE = '<html><head><title>Sorry...</title></head><body>We\'re sorry... ' +
              'but your computer or network may be sending automated queries.</body></html>';
const OK_SINGLE = '[[["Xin chào","hello",null,null,10]],null,"en",null,null,null,null,[]]';
const okMulti = n => JSON.stringify(Array.from({ length: n }, (_, i) => ["t" + i, "en"]));

const R = {
  abuse429:  { status: 429, ct: "text/html; charset=UTF-8", body: ABUSE },
  abuse200:  { status: 200, ct: "text/html; charset=UTF-8", body: ABUSE },
  tooLong:   { status: 414, ct: "text/html", body: "<html>URI Too Long</html>" },
  ok:        { status: 200, ct: "application/json", body: OK_SINGLE },
  okMulti:   n => ({ status: 200, ct: "application/json", body: okMulti(n) }),
};

// Fresh module instance per scenario: gtxClientIdx / gtxBackoffUntil are
// module state, and a scenario must not inherit the previous one's.
function load(plan) {
  const calls = [];
  globalThis.fetch = (url) => {
    const client = /client=([^&]*)/.exec(url)[1];
    const qCount = (url.match(/(^|&)q=/g) || []).length;
    calls.push({ url, client, qCount, path: url.split("?")[0].split("/").pop() });
    const r = plan(client, calls.length, qCount);
    return Promise.resolve({
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      headers: { get: k => (k.toLowerCase() === "content-type" ? r.ct : null) },
      text: () => Promise.resolve(r.body),
      json: () => Promise.resolve(JSON.parse(r.body)),
    });
  };
  delete globalThis.HawkProviders;
  new Function(PATCHED)();
  return { P: globalThis.HawkProviders, calls };
}

let failures = 0, checks = 0;
function ok(cond, label) {
  checks++;
  if (cond) print("  ok   " + label);
  else { failures++; print("  FAIL " + label); }
}
function eq(actual, expected, label) {
  ok(actual === expected, label + "  (got " + JSON.stringify(actual) + ")");
}

const GTX = { provider: "google-gtx", from: "auto", to: "vi" };

async function main() {
  // ---- 1. The open bucket is preferred, and used verbatim. --------------
  print("\n1. preferred client is dict-chrome-ex");
  {
    const { P, calls } = load(() => R.ok);
    const r = await P.translate({ ...GTX, text: "hello", level: "word" });
    eq(calls.length, 1, "one request");
    eq(calls[0].client, "dict-chrome-ex", "client param");
    eq(r.text, "Xin chào", "translation returned");
    eq(r.detectedSource, "en", "detected source");
  }

  // ---- 2. A refused bucket rotates, and the winner is remembered. -------
  print("\n2. gated bucket rotates to the other, and sticks");
  {
    const { P, calls } = load(c => (c === "dict-chrome-ex" ? R.abuse429 : R.ok));
    const r = await P.translate({ ...GTX, text: "hello" });
    eq(calls.length, 2, "one retry, not more");
    eq(calls[0].client, "dict-chrome-ex", "first attempt: preferred");
    eq(calls[1].client, "gtx", "second attempt: rotated");
    eq(r.text, "Xin chào", "caller still gets a translation");
    // A refusal of ONE bucket must not arm the shared backoff, or the very
    // next interactive call fails locally with nothing having gone wrong.
    const r2 = await P.translate({ ...GTX, text: "hello" });
    eq(calls.length, 3, "next call reaches the network (no backoff armed)");
    eq(calls[2].client, "gtx", "starts on the bucket that answered");
    ok(!!r2.text, "and succeeds");
  }

  // ---- 3. Every bucket refused: honest error, then fail fast. -----------
  print("\n3. all buckets refused -> REFUSED, then local fail-fast");
  {
    const { P, calls } = load(() => R.abuse429);
    let err = null;
    try { await P.translate({ ...GTX, text: "hello" }); } catch (e) { err = e; }
    ok(!!err, "throws");
    eq(err && err.code, "REFUSED", "code is REFUSED, not a bare HTTP");
    ok(/refused/i.test(err.message), "message says refused");
    ok(/Options/.test(err.message), "message points at the provider chooser");
    ok(!/rate.?limit/i.test(err.message), "message does NOT invent a rate limit");
    eq(calls.length, 2, "tried both buckets exactly once each");
    // Backoff armed only now. Interactive calls must fail without a request.
    let err2 = null;
    try { await P.translate({ ...GTX, text: "hello" }); } catch (e) { err2 = e; }
    eq(calls.length, 2, "no network request while backing off");
    eq(err2 && err2.code, "REFUSED", "backoff error carries the same code");
    ok(err2 && err2.local === true, "flagged local (never hit the network)");
  }

  // ---- 4. A 200 whose body is HTML counts as a refusal, with evidence. --
  print("\n4. non-JSON 200 is a refusal and keeps the evidence");
  {
    const { P, calls } = load(c => (c === "dict-chrome-ex" ? R.abuse200 : R.ok));
    const r = await P.translate({ ...GTX, text: "hello" });
    eq(calls.length, 2, "rotated on the HTML body");
    ok(!!r.text, "recovered on the other bucket");
  }
  {
    const { P } = load(() => R.abuse200);
    let err = null;
    try { await P.translate({ ...GTX, text: "hello" }); } catch (e) { err = e; }
    eq(err && err.code, "REFUSED", "both buckets HTML -> REFUSED");
    // The cause is carried through so a log says what actually came back.
    ok(/HTTP 200/.test(err.message), "cause names the status");
    ok(/text\/html/.test(err.message), "cause names the content-type");
    ok(/Sorry/.test(err.message), "cause carries a body prefix");
  }

  // ---- 5. A failed batch must not fan out into one request per text. ----
  print("\n5. failed batch does not degrade to one request per cue");
  {
    const texts = Array.from({ length: 40 }, (_, i) => "line " + i);
    const { P, calls } = load(() => R.tooLong); // 414: not a refusal
    let err = null;
    try { await P.translateBatch({ ...GTX, texts }); } catch (e) { err = e; }
    ok(!!err, "throws instead of grinding");
    ok(calls.length <= 2, "at most multi-q + joined (got " + calls.length + ", not 40+)");
    ok(/not retrying one-by-one/.test(err.message), "says why it stopped");
  }
  {
    // Small batches still get the per-text tier — that is what makes a
    // handful of cues survive a malformed multi-q response.
    const texts = ["a", "b", "c"];
    const { P, calls } = load((c, n, q) => (q > 1 ? R.tooLong : R.ok));
    const out = await P.translateBatch({ ...GTX, texts });
    eq(out.length, 3, "length preserved");
    ok(calls.length > 2, "did fall through to per-text (" + calls.length + " requests)");
  }
  {
    // A refusal, unlike a 414, aborts the chunk immediately — no point
    // burning the joined/per-text tiers on a bucket that is gated.
    const texts = Array.from({ length: 20 }, (_, i) => "line " + i);
    const { P, calls } = load(() => R.abuse429);
    let err = null;
    try { await P.translateBatch({ ...GTX, texts }); } catch (e) { err = e; }
    eq(err && err.code, "REFUSED", "refusal propagates out of the batch");
    eq(calls.length, 2, "both buckets tried once, then stop");
  }

  // ---- 6. Batch success path still returns length-matched output. -------
  print("\n6. batch multi-q success");
  {
    const texts = ["a", "b", "c", "d"];
    const { P, calls } = load((c, n, q) => R.okMulti(q));
    const out = await P.translateBatch({ ...GTX, texts });
    eq(out.length, 4, "one translation per input");
    eq(calls[0].client, "dict-chrome-ex", "batch uses the preferred client too");
    eq(calls[0].path, "t", "on the translate_a/t endpoint");
  }

  print("\n" + (failures ? "FAILED " + failures + "/" + checks : "PASSED " + checks + " checks"));
  return failures ? 1 : 0;
}

const loop = GLib.MainLoop.new(null, false);
let code = 1;
main().then(c => { code = c; }).catch(e => { print("ERROR: " + e.message + "\n" + e.stack); code = 1; })
      .then(() => loop.quit());
loop.run();
imports.system.exit(code);
