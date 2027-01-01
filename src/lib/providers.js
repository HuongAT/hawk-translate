"use strict";

// Hawk Translate provider abstraction.
//
// Unified translate() contract:
//   Input:  { text, from, to, provider, key?, region?, email?, endpoint? }
//     - text:     source text (string, required)
//     - from:     ISO lang code or "auto" (default "auto")
//     - to:       ISO lang code (required)
//     - provider: "google-gtx" | "mymemory" | "deepl" | "azure" | "libretranslate"
//     - key:      API key for deepl / azure / libretranslate
//     - region:   Azure region (default "global")
//     - email:    MyMemory email (optional, raises daily limit)
//     - endpoint: LibreTranslate endpoint URL
//   Output: { text, detectedSource, provider }
//   Throws: Error with a human-readable message; .code set for
//           UI to special-case (e.g. "NO_KEY", "CAPTCHA", "HTTP").

const HAWK_NO_KEY     = "NO_KEY";
const HAWK_HTTP       = "HTTP";
const HAWK_BAD        = "BAD_RESPONSE";
const HAWK_VALIDATION = "VALIDATION";
// Every google-gtx client bucket refused the request (see the client-string
// block below). core/mt.js matches this code, not the wording.
const HAWK_REFUSED    = "REFUSED";

// Per-provider character limits (per request). Conservative values that
// match each API's documented per-call cap or observed rate-limit edge.
const PROVIDER_LIMITS = {
  "google-gtx":     5000,
  "mymemory":       500,
  "deepl":          30000,
  "azure":          50000,
  "libretranslate": 5000
};

// Providers that expose a dictionary / word-family endpoint.
// Round 2 wires the actual calls; this flag gates the UI section.
const DICT_CAPABLE = new Set(["google-gtx", "azure"]);

function hawkError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

// ---------- google-gtx client string ----------
//
// The endpoint is undocumented and Google gates it per `client` value. As of
// 2026-08 `client=gtx` is refused — HTTP 429 carrying Google's "Sorry..."
// abuse page — for every client whose TLS fingerprint is not Chrome's:
// Firefox gets the abuse page for the byte-identical request that Chrome
// answers from the same IP in the same second, and no header changes it (UA,
// sec-ch-ua, X-Client-Data and a full navigation header set were all tried).
// It is not a rate limit and does not clear by waiting. `dict-chrome-ex` —
// the client string Google's own dictionary extension uses — is a separate
// and currently open bucket, and answers the same request shapes with
// byte-compatible bodies: segments in [0], dt=bd dictionary in [1], detected
// source in [2], and shape B in translate_a/t.
//
// Neither value is documented, so neither is hardcoded: start on the open
// one and, when a request is refused, rotate to the other and remember which
// one answered. A bucket being re-gated then costs one retry, not a release.
const GTX_CLIENTS = ["dict-chrome-ex", "gtx"];
let gtxClientIdx = 0;

function gtxClient() { return GTX_CLIENTS[gtxClientIdx]; }

// ---------- google-gtx shared throttle ----------
//
// gtx is unauthenticated and rate-limits aggressively, and every caller in
// the extension shares its budget: the selection bubble/popup, dictionary
// lookups, language detection, and the bilingual-subtitle batch pipeline.
// Serialize ALL gtx requests behind one chain with a minimum gap, and back
// off once EVERY client bucket has refused. Batch (subtitle) calls opt into
// waiting the backoff out (`waitBackoff`) so cue filling resumes by itself;
// interactive calls fail fast instead of blocking the UI for the window.
const GTX_MIN_GAP_MS = 400;
const GTX_BACKOFF_MS = 30000;
// Above this many texts, a failed batch is reported instead of degrading to
// one request per text (see translateBatch).
const GTX_SEQUENTIAL_MAX = 8;
let gtxChain = Promise.resolve();
let gtxLastAt = 0;
let gtxBackoffUntil = 0;

// Emitted WITHOUT a network request while the backoff is active. It used to
// claim "HTTP 429 (rate-limited, backing off)", which was a fabricated cause:
// the common reality is a hard refusal of one client bucket, and the invented
// rate limit then hid it for 30s at a time. `local` marks an error that never
// reached the network, so it must not rotate the client string.
function gtxBackoffError() {
  const e = hawkError(HAWK_REFUSED,
    "Google's free translation endpoint refused the request — backing off. " +
    "Switch provider in Options if it keeps failing.");
  e.local = true;
  return e;
}

function gtxRefusedError(cause) {
  return hawkError(HAWK_REFUSED,
    "Google's free translation endpoint refused the request" +
    (cause?.message ? ` (${cause.message})` : "") +
    " — try another provider in Options.");
}

// A refusal meaning "this client bucket is gated", as opposed to a request
// this endpoint simply could not serve: the abuse page arrives as a 429, or
// occasionally as a 200 whose body is HTML rather than JSON.
function gtxRefused(e) {
  if (!e || e.local) return false;
  if (e.code === HAWK_HTTP && /\b429\b/.test(e.message || "")) return true;
  return e.code === HAWK_BAD && /non-JSON/.test(e.message || "");
}

// Every gtx request goes through here. Try the preferred client string and,
// if it is refused, rotate and try the other before giving up — each attempt
// through gtxGate, so the shared min-gap still applies. Only a refusal from
// EVERY bucket arms the backoff: one gated bucket is not a rate limit, and
// treating it as one is what locked the whole extension out behind a
// "rate-limited" message for a request Google had refused outright.
async function gtxCall(fn, waitBackoff) {
  let lastErr = null;
  for (let i = 0; i < GTX_CLIENTS.length; i++) {
    try {
      return await gtxGate(() => fn(gtxClient()), waitBackoff);
    } catch (e) {
      if (!gtxRefused(e)) throw e;
      lastErr = e;
      // Two clients, two rotations — a full sweep leaves the preferred one
      // selected again, so a transient refusal does not pin the fallback.
      gtxClientIdx = (gtxClientIdx + 1) % GTX_CLIENTS.length;
    }
  }
  gtxBackoffUntil = Date.now() + GTX_BACKOFF_MS;
  throw gtxRefusedError(lastErr);
}

function gtxGate(fn, waitBackoff) {
  // Fail fast at enqueue time too — a queued interactive call must not sit
  // behind a batch call that is waiting out the backoff.
  if (!waitBackoff && Date.now() < gtxBackoffUntil) {
    return Promise.reject(gtxBackoffError());
  }
  const run = async () => {
    const now = Date.now();
    if (!waitBackoff && now < gtxBackoffUntil) throw gtxBackoffError();
    const wait = Math.max(0, gtxLastAt + GTX_MIN_GAP_MS - now, gtxBackoffUntil - now);
    if (wait) await new Promise(r => setTimeout(r, wait));
    gtxLastAt = Date.now();
    return fn();
  };
  const p = gtxChain.then(run, run);
  gtxChain = p.then(() => {}, () => {});
  return p;
}

function googleGtx(req) {
  return gtxCall(client => googleGtxRequest(req, client), !!req.waitBackoff);
}

async function googleGtxRequest({ text, from, to, level }, client) {
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.searchParams.set("client", client || gtxClient());
  url.searchParams.set("sl", from && from !== "auto" ? from : "auto");
  url.searchParams.set("tl", to);
  url.searchParams.append("dt", "t");
  // Bilingual dictionary entries for word / phrase level only.
  if (level === "word" || level === "phrase") url.searchParams.append("dt", "bd");
  url.searchParams.set("q", text);
  const res = await fetch(url.toString(), { credentials: "omit" });
  if (!res.ok) throw hawkError(HAWK_HTTP, `google-gtx HTTP ${res.status}`);
  // Keep the evidence. The old wording ("possible rate limit or captcha")
  // guessed at a cause and armed a rate-limit backoff for what is normally
  // Google's abuse page; the status, content-type and body prefix make the
  // next failure diagnosable from the log instead of from a theory.
  const body = await res.text();
  let data;
  try {
    data = JSON.parse(body);
  } catch {
    throw hawkError(HAWK_BAD,
      `google-gtx returned non-JSON (HTTP ${res.status}, ` +
      `${res.headers.get("content-type") || "no content-type"}): ${body.slice(0, 120)}`);
  }
  const segs = Array.isArray(data?.[0]) ? data[0] : [];
  const translated = segs.map(s => (s && s[0]) || "").join("");
  if (!translated) throw hawkError(HAWK_BAD, "google-gtx returned empty translation");
  const result = {
    text: translated,
    detectedSource: data[2] || from || "auto",
    provider: "google-gtx"
  };
  if (Array.isArray(data?.[1])) {
    const dict = data[1]
      .map(entry => ({
        pos: entry?.[0] || "",
        terms: Array.isArray(entry?.[1]) ? entry[1].filter(Boolean) : []
      }))
      .filter(e => e.pos && e.terms.length);
    if (dict.length) result.dict = dict;
  }
  return result;
}

async function myMemory({ text, from, to, email }) {
  let src = from && from !== "auto" ? from : null;
  if (!src) {
    try { src = await detectLanguage(text); } catch { src = "en"; }
  }
  const params = new URLSearchParams({ q: text, langpair: `${src}|${to}` });
  if (email) params.append("de", email);
  const url = `https://api.mymemory.translated.net/get?${params}`;
  const res = await fetch(url, { credentials: "omit" });
  if (!res.ok) throw hawkError(HAWK_HTTP, `mymemory HTTP ${res.status}`);
  const data = await res.json();
  const status = data?.responseStatus;
  if (status !== 200 && status !== "200") {
    throw hawkError(HAWK_BAD, `mymemory: ${data?.responseDetails || "unknown error"}`);
  }
  const translated = data?.responseData?.translatedText;
  if (!translated) throw hawkError(HAWK_BAD, "mymemory returned empty translation");
  return { text: translated, detectedSource: src, provider: "mymemory" };
}

async function deepL({ text, from, to, key }) {
  if (!key) throw hawkError(HAWK_NO_KEY, "DeepL API key not set. Add one in Options.");
  // Free-tier keys end in ":fx" and must hit the api-free host; paid keys use
  // the main api host. Both hosts are in the manifest's host_permissions.
  const host = key.trim().endsWith(":fx") ? "api-free.deepl.com" : "api.deepl.com";
  const body = new URLSearchParams();
  body.append("text", text);
  body.append("target_lang", to.toUpperCase());
  if (from && from !== "auto") body.append("source_lang", from.toUpperCase());
  const res = await fetch(`https://${host}/v2/translate`, {
    method: "POST",
    credentials: "omit",
    headers: {
      "Authorization": `DeepL-Auth-Key ${key}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });
  if (!res.ok) throw hawkError(HAWK_HTTP, `deepl HTTP ${res.status}`);
  const data = await res.json();
  const tr = data?.translations?.[0];
  if (!tr?.text) throw hawkError(HAWK_BAD, "deepl returned empty translation");
  return {
    text: tr.text,
    detectedSource: (tr.detected_source_language || from || "auto").toLowerCase(),
    provider: "deepl"
  };
}

async function azure({ text, from, to, key, region }) {
  if (!key) throw hawkError(HAWK_NO_KEY, "Azure Translator key not set. Add one in Options.");
  const params = new URLSearchParams({ "api-version": "3.0", to });
  if (from && from !== "auto") params.append("from", from);
  const url = `https://api.cognitive.microsofttranslator.com/translate?${params}`;
  const res = await fetch(url, {
    method: "POST",
    credentials: "omit",
    headers: {
      "Ocp-Apim-Subscription-Key": key,
      "Ocp-Apim-Subscription-Region": region || "global",
      "Content-Type": "application/json"
    },
    body: JSON.stringify([{ Text: text }])
  });
  if (!res.ok) throw hawkError(HAWK_HTTP, `azure HTTP ${res.status}`);
  const data = await res.json();
  const entry = Array.isArray(data) ? data[0] : null;
  const translated = entry?.translations?.[0]?.text;
  if (!translated) throw hawkError(HAWK_BAD, "azure returned empty translation");
  return {
    text: translated,
    detectedSource: entry?.detectedLanguage?.language || from || "auto",
    provider: "azure"
  };
}

async function libreTranslate({ text, from, to, endpoint, key }) {
  const url = (endpoint && endpoint.trim()) || "https://libretranslate.com/translate";
  const body = {
    q: text,
    source: from && from !== "auto" ? from : "auto",
    target: to,
    format: "text"
  };
  if (key) body.api_key = key;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
  } catch (e) {
    throw hawkError(HAWK_HTTP, `libretranslate network error: ${e.message}`);
  }
  if (!res.ok) {
    let detail = "";
    try { const d = await res.json(); detail = d?.error ? `: ${d.error}` : ""; } catch {}
    throw hawkError(HAWK_HTTP, `libretranslate HTTP ${res.status}${detail}`);
  }
  let data;
  try { data = await res.json(); }
  catch { throw hawkError(HAWK_BAD, "libretranslate returned non-JSON"); }
  const translated = data?.translatedText;
  if (!translated) throw hawkError(HAWK_BAD, "libretranslate returned empty translation");
  return {
    text: translated,
    detectedSource: data?.detectedLanguage?.language || (from && from !== "auto" ? from : "auto"),
    provider: "libretranslate"
  };
}

// Classify text for input-validation and dictionary-eligibility decisions.
// Returns:
//   { ok: false, reason: "empty" | "no_letters" | "too_long", ... }
//   { ok: true, level: "word" | "phrase" | "sentence", words, chars }
function classifyText(text) {
  const t = (text || "").trim();
  if (!t) return { ok: false, reason: "empty" };
  if (!/\p{L}/u.test(t)) return { ok: false, reason: "no_letters" };
  const words = t.split(/\s+/).filter(Boolean).length;
  const hasSentenceEnd = /[.!?\u3002\uff01\uff1f]/.test(t);
  let level;
  if (hasSentenceEnd || words > 5) level = "sentence";
  else if (words === 1) level = "word";
  else level = "phrase";
  return { ok: true, level, words, chars: t.length };
}

function validateForProvider(text, provider) {
  const c = classifyText(text);
  if (!c.ok) return c;
  const limit = PROVIDER_LIMITS[provider] ?? 5000;
  if (c.chars > limit) {
    return { ok: false, reason: "too_long", limit, chars: c.chars };
  }
  return c;
}

// chrome.i18n.detectLanguage first; if unavailable or low-confidence,
// fall back to google-gtx's detected-source field.
async function detectLanguage(text) {
  if (chrome?.i18n?.detectLanguage) {
    try {
      const r = await new Promise(resolve => {
        try { chrome.i18n.detectLanguage(text, resolve); }
        catch (e) { resolve(null); }
      });
      const top = r?.languages?.[0];
      if (top?.language && (top.percentage ?? 0) >= 50) return top.language;
    } catch {}
  }
  try {
    const r = await googleGtx({ text, from: "auto", to: "en" });
    return r.detectedSource || "en";
  } catch {
    return "en";
  }
}

async function translate(req) {
  const provider = req?.provider || "google-gtx";
  if (!req?.text) throw hawkError(HAWK_BAD, "text is required");
  if (!req?.to)   throw hawkError(HAWK_BAD, "target language is required");
  switch (provider) {
    case "google-gtx":    return googleGtx(req);
    case "mymemory":      return myMemory(req);
    case "deepl":         return deepL(req);
    case "azure":         return azure(req);
    case "libretranslate": return libreTranslate(req);
    default: throw hawkError(HAWK_BAD, `Unknown provider: ${provider}`);
  }
}

// ---------- batch translation (bilingual subtitle line B) ----------
//
// translateBatch({ texts, from, to, provider, ...keys }) -> string[]
// Array-in / array-out, length ALWAYS equal to texts.length. Callers align
// positionally (cue i -> texts[i]), so a misaligned result is worse than a
// blank line; every path validates the count and falls back rather than
// guess. Chunking to provider limits is the caller's job.

function parseGtxTResponse(data, n) {
  if (!Array.isArray(data)) {
    return n === 1 && typeof data === "string" ? [data] : null;
  }
  // Shape A: ["t0","t1",...]. Shape B: [["t0",..],["t1",..],..].
  if (data.length === n && data.every(x => typeof x === "string")) return data.slice();
  if (data.length === n && data.every(Array.isArray)) {
    const out = data.map(x => (typeof x[0] === "string" ? x[0] : null));
    return out.every(x => x != null) ? out : null;
  }
  // single-q sometimes comes back as ["translated","detectedLang"].
  if (n === 1) {
    if (typeof data[0] === "string") return [data[0]];
    if (Array.isArray(data[0]) && typeof data[0][0] === "string") return [data[0][0]];
  }
  return null;
}

async function googleGtxBatchMultiQRequest({ texts, from, to }, client) {
  const url = new URL("https://translate.googleapis.com/translate_a/t");
  url.searchParams.set("client", client || gtxClient());
  url.searchParams.set("sl", from && from !== "auto" ? from : "auto");
  url.searchParams.set("tl", to);
  url.searchParams.set("format", "text");
  for (const t of texts) url.searchParams.append("q", t);
  const res = await fetch(url.toString(), { credentials: "omit" });
  if (!res.ok) throw hawkError(HAWK_HTTP, `google-gtx HTTP ${res.status}`);
  const body = await res.text();
  let data;
  try { data = JSON.parse(body); }
  catch {
    throw hawkError(HAWK_BAD,
      `google-gtx returned non-JSON (HTTP ${res.status}, ` +
      `${res.headers.get("content-type") || "no content-type"}): ${body.slice(0, 120)}`);
  }
  return parseGtxTResponse(data, texts.length);
}

function googleGtxBatchMultiQ(req) {
  return gtxCall(client => googleGtxBatchMultiQRequest(req, client), true);
}

async function googleGtxBatchJoined({ texts, from, to }) {
  // Translate the lines joined by newlines and split back. Google re-segments
  // by sentence, so only trust this when the line count survives round-trip.
  const r = await googleGtx({ text: texts.join("\n"), from, to, level: "sentence", waitBackoff: true });
  const lines = (r.text || "").split("\n");
  return lines.length === texts.length ? lines : null;
}

async function deepLBatch({ texts, from, to, key }) {
  if (!key) throw hawkError(HAWK_NO_KEY, "DeepL API key not set. Add one in Options.");
  const host = key.trim().endsWith(":fx") ? "api-free.deepl.com" : "api.deepl.com";
  const body = new URLSearchParams();
  for (const t of texts) body.append("text", t);
  body.append("target_lang", to.toUpperCase());
  if (from && from !== "auto") body.append("source_lang", from.toUpperCase());
  const res = await fetch(`https://${host}/v2/translate`, {
    method: "POST", credentials: "omit",
    headers: {
      "Authorization": `DeepL-Auth-Key ${key}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: body.toString()
  });
  if (!res.ok) throw hawkError(HAWK_HTTP, `deepl HTTP ${res.status}`);
  const data = await res.json();
  const arr = data?.translations;
  if (!Array.isArray(arr) || arr.length !== texts.length) {
    throw hawkError(HAWK_BAD, "deepl batch length mismatch");
  }
  return arr.map(t => t.text || "");
}

async function azureBatch({ texts, from, to, key, region }) {
  if (!key) throw hawkError(HAWK_NO_KEY, "Azure Translator key not set. Add one in Options.");
  const params = new URLSearchParams({ "api-version": "3.0", to });
  if (from && from !== "auto") params.append("from", from);
  const res = await fetch(`https://api.cognitive.microsofttranslator.com/translate?${params}`, {
    method: "POST", credentials: "omit",
    headers: {
      "Ocp-Apim-Subscription-Key": key,
      "Ocp-Apim-Subscription-Region": region || "global",
      "Content-Type": "application/json"
    },
    body: JSON.stringify(texts.map(t => ({ Text: t })))
  });
  if (!res.ok) throw hawkError(HAWK_HTTP, `azure HTTP ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data) || data.length !== texts.length) {
    throw hawkError(HAWK_BAD, "azure batch length mismatch");
  }
  return data.map(e => e?.translations?.[0]?.text || "");
}

async function batchSequential(req) {
  const out = [];
  for (const text of req.texts) {
    try {
      const r = await translate({ ...req, text });
      out.push(r.text || "");
    } catch {
      out.push(""); // one bad cue must not sink the batch or shift alignment
    }
  }
  return out;
}

async function translateBatch(req) {
  const texts = Array.isArray(req?.texts) ? req.texts : [];
  if (!texts.length) return [];
  if (!req?.to) throw hawkError(HAWK_BAD, "target language is required");
  const provider = req.provider || "google-gtx";

  if (provider === "google-gtx") {
    let out = null;
    try {
      out = await googleGtxBatchMultiQ(req);
    } catch (e) {
      // A refusal aborts the chunk (the caller surfaces it and retries later)
      // — other HTTP errors, e.g. 413/414 when CJK text inflates the multi-q
      // GET URL past server limits, must still reach the joined/per-cue tiers.
      if (e.code === HAWK_REFUSED) throw e;
      if (e.code === HAWK_HTTP && /\b429\b/.test(e.message || "")) throw e;
    }
    if (out) return out;
    try { out = await googleGtxBatchJoined(req); } catch { /* fall through */ }
    if (out) return out;
    // Last tier: one request PER text. A subtitle chunk is up to 40 cues and
    // a title is dozens of chunks, so left unbounded this turns one failed
    // chunk into thousands of requests — the traffic pattern that gets a
    // client bucket gated in the first place. Worth it only for a handful.
    if (texts.length > GTX_SEQUENTIAL_MAX) {
      throw hawkError(HAWK_BAD,
        `google-gtx batch failed for ${texts.length} texts (not retrying one-by-one)`);
    }
    return batchSequential({ ...req, waitBackoff: true });
  }
  if (provider === "deepl") return deepLBatch(req);
  if (provider === "azure") return azureBatch(req);
  return batchSequential(req); // mymemory / libretranslate
}

const HawkProviders = {
  translate,
  translateBatch,
  detect: detectLanguage,
  classifyText,
  validateForProvider,
  limits: PROVIDER_LIMITS,
  isDictCapable: (p) => DICT_CAPABLE.has(p),
  codes: { HAWK_NO_KEY, HAWK_HTTP, HAWK_BAD, HAWK_VALIDATION, HAWK_REFUSED }
};

globalThis.HawkProviders = HawkProviders;
