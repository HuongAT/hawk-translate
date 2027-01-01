"use strict";

const ALL_PROVIDERS = ["google-gtx", "mymemory", "deepl", "azure", "libretranslate"];
const PROVIDER_LABELS = {
  "google-gtx":    "Google",
  "mymemory":      "MyMemory",
  "deepl":         "DeepL",
  "azure":         "Azure",
  "libretranslate":"LibreTranslate"
};

// Hawk silhouette path data (same as icons/hawk.svg).
const HAWK_ICON_PATH = "M64 40c3 0 5 3 6 7l2 7c16-2 34 0 50 10 2 1 2 3 0 4-16 1-32 1-46-2l-3 6 6 12-7 1-5-5-3 6-3-6-5 5-7-1 6-12-3-6c-14 3-30 3-46 2-2-1-2-3 0-4 16-10 34-12 50-10l2-7c1-4 3-7 6-7z";

const BUBBLE_CSS = `
  :host {
    all: initial;
    --bg: #ffffff;
    --fg: #1a2232;
    --muted: #667085;
    --border: #e2e8f0;
    --surface: #f7fafc;
    --accent: #873c1e;
    --accent-fg: #ffffff;
    --danger-bg: #fff4ec;
    --danger-fg: #9a3412;
    --danger-border: #f1b896;
    --hover: rgba(0,0,0,0.06);
  }
  :host([data-theme="dark"]) {
    --bg: #1d242f;
    --fg: #e6edf7;
    --muted: #95a2b6;
    --border: #2a3343;
    --surface: #151a23;
    --accent: #d2684a;
    --accent-fg: #1a1008;
    --danger-bg: #2a1a12;
    --danger-fg: #f4a47a;
    --danger-border: #6b3a23;
    --hover: rgba(255,255,255,0.08);
  }
  @media (prefers-color-scheme: dark) {
    :host(:not([data-theme="light"])) {
      --bg: #1d242f;
      --fg: #e6edf7;
      --muted: #95a2b6;
      --border: #2a3343;
      --surface: #151a23;
      --accent: #d2684a;
      --accent-fg: #1a1008;
      --danger-bg: #2a1a12;
      --danger-fg: #f4a47a;
      --danger-border: #6b3a23;
      --hover: rgba(255,255,255,0.08);
    }
  }

  * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }

  .wrap {
    position: fixed;
    z-index: 2147483647;
    pointer-events: auto;
    color: var(--fg);
  }

  .icon-btn {
    width: 26px; height: 26px;
    border-radius: 50%;
    background: #ffffff;
    color: #873c1e;
    border: 1px solid rgba(0,0,0,0.15);
    box-shadow: 0 2px 6px rgba(0,0,0,0.18);
    display: inline-flex; align-items: center; justify-content: center;
    cursor: pointer; padding: 3px;
  }
  .icon-btn:hover { background: #fff4ec; }
  .icon-btn svg { width: 18px; height: 18px; display: block; }

  .bubble {
    min-width: 240px;
    max-width: 360px;
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 6px 24px rgba(0,0,0,0.18);
    overflow: hidden;
    font-size: 13px;
    line-height: 1.4;
  }

  .head {
    display: flex; align-items: center; gap: 6px;
    padding: 4px 8px;
    border-bottom: 1px solid var(--border);
    font-size: 11px; color: var(--muted);
  }
  .head-icon {
    flex: 0 0 auto;
    width: 14px; height: 14px;
    color: var(--accent);
    display: inline-flex; align-items: center; justify-content: center;
  }
  .head-icon svg { width: 100%; height: 100%; display: block; }
  .head .src, .head .tgt { font-weight: 500; }
  .head .arrow { opacity: 0.6; }
  .head .spacer { flex: 1; }
  .head button {
    background: transparent; border: none; cursor: pointer;
    color: inherit; padding: 2px 4px; border-radius: 4px; font-size: 13px;
    line-height: 1;
  }
  .head button:hover { background: var(--hover); color: var(--fg); }
  .head .star { font-size: 14px; }
  .head .star.on { color: var(--accent); }
  .head .star.on:hover { color: var(--accent); }

  .body { padding: 6px 10px; word-wrap: break-word; white-space: pre-wrap; color: var(--fg); }
  .body.with-spk {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    white-space: normal;
  }
  .body-spk {
    flex: 0 0 auto;
    width: 22px; height: 22px;
    border-radius: 50%;
    background: transparent;
    color: var(--accent);
    border: 1px solid var(--border);
    cursor: pointer;
    padding: 0;
    font-size: 11px;
    line-height: 1;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .body-spk:hover {
    background: var(--accent); color: var(--accent-fg); border-color: var(--accent);
  }
  .body-text {
    flex: 1;
    padding-top: 2px;
    white-space: pre-wrap;
    word-wrap: break-word;
  }
  .body.loading { color: var(--muted); font-style: italic; }
  .body.error { color: var(--danger-fg); background: var(--danger-bg); }

  .foot {
    padding: 3px 10px 4px;
    border-top: 1px solid var(--border);
    font-size: 11px; color: var(--muted);
    display: flex; justify-content: space-between; align-items: center;
    gap: 6px;
  }

  .dict {
    padding: 5px 10px 6px;
    border-top: 1px dashed var(--border);
    font-size: 12px;
  }
  .dict-title {
    font-size: 10px; font-weight: 600;
    text-transform: uppercase; letter-spacing: 0.04em;
    color: var(--accent);
    margin-bottom: 4px;
  }
  .dict-entry { display: flex; gap: 8px; line-height: 1.5; align-items: baseline; }
  .dict-pos { font-style: italic; color: var(--muted); flex: 0 0 52px; }
  .dict-terms { flex: 1; word-break: break-word; }

  .chooser { display: flex; flex-wrap: wrap; gap: 6px; padding: 8px 10px 10px; }
  .chooser-label { font-size: 11px; color: var(--danger-fg); padding-top: 3px; }
  .chip {
    font-size: 11px;
    padding: 3px 10px;
    border-radius: 999px;
    background: var(--bg);
    color: var(--fg);
    border: 1px solid var(--danger-border);
    cursor: pointer;
  }
  .chip:hover { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }

  /* Card-style bubble variant */
  .bubble.card { min-width: 200px; }
  .bubble.card .section {
    display: flex;
    gap: 8px;
    padding: 6px 10px;
    align-items: flex-start;
    border-top: 1px solid var(--border);
  }
  .bubble.card .section .spk {
    flex: 0 0 auto;
    width: 22px; height: 22px;
    border-radius: 50%;
    background: transparent;
    color: var(--accent);
    border: 1px solid var(--border);
    display: inline-flex; align-items: center; justify-content: center;
    font-size: 11px;
    cursor: pointer;
    padding: 0;
    line-height: 1;
  }
  .bubble.card .section .spk:hover {
    background: var(--accent); color: var(--accent-fg); border-color: var(--accent);
  }
  .bubble.card .section .txt {
    flex: 1;
    color: var(--fg);
    font-size: 13px;
    line-height: 1.35;
    word-wrap: break-word;
    white-space: pre-wrap;
    padding-top: 2px;
  }
  .bubble.card .dict-entry { line-height: 1.35; }
  .bubble.card .head-langs {
    font-size: 11px; color: var(--muted);
    letter-spacing: 0.04em; text-transform: uppercase;
  }
  .bubble.card .head-langs .arrow { opacity: 0.6; padding: 0 4px; }

  .history-banner {
    display: flex; align-items: center; gap: 6px;
    padding: 5px 10px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    font-size: 11px;
    color: var(--muted);
  }
  .history-banner .banner-text { flex: 0 0 auto; }
  .history-banner .spacer { flex: 1; }
  .history-banner .banner-btn {
    background: transparent;
    border: 1px solid var(--border);
    border-radius: 4px;
    color: var(--fg);
    cursor: pointer;
    font-size: 11px;
    padding: 2px 7px;
    line-height: 1.2;
  }
  .history-banner .banner-btn:hover {
    background: var(--accent); color: var(--accent-fg); border-color: var(--accent);
  }
`;

// ---------- DOM construction helpers (no innerHTML) ----------

function el(tag, props, ...children) {
  const node = document.createElement(tag);
  if (props) {
    for (const k in props) {
      const v = props[k];
      if (v == null || v === false) continue;
      if (k === "class") node.className = v;
      else node.setAttribute(k, String(v));
    }
  }
  appendChildren(node, children);
  return node;
}

function appendChildren(node, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (typeof c === "string" || typeof c === "number") {
      node.appendChild(document.createTextNode(String(c)));
    } else if (Array.isArray(c)) {
      appendChildren(node, c);
    } else {
      node.appendChild(c);
    }
  }
}

function makeHawkSvg() {
  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("viewBox", "0 0 128 128");
  const path = document.createElementNS(NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", HAWK_ICON_PATH);
  svg.appendChild(path);
  return svg;
}

function makeHeadIcon() {
  return el("span", { class: "head-icon" }, makeHawkSvg());
}

function makeCloseBtn() {
  const btn = el("button", { class: "close", title: "Close", "aria-label": "Close" }, "\u00D7");
  btn.addEventListener("click", hide);
  return btn;
}

function makeFootSpan(res) {
  let label = "via " + (PROVIDER_LABELS[res.provider] || res.provider);
  if (res && Number.isFinite(res.seenCount) && res.seenCount > 1) {
    label += " · × " + res.seenCount;
  }
  return el("span", {}, label);
}

// Star toggle that saves the current translation to the study list. Returns
// null when saved words are disabled, so callers can drop it from the head.
// Toggle logic is shared with the popup via HawkSaveStar.
function makeStarBtn(payload) {
  if (settings && settings.savedWordsEnabled === false) return null;
  if (!payload.text || !payload.translation) return null;
  const btn = el("button", { class: "star", type: "button", title: "Save word", "aria-label": "Save to study list" }, "☆");
  if (globalThis.HawkSaveStar) HawkSaveStar.wire(btn, payload, sendMsg);
  return btn;
}

function starPayload(res, targetLang, srcText) {
  return {
    text: srcText || "",
    translation: res.text,
    from: res.detectedSource || "auto",
    to: targetLang,
    dict: res.dict
  };
}

function makeHistoryBanner() {
  if (!settings) return null;
  if (settings.historyEnabled === false) return null;
  if (settings.historyPromptDismissed) return null;
  if (Number.isFinite(settings.historyBannerViews) && settings.historyBannerViews >= 3) return null;

  const manage = el("button", { class: "banner-btn", type: "button" }, "Manage");
  manage.addEventListener("click", (e) => {
    e.preventDefault(); e.stopPropagation();
    sendMsg({ action: "openOptionsPage" });
    chrome.storage.local.set({ historyPromptDismissed: true });
    const banner = wrapEl?.querySelector(".history-banner");
    if (banner) banner.remove();
  });
  const off = el("button", { class: "banner-btn", type: "button" }, "Turn off");
  off.addEventListener("click", (e) => {
    e.preventDefault(); e.stopPropagation();
    chrome.storage.local.set({ historyEnabled: false, historyPromptDismissed: true });
    const banner = wrapEl?.querySelector(".history-banner");
    if (banner) banner.remove();
  });
  const banner = el("div", { class: "history-banner" },
    el("span", { class: "banner-text" }, "Saving to your local history."),
    el("span", { class: "spacer" }),
    manage, off
  );

  const nextViews = (Number.isFinite(settings.historyBannerViews) ? settings.historyBannerViews : 0) + 1;
  settings.historyBannerViews = nextViews;
  chrome.storage.local.set({ historyBannerViews: nextViews });

  return banner;
}

function makeDictNode(dict, includeTitle) {
  if (!Array.isArray(dict) || !dict.length) return null;
  const children = [];
  if (includeTitle) children.push(el("div", { class: "dict-title" }, "Word families"));
  for (const d of dict) {
    children.push(el("div", { class: "dict-entry" },
      el("span", { class: "dict-pos" }, d.pos),
      el("span", { class: "dict-terms" }, d.terms.join(", "))
    ));
  }
  return el("div", { class: "dict" }, children);
}

// ---------- State ----------

let settings = null;
let settingsPromise = null;
let host = null;
let shadow = null;
let wrapEl = null;
let currentText = "";
let excluded = new Set();
let autoCloseTimer = null;
let translateSeq = 0;
let siteKey = (globalThis.HawkSiteKey && HawkSiteKey.fromUrl(location.href)) || null;
let siteDisabled = false;

(function loadSiteDisabled() {
  if (!siteKey || !chrome.storage?.local) return;
  chrome.storage.local.get("siteDisabled", (data) => {
    if (chrome.runtime.lastError) return;
    const map = (data && data.siteDisabled) || {};
    siteDisabled = !!map[siteKey];
  });
})();

function sendMsg(msg) {
  const reloadResult = {
    ok: false,
    code: "RELOAD",
    message: "Hawk Translate was just updated — refresh this page to continue."
  };
  return new Promise(resolve => {
    if (!chrome.runtime?.id) { resolve(reloadResult); return; }
    try {
      chrome.runtime.sendMessage(msg, (res) => {
        const err = chrome.runtime.lastError;
        if (err) {
          if (/context invalidated|message port closed|disconnected port/i.test(err.message || "")) resolve(reloadResult);
          else resolve({ ok: false, code: "RUNTIME", message: err.message || "Unavailable" });
        } else resolve(res);
      });
    } catch (e) {
      if (/context invalidated/i.test(e?.message || "")) resolve(reloadResult);
      else resolve({ ok: false, code: "RUNTIME", message: e.message });
    }
  });
}

async function getSettings() {
  if (settings) return settings;
  if (!settingsPromise) settingsPromise = sendMsg({ action: "getSettings" });
  settings = await settingsPromise;
  return settings;
}

function ensureHost() {
  if (host) return;
  host = document.createElement("div");
  host.id = "hawk-translate-host";
  applyBubbleTheme();
  (document.body || document.documentElement).appendChild(host);
  shadow = host.attachShadow({ mode: "closed" });
  const style = document.createElement("style");
  style.textContent = BUBBLE_CSS;
  shadow.appendChild(style);
  wrapEl = document.createElement("div");
  wrapEl.className = "wrap";
  shadow.appendChild(wrapEl);
}

function applyBubbleTheme() {
  if (!host) return;
  const theme = settings?.popupTheme;
  if (theme === "light" || theme === "dark") {
    host.setAttribute("data-theme", theme);
  } else {
    host.removeAttribute("data-theme");
  }
}

function hide() {
  cancelAutoClose();
  if (wrapEl) wrapEl.replaceChildren();
}

function cancelAutoClose() {
  if (autoCloseTimer) { clearTimeout(autoCloseTimer); autoCloseTimer = null; }
}

function scheduleAutoClose() {
  cancelAutoClose();
  const secs = Number(settings?.bubbleAutoCloseSec);
  if (!Number.isFinite(secs) || secs <= 0) return;
  const startTimer = () => {
    cancelAutoClose();
    autoCloseTimer = setTimeout(() => { hide(); }, secs * 1000);
  };
  const bubble = wrapEl?.querySelector(".bubble");
  if (bubble) {
    bubble.addEventListener("mouseenter", cancelAutoClose);
    bubble.addEventListener("mouseleave", startTimer);
  }
  startTimer();
}

function positionAt(rect, preferBelow = true) {
  const margin = 6;
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const measured = wrapEl.firstElementChild;
  const w = measured?.offsetWidth || 260;
  const h = measured?.offsetHeight || 60;
  let left = Math.min(Math.max(margin, rect.left), vw - w - margin);
  let top;
  if (preferBelow && rect.bottom + h + margin <= vh) {
    top = rect.bottom + margin;
  } else if (rect.top - h - margin >= 0) {
    top = rect.top - h - margin;
  } else {
    top = Math.max(margin, vh - h - margin);
  }
  wrapEl.style.left = left + "px";
  wrapEl.style.top = top + "px";
}

// ---------- Renderers ----------

function showIcon(rect) {
  ensureHost();
  const btn = el("button", { class: "icon-btn", "aria-label": "Translate" }, makeHawkSvg());
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const text = currentText;
    if (!text) return;
    showBubbleLoading(rect);
    translate(text, rect);
  });
  wrapEl.replaceChildren(btn);
  positionAt(rect);
}

function showBubbleLoading(rect) {
  ensureHost();
  const head = el("div", { class: "head" },
    makeHeadIcon(),
    el("span", { class: "src" }, "Hawk Translate"),
    el("span", { class: "spacer" }),
    makeCloseBtn()
  );
  const body = el("div", { class: "body loading" }, "Translating...");
  const bubble = el("div", { class: "bubble" }, head, body);
  wrapEl.replaceChildren(bubble);
  positionAt(rect);
}

function renderSuccess(res, rect, targetLang, srcText) {
  if (settings?.bubbleStyle === "card") {
    return renderSuccessCard(res, rect, targetLang, srcText);
  }
  return renderSuccessClassic(res, rect, targetLang, srcText);
}

function renderSuccessClassic(res, rect, targetLang, srcText) {
  const head = el("div", { class: "head" },
    makeHeadIcon(),
    el("span", { class: "src" }, res.detectedSource || "auto"),
    el("span", { class: "arrow" }, "\u2192"),
    el("span", { class: "tgt" }, targetLang),
    el("span", { class: "spacer" }),
    makeStarBtn(starPayload(res, targetLang, srcText)),
    makeCloseBtn()
  );
  const spk = el("button", { class: "body-spk", title: "Listen", "aria-label": "Listen" }, "\uD83D\uDD0A");
  spk.addEventListener("click", () => {
    if (globalThis.HawkTTS) HawkTTS.speak(res.text, targetLang);
  });
  const body = el("div", { class: "body with-spk" },
    spk,
    el("span", { class: "body-text" }, res.text)
  );
  const foot = el("div", { class: "foot" }, makeFootSpan(res));
  const bubble = el("div", { class: "bubble" }, head, makeHistoryBanner(), body, makeDictNode(res.dict, true), foot);
  wrapEl.replaceChildren(bubble);
  positionAt(rect);
  scheduleAutoClose();
}

function renderSuccessCard(res, rect, targetLang, srcText) {
  const src = res.detectedSource || "auto";
  const original = srcText || "";
  const head = el("div", { class: "head" },
    makeHeadIcon(),
    el("span", { class: "head-langs" },
      src, " ", el("span", { class: "arrow" }, "\u2192"), " ", targetLang
    ),
    el("span", { class: "spacer" }),
    makeStarBtn(starPayload(res, targetLang, original)),
    makeCloseBtn()
  );
  const srcSpk = el("button", { class: "spk", title: "Listen", "aria-label": "Listen to original" }, "\uD83D\uDD0A");
  srcSpk.addEventListener("click", () => {
    if (globalThis.HawkTTS) HawkTTS.speak(original, src !== "auto" ? src : undefined);
  });
  const srcSection = el("div", { class: "section" },
    srcSpk,
    el("div", { class: "txt" }, original)
  );
  const tgtSpk = el("button", { class: "spk", title: "Listen", "aria-label": "Listen to translation" }, "\uD83D\uDD0A");
  tgtSpk.addEventListener("click", () => {
    if (globalThis.HawkTTS) HawkTTS.speak(res.text, targetLang);
  });
  const tgtSection = el("div", { class: "section" },
    tgtSpk,
    el("div", { class: "txt" }, res.text)
  );
  const foot = el("div", { class: "foot" }, makeFootSpan(res));
  const bubble = el("div", { class: "bubble card" },
    head, makeHistoryBanner(), srcSection, tgtSection, makeDictNode(res.dict, false), foot
  );
  wrapEl.replaceChildren(bubble);
  positionAt(rect);
  scheduleAutoClose();
}

function renderFailure(res, rect, text) {
  const userError = (res?.code === "VALIDATION" && res?.reason !== "too_long") || res?.code === "RELOAD";
  const remaining = userError ? [] : ALL_PROVIDERS.filter(p => !excluded.has(p));
  const head = el("div", { class: "head" },
    makeHeadIcon(),
    el("span", { class: "src" }, "Hawk Translate"),
    el("span", { class: "spacer" }),
    makeCloseBtn()
  );
  const body = el("div", { class: "body error" }, res?.message || "Translation failed.");
  let chooser = null;
  if (remaining.length) {
    const children = [el("span", { class: "chooser-label" }, "Try with:")];
    for (const p of remaining) {
      const chip = el("button", { class: "chip", type: "button", "data-provider": p }, PROVIDER_LABELS[p]);
      chip.addEventListener("click", () => {
        showBubbleLoading(rect);
        translate(text, rect, { retry: true, provider: p });
      });
      children.push(chip);
    }
    chooser = el("div", { class: "chooser" }, children);
  }
  const bubble = el("div", { class: "bubble" }, head, body, chooser);
  wrapEl.replaceChildren(bubble);
  positionAt(rect);
}

// ---------- Translate flow ----------

async function translate(text, rect, opts = {}) {
  if (!opts.retry) excluded = new Set();
  const seq = ++translateSeq;
  const s = await getSettings();
  const res = await sendMsg({
    action: "translate",
    text,
    from: "auto",
    to: s.targetLang,
    provider: opts.provider,
    url: location.href
  });
  if (seq !== translateSeq) return;
  if (res?.ok) {
    renderSuccess(res, rect, s.targetLang, text);
  } else {
    excluded.add(res?.triedProvider || opts.provider || s.provider);
    renderFailure(res, rect, text);
  }
}

function getSelectionRect() {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const rect = sel.getRangeAt(0).getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return null;
  return { rect, text };
}

// ---------- Listeners ----------

document.addEventListener("mouseup", (e) => {
  if (host && e.composedPath().includes(host)) return;
  if (siteDisabled) return;
  setTimeout(async () => {
    const found = getSelectionRect();
    if (!found) { hide(); return; }
    const s = await getSettings();
    if (s.bubbleMode === "off") return;
    currentText = found.text;
    if (s.bubbleMode === "instant") {
      showBubbleLoading(found.rect);
      translate(found.text, found.rect);
    } else {
      showIcon(found.rect);
    }
  }, 10);
});

document.addEventListener("mousedown", (e) => {
  if (host && e.composedPath().includes(host)) return;
  hide();
});

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") hide();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.action === "translateFromMenu") {
    const text = msg.text || "";
    if (!text) { sendResponse({ ok: false }); return false; }
    const found = getSelectionRect();
    const rect = found?.rect || { left: 40, top: 40, right: 240, bottom: 80, width: 200, height: 40 };
    currentText = text;
    showBubbleLoading(rect);
    translate(text, rect);
    sendResponse({ ok: true });
    return false;
  }
  if (msg?.action === "hotkeyTranslateSelection") {
    // Explicit keyboard intent: translate the current selection and show the
    // bubble even where the passive bubble is off (site-disabled / bubbleMode
    // "off" / "icon"). No selection -> no-op.
    //
    // The background broadcasts this to every frame (all_frames content
    // scripts) and selections persist per-document, so one keypress could
    // translate in several frames at once. Let the focused subframe win and
    // keep unfocused subframes quiet; the top frame acts unless focus sits
    // inside a child frame (it also covers focus being in browser UI).
    const aeTag = document.activeElement ? document.activeElement.tagName.toUpperCase() : "";
    const focusInChildFrame = document.hasFocus() && (aeTag === "IFRAME" || aeTag === "FRAME");
    if ((window !== window.top && !document.hasFocus()) || focusInChildFrame) {
      sendResponse({ ok: true, translated: false });
      return false;
    }
    const found = getSelectionRect();
    if (found) {
      currentText = found.text;
      showBubbleLoading(found.rect);
      translate(found.text, found.rect);
    }
    sendResponse({ ok: true, translated: !!found });
    return false;
  }
  if (msg?.action === "getSelection") {
    const text = (window.getSelection()?.toString() || "").trim();
    sendResponse({ ok: true, text });
    return false;
  }
  return false;
});

chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area !== "local") return;
  if (settings) {
    for (const k in changes) settings[k] = changes[k].newValue;
  }
  if ("popupTheme" in changes) applyBubbleTheme();
  if ("siteDisabled" in changes && siteKey) {
    const map = changes.siteDisabled.newValue || {};
    siteDisabled = !!map[siteKey];
    if (siteDisabled) hide();
  }
});
