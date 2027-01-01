"use strict";

// Hawk Bilingual — timed-text parsers (isolated world, site-agnostic core).
//
// Prime Video's timed-text files are plain XML: <p begin=".." end="..">
// under <body>, with styling spans and <br/> line breaks. Time expressions
// vary by title: clock ("01:02:03.250"), clock-with-frames ("01:02:03:12"),
// offset seconds ("3599.512s"), or ticks ("35995120000t" with ttp:tickRate).
// Output is a sorted [{start, end, text}] list in integer milliseconds.
(() => {

const TTP_NS = "http://www.w3.org/ns/ttml#parameter";

function readParam(root, name, fallback) {
  const v = root.getAttribute("ttp:" + name) ||
            root.getAttributeNS(TTP_NS, name);
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseClock(v, ctx) {
  if (!v) return null;
  let m;
  if ((m = /^([\d.]+)s$/.exec(v))) return Math.round(parseFloat(m[1]) * 1000);
  if ((m = /^([\d.]+)ms$/.exec(v))) return Math.round(parseFloat(m[1]));
  if ((m = /^(\d+)t$/.exec(v))) return Math.round(Number(m[1]) / ctx.tickRate * 1000);
  if ((m = /^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/.exec(v))) {
    return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 +
           (m[4] ? Math.round(Number("0." + m[4]) * 1000) : 0);
  }
  if ((m = /^(\d+):(\d{2}):(\d{2}):(\d+)$/.exec(v))) {
    return (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 +
           Math.round(Number(m[4]) / ctx.frameRate * 1000);
  }
  const n = parseFloat(v);
  return Number.isFinite(n) ? Math.round(n * 1000) : null;
}

// Recursive text extraction: <br> becomes a newline, spans flatten to their
// text. Whitespace collapses within lines; bidi control characters survive
// (Arabic/Hebrew tracks rely on them).
function textOf(node) {
  let out = "";
  for (const child of node.childNodes) {
    if (child.nodeType === 3) out += child.nodeValue;
    else if (child.nodeType === 1) {
      out += child.localName === "br" ? "\n" : textOf(child);
    }
  }
  return out;
}

function cleanText(raw) {
  return raw
    .split("\n")
    .map(line => line.replace(/[ \t\r\f\v]+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

function parseTtml(xmlText) {
  let doc;
  try { doc = new DOMParser().parseFromString(xmlText, "application/xml"); }
  catch { return []; }
  if (!doc || doc.getElementsByTagName("parsererror").length) return [];
  const root = doc.documentElement;
  if (!root) return [];
  const ctx = {
    tickRate: readParam(root, "tickRate", 10000000),
    frameRate: readParam(root, "frameRate", 30)
  };
  const cues = [];
  for (const p of doc.getElementsByTagName("p")) {
    const start = parseClock(p.getAttribute("begin"), ctx);
    let end = parseClock(p.getAttribute("end"), ctx);
    if (start == null) continue;
    if (end == null) {
      const dur = parseClock(p.getAttribute("dur"), ctx);
      if (dur == null) continue;
      end = start + dur;
    }
    if (end <= start) continue;
    const text = cleanText(textOf(p));
    if (!text) continue;
    cues.push({ start, end, text });
  }
  cues.sort((a, b) => a.start - b.start || a.end - b.end);
  // Prime repeats a <p> per display region; drop exact duplicates and merge
  // simultaneous cues (same window, different region) into one two-line cue.
  const out = [];
  for (const c of cues) {
    const last = out[out.length - 1];
    if (last && last.start === c.start && last.end === c.end) {
      if (last.text !== c.text) last.text += "\n" + c.text;
      continue;
    }
    out.push(c);
  }
  return out;
}

// ---------- SRT / WebVTT (user-loaded files) ----------

function parseStamp(s) {
  // 00:00:01,000 | 00:00:01.000 | 01:02.500 (mm:ss) | 00:00:01
  const m = /(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/.exec(s) ||
            /(?:(\d+):)?(\d{1,2}):(\d{1,2})/.exec(s);
  if (!m) return null;
  const h = m[1] ? Number(m[1]) : 0;
  const frac = m[4] ? Number((m[4] + "000").slice(0, 3)) : 0;
  return (h * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + frac;
}

function stripInlineTags(s) {
  return s
    .replace(/<[^>]*>/g, "")     // <i>, <c>, <00:00:01.000> VTT tags, HTML
    .replace(/\{[^}]*\}/g, "")   // {\an8} ASS override blocks
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

function parseSrtVtt(text) {
  const body = text.replace(/^﻿/, "").replace(/\r/g, "");
  const cues = [];
  for (const block of body.split(/\n{2,}/)) {
    const lines = block.split("\n");
    if (!lines.length) continue;
    if (/^(WEBVTT|NOTE\b|STYLE\b|REGION\b)/.test(lines[0].trim())) continue;
    const tIdx = lines.findIndex(l => l.includes("-->"));
    if (tIdx < 0) continue;
    const [a, b] = lines[tIdx].split("-->");
    const start = parseStamp(a || "");
    const end = parseStamp(b || "");
    if (start == null || end == null || end <= start) continue;
    const text2 = stripInlineTags(lines.slice(tIdx + 1).join("\n"))
      .split("\n").map(l => l.trim()).filter(Boolean).join("\n");
    if (text2) cues.push({ start, end, text: text2 });
  }
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

// Detect the format from the content and parse accordingly. TTML/DFXP (XML)
// reuse parseTtml; everything else is treated as SRT/WebVTT.
function parseSubtitleFile(text) {
  const head = (text || "").slice(0, 300).toLowerCase();
  if (head.includes("<?xml") || head.includes("<tt") || head.includes("<body") || head.includes("<subtitle")) {
    const c = parseTtml(text);
    if (c.length) return c;
  }
  return parseSrtVtt(text);
}

globalThis.HawkBL = globalThis.HawkBL || {};
globalThis.HawkBL.parseTtml = parseTtml;
globalThis.HawkBL.parseSubtitleFile = parseSubtitleFile;

})();
