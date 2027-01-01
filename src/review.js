"use strict";

// Flash-card review for saved words. Cards come from the background "cards"
// store (lib/cards.js). Front = the original word as encountered (recognition),
// back = its translation plus any word-families. Grading is two-button Leitner:
// Got it promotes a box, Missed resets to box 1.

const qs = (sel) => document.querySelector(sel);

function send(msg) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ ok: false, message: err.message || "Background unreachable" });
      else resolve(res);
    });
  });
}

// Cap a "due" session so a backlog (skipped days, a starring spree) arrives in
// digestible batches; due-order is soonest-first, so batches drain oldest-first.
// The summary offers the next batch while anything is still due.
const SESSION_LIMIT = 50;

let queue = [];
let index = 0;
let flipped = false;
let grading = false; // blocks double-grading while cards.grade is in flight
let mode = "due"; // "due" | "all"
const stats = { reviewed: 0, got: 0, missed: 0 };

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
  else root.removeAttribute("data-theme");
}

async function init() {
  const settings = await send({ action: "getSettings" });
  applyTheme(settings && settings.popupTheme ? settings.popupTheme : "auto");

  qs("#flipBtn").addEventListener("click", flip);
  qs("#gotBtn").addEventListener("click", () => grade(true));
  qs("#missBtn").addEventListener("click", () => grade(false));
  qs("#studyAllBtn").addEventListener("click", () => startSession("all"));
  qs("#reviewAgainBtn").addEventListener("click", () => startSession("due"));
  qs("#optionsBtn").addEventListener("click", () => {
    send({ action: "openOptionsPage" });
  });
  document.addEventListener("keydown", onKey);

  startSession("due");
}

async function startSession(which) {
  mode = which;
  stats.reviewed = 0; stats.got = 0; stats.missed = 0;
  index = 0; flipped = false; grading = false;

  const res = which === "all"
    ? await send({ action: "cards.list" })
    : await send({ action: "cards.due", limit: SESSION_LIMIT });
  queue = (res && res.items) || [];

  // The "N due" header only changes as cards are graded, so fetch it once per
  // session here and again at the summary — not on every card render.
  updateDueCount();

  if (!queue.length) {
    await showEmpty();
    return;
  }
  render();
}

async function showEmpty() {
  qs("#card").hidden = true;
  const msg = qs("#message");
  msg.hidden = false;
  qs("#reviewAgainBtn").hidden = true;
  qs("#studyAllBtn").hidden = true;

  const totalRes = await send({ action: "cards.count" });
  const total = (totalRes && totalRes.count) || 0;

  if (total === 0) {
    qs("#messageText").textContent =
      "No saved words yet. Tap the ☆ on any translation to start building your study list.";
  } else if (mode === "all") {
    qs("#messageText").textContent = `You have ${total} saved ${total === 1 ? "word" : "words"}, none of them loaded.`;
  } else {
    qs("#messageText").textContent =
      `Nothing due right now. You have ${total} saved ${total === 1 ? "word" : "words"} — come back later, or study them all now.`;
    qs("#studyAllBtn").hidden = false;
  }
}

async function showSummary() {
  qs("#card").hidden = true;
  const msg = qs("#message");
  msg.hidden = false;
  qs("#studyAllBtn").hidden = true;
  qs("#reviewAgainBtn").hidden = false;
  const remaining = await updateDueCount();
  let text = `Session complete — reviewed ${stats.reviewed}, got ${stats.got}, missed ${stats.missed}.`;
  if (remaining > 0) {
    text += ` ${remaining} more ${remaining === 1 ? "card is" : "cards are"} due.`;
  }
  qs("#messageText").textContent = text;
  qs("#reviewAgainBtn").textContent = remaining > 0 ? "Review next batch" : "Review again";
}

function render() {
  flipped = false;
  qs("#message").hidden = true;
  qs("#card").hidden = false;

  const card = queue[index];
  qs("#cardProgress").textContent = `${index + 1} / ${queue.length}`;
  // Graduated cards only show up in "study all"; a correct answer keeps them
  // learned, a miss puts them back in rotation at box 1 (lib/cards.js).
  qs("#cardBox").textContent = card.learnedAt ? "Learned" : `Box ${card.box || 1}`;

  qs("#frontLang").textContent = hawkLangName(card.from);
  qs("#frontText").textContent = card.text;
  qs("#backLang").textContent = hawkLangName(card.to);
  qs("#backText").textContent = card.translation;

  renderDict(card.dict);

  qs("#back").hidden = true;
  qs("#flipBtn").hidden = false;
  qs("#gradeRow").hidden = true;

  qs("#frontSpeak").onclick = () => speak(card.text, card.from);
  qs("#backSpeak").onclick = () => speak(card.translation, card.to);
}

function renderDict(dict) {
  const box = qs("#backDict");
  box.replaceChildren();
  if (!Array.isArray(dict) || !dict.length) { box.hidden = true; return; }
  box.hidden = false;
  const title = document.createElement("div");
  title.className = "dict-title";
  title.textContent = "Word families";
  box.appendChild(title);
  for (const d of dict) {
    const entry = document.createElement("div");
    entry.className = "dict-entry";
    const pos = document.createElement("span");
    pos.className = "dict-pos";
    pos.textContent = d.pos || "";
    const terms = document.createElement("span");
    terms.className = "dict-terms";
    terms.textContent = Array.isArray(d.terms) ? d.terms.join(", ") : "";
    entry.append(pos, terms);
    box.appendChild(entry);
  }
}

function speak(text, lang) {
  if (globalThis.HawkTTS && text) {
    HawkTTS.speak(text, lang && lang !== "auto" ? lang : undefined);
  }
}

function flip() {
  if (flipped) return;
  flipped = true;
  qs("#back").hidden = false;
  qs("#flipBtn").hidden = true;
  qs("#gradeRow").hidden = false;
}

async function grade(correct) {
  // `grading` closes the async race: a second click/keypress while cards.grade
  // is in flight would otherwise grade the same card twice and skip the next.
  if (!flipped || grading) return;
  grading = true;
  const card = queue[index];
  stats.reviewed += 1;
  if (correct) stats.got += 1; else stats.missed += 1;
  const res = await send({ action: "cards.grade", dedupkey: card.dedupkey, correct });
  grading = false;
  // A miss goes back to the end of this session's queue (Anki-style), so the
  // session only ends once every card has been answered correctly.
  if (!correct && res && res.ok && res.card) queue.push(res.card);
  index += 1;
  if (index >= queue.length) showSummary();
  else render();
}

function onKey(e) {
  if (e.key === "Escape") return;
  if (qs("#card").hidden) return;
  if (e.key === " " || e.key === "Spacebar") {
    e.preventDefault();
    // Anki-style: first Space flips, a second Space grades "Got it" —
    // matching the "Space to flip / continue" hint.
    if (!flipped) flip();
    else grade(true);
    return;
  }
  if (!flipped) return;
  if (e.key === "1") { e.preventDefault(); grade(false); }
  else if (e.key === "2") { e.preventDefault(); grade(true); }
}

async function updateDueCount() {
  const res = await send({ action: "cards.dueCount" });
  const n = (res && res.count) || 0;
  qs("#dueCount").textContent = n ? `${n} due` : "";
  return n;
}

document.addEventListener("DOMContentLoaded", init);
