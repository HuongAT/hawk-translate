"use strict";

const qs = (sel) => document.querySelector(sel);
const ALL_PROVIDERS = ["google-gtx", "mymemory", "deepl", "azure", "libretranslate"];
const PROVIDER_LABELS = {
  "google-gtx":    "Google",
  "mymemory":      "MyMemory",
  "deepl":         "DeepL",
  "azure":         "Azure",
  "libretranslate":"LibreTranslate"
};

let settings = null;
let excluded = new Set();
let lastDetectedSource = "";
let activeTabUrl = "";

function send(msg) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ ok: false, code: "RUNTIME", message: err.message || "Background unreachable" });
      else resolve(res);
    });
  });
}

function populateSelects() {
  const from = qs("#from"), to = qs("#to");
  for (const { code, name } of globalThis.HAWK_LANGS) {
    const oTo = document.createElement("option");
    oTo.value = code; oTo.textContent = name;
    to.appendChild(oTo);
    const oFrom = document.createElement("option");
    oFrom.value = code; oFrom.textContent = name;
    from.appendChild(oFrom);
  }
  from.value = "auto";
  to.value = settings.targetLang;
}

async function getActiveTabSelection() {
  try {
    const tabs = await new Promise(r =>
      chrome.tabs.query({ active: true, currentWindow: true }, r));
    const tab = tabs?.[0];
    if (tab?.url) activeTabUrl = tab.url;
    if (!tab?.id) return "";
    const res = await new Promise(r => {
      try {
        chrome.tabs.sendMessage(tab.id, { action: "getSelection" }, (res) => {
          void chrome.runtime.lastError;
          r(res);
        });
      } catch { r(null); }
    });
    return res?.text || "";
  } catch {
    return "";
  }
}

async function refreshActiveTabUrl() {
  try {
    const tabs = await new Promise(r =>
      chrome.tabs.query({ active: true, currentWindow: true }, r));
    const tab = tabs?.[0];
    if (tab?.url) activeTabUrl = tab.url;
  } catch {}
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === "light" || theme === "dark") {
    root.setAttribute("data-theme", theme);
  } else {
    root.removeAttribute("data-theme");
  }
}

async function init() {
  settings = await send({ action: "getSettings" });
  applyTheme(settings.popupTheme || "auto");
  populateSelects();
  qs("#translate").addEventListener("click", () => doTranslate());
  qs("#speaker").addEventListener("click", onSpeakTarget);
  qs("#speakerSrc").addEventListener("click", onSpeakSource);
  qs("#openOptions").addEventListener("click", () => chrome.runtime.openOptionsPage());
  qs("#openLocalPdf").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("pdfjs/web/viewer.html") });
  });
  qs("#reviewWords").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("review.html") });
  });
  qs("#input").addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") doTranslate();
  });

  if (settings.autoFillSelection !== false) {
    const sel = await getActiveTabSelection();
    if (sel) {
      qs("#input").value = sel;
      doTranslate();
    }
  } else {
    refreshActiveTabUrl();
  }
}

async function doTranslate({ retry = false, provider } = {}) {
  const text = qs("#input").value.trim();
  if (!text) return;
  if (!retry) excluded = new Set();
  const from = qs("#from").value;
  const to = qs("#to").value;
  setBusy(true);
  const res = await send({ action: "translate", text, from, to, provider, url: activeTabUrl });
  setBusy(false);
  if (res?.ok) {
    renderSuccess(res, to, text, from);
  } else {
    excluded.add(res?.triedProvider || provider || settings.provider);
    renderFailure(res);
  }
}

function setBusy(on) {
  const btn = qs("#translate");
  btn.disabled = on;
  btn.textContent = on ? "Translating..." : "Translate";
}

function renderSuccess(res, targetLang, srcText, srcLang) {
  qs("#error-box").hidden = true;
  qs("#output").hidden = false;
  qs("#output-text").textContent = res.text;
  qs("#provider-label").textContent = "via " + (PROVIDER_LABELS[res.provider] || res.provider);
  const speaker = qs("#speaker");
  speaker.dataset.text = res.text;
  speaker.dataset.lang = targetLang;
  lastDetectedSource = res.detectedSource || lastDetectedSource;
  renderDict(res.dict);
  setupSaveWord(res, targetLang, srcText, srcLang);
}

// srcText is the text that was actually translated (captured in doTranslate),
// not re-read from the textarea — the user may have edited it while the async
// translation was in flight, which would otherwise save a mismatched card.
// srcLang is the explicit source selection: when the provider doesn't report a
// detected language, falling back to it (like the background's history path
// does) keeps the card's dedupkey aligned with its history row.
function setupSaveWord(res, targetLang, srcText, srcLang) {
  const btn = qs("#saveWord");
  if (!btn) return;
  if (settings && settings.savedWordsEnabled === false) { btn.hidden = true; return; }
  const text = (srcText || "").trim();
  if (!text) { btn.hidden = true; return; }
  btn.hidden = false;
  const from = res.detectedSource || (srcLang !== "auto" && srcLang) || "auto";
  const payload = { text, translation: res.text, from, to: targetLang, dict: res.dict };
  if (globalThis.HawkSaveStar) HawkSaveStar.wire(btn, payload, send);
}

function renderDict(dict) {
  const box = qs("#dict");
  box.replaceChildren();
  if (!dict || !dict.length) {
    box.hidden = true;
    return;
  }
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
    pos.textContent = d.pos;
    const terms = document.createElement("span");
    terms.className = "dict-terms";
    terms.textContent = d.terms.join(", ");
    entry.appendChild(pos);
    entry.appendChild(terms);
    box.appendChild(entry);
  }
}

function renderFailure(res) {
  qs("#output").hidden = true;
  qs("#error-box").hidden = false;
  qs("#error-msg").textContent = res?.message || "Translation failed.";
  const chooser = qs("#chooser");
  chooser.replaceChildren();
  const userError = res?.code === "VALIDATION" && res?.reason !== "too_long";
  if (userError) return;
  const remaining = ALL_PROVIDERS.filter(p => !excluded.has(p));
  if (!remaining.length) return;
  const label = document.createElement("span");
  label.className = "chooser-label";
  label.textContent = "Try with:";
  chooser.appendChild(label);
  for (const p of remaining) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip";
    b.textContent = PROVIDER_LABELS[p];
    b.addEventListener("click", () => doTranslate({ retry: true, provider: p }));
    chooser.appendChild(b);
  }
}

function onSpeakTarget() {
  const speaker = qs("#speaker");
  HawkTTS.speak(speaker.dataset.text, speaker.dataset.lang);
}

function onSpeakSource() {
  const text = qs("#input").value.trim();
  if (!text) return;
  const explicit = qs("#from").value;
  const lang = (explicit && explicit !== "auto") ? explicit : (lastDetectedSource || undefined);
  HawkTTS.speak(text, lang);
}

document.addEventListener("DOMContentLoaded", init);
