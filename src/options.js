"use strict";

const qs = (sel) => document.querySelector(sel);
const qsa = (sel) => document.querySelectorAll(sel);

function send(msg) {
  return new Promise(resolve => {
    chrome.runtime.sendMessage(msg, (res) => {
      const err = chrome.runtime.lastError;
      if (err) resolve({ ok: false, message: err.message });
      else resolve(res);
    });
  });
}

async function refreshBlCacheStats() {
  const res = await send({ action: "bl.cacheStats" });
  qs("#blCacheStats").textContent = res && res.ok
    ? `${res.count} title${res.count === 1 ? "" : "s"} cached.`
    : "Cache unavailable.";
}

function populateTargets(current) {
  const sel = qs("#targetLang");
  sel.replaceChildren();
  for (const { code, name } of globalThis.HAWK_LANGS) {
    const o = document.createElement("option");
    o.value = code; o.textContent = `${name} (${code})`;
    sel.appendChild(o);
  }
  if (current && !Array.from(sel.options).some(o => o.value === current)) {
    const o = document.createElement("option");
    o.value = current; o.textContent = current;
    sel.appendChild(o);
  }
  sel.value = current;
}

function setRadio(name, value) {
  const el = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (el) el.checked = true;
}

async function init() {
  const s = await send({ action: "getSettings" });
  populateTargets(s.targetLang);
  setRadio("bubbleMode", s.bubbleMode);
  setRadio("bubbleStyle", s.bubbleStyle || "classic");
  setRadio("provider", s.provider);
  setRadio("popupTheme", s.popupTheme || "auto");
  qs("#bubbleAutoCloseSec").value = Number.isFinite(s.bubbleAutoCloseSec) ? s.bubbleAutoCloseSec : 9;
  qs("#autoFillSelection").checked = s.autoFillSelection !== false;
  qs("#pdfViewer").checked   = s.pdfViewer === true;
  if (s.pdfViewer === true) {
    const has = await new Promise(r =>
      chrome.permissions.contains({ origins: ["<all_urls>"] }, r));
    if (!has) {
      qs("#pdfViewer").checked = false;
      await save({ pdfViewer: false });
    }
  }
  qs("#deeplKey").value      = s.deeplKey || "";
  qs("#azureKey").value      = s.azureKey || "";
  qs("#azureRegion").value   = s.azureRegion || "";
  qs("#myMemoryEmail").value = s.myMemoryEmail || "";
  qs("#libreEndpoint").value = s.libreEndpoint || "";
  qs("#libreKey").value      = s.libreKey || "";

  qs("#targetLang").addEventListener("change", (e) =>
    save({ targetLang: e.target.value }));
  qsa('input[name="bubbleMode"]').forEach(el =>
    el.addEventListener("change", (e) => save({ bubbleMode: e.target.value })));
  qsa('input[name="bubbleStyle"]').forEach(el =>
    el.addEventListener("change", (e) => save({ bubbleStyle: e.target.value })));
  qs("#bubbleAutoCloseSec").addEventListener("change", (e) => {
    const raw = parseInt(e.target.value, 10);
    const n = Number.isFinite(raw) ? Math.max(0, Math.min(120, raw)) : 9;
    e.target.value = n;
    save({ bubbleAutoCloseSec: n });
  });
  qsa('input[name="provider"]').forEach(el =>
    el.addEventListener("change", (e) => save({ provider: e.target.value })));
  qs("#autoFillSelection").addEventListener("change", (e) =>
    save({ autoFillSelection: e.target.checked }));
  qs("#pdfViewer").addEventListener("change", onPdfViewerToggle);
  qsa('input[name="popupTheme"]').forEach(el =>
    el.addEventListener("change", (e) => save({ popupTheme: e.target.value })));
  for (const id of ["deeplKey", "azureKey", "azureRegion", "myMemoryEmail", "libreKey"]) {
    qs("#" + id).addEventListener("change", (e) =>
      save({ [id]: e.target.value.trim() }));
  }
  qs("#libreEndpoint").addEventListener("change", onLibreEndpointChange);

  qs("#historyEnabled").checked = s.historyEnabled !== false;
  qs("#historyRetentionDays").value = String(Number.isFinite(s.historyRetentionDays) ? s.historyRetentionDays : 30);
  qs("#historyMaxEntries").value = String(Number.isFinite(s.historyMaxEntries) ? s.historyMaxEntries : 2000);
  qs("#historyEnabled").addEventListener("change", (e) =>
    save({ historyEnabled: e.target.checked }));
  qs("#historyRetentionDays").addEventListener("change", (e) => {
    save({ historyRetentionDays: parseInt(e.target.value, 10) || 0 });
    send({ action: "history.prune" }).then(refreshHistory);
  });
  qs("#historyMaxEntries").addEventListener("change", (e) => {
    save({ historyMaxEntries: parseInt(e.target.value, 10) || 0 });
    send({ action: "history.prune" }).then(refreshHistory);
  });

  qs("#savedWordsEnabled").checked = s.savedWordsEnabled !== false;
  qs("#savedWordsEnabled").addEventListener("change", (e) =>
    save({ savedWordsEnabled: e.target.checked }));

  qs("#ytSubsEnabled").checked = s.ytSubsEnabled !== false;
  qs("#ytSubsEnabled").addEventListener("change", (e) =>
    save({ ytSubsEnabled: e.target.checked }));

  qs("#blEnabled").checked = s.blEnabled !== false;
  qs("#blEnabled").addEventListener("change", (e) =>
    save({ blEnabled: e.target.checked }));
  refreshBlCacheStats();
  qs("#blCacheClear").addEventListener("click", async () => {
    await send({ action: "bl.cacheClear" });
    refreshBlCacheStats();
  });

  initHistoryUi();
  initSavedWordsUi();
  renderDisabledSites();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && "siteDisabled" in changes) renderDisabledSites();
    if (area === "local" && "historyEnabled" in changes) {
      qs("#historyEnabled").checked = changes.historyEnabled.newValue !== false;
    }
  });
}

// ---------- Translation history ----------

const PAGE_SIZE = 200;
let historyState = {
  filter: { search: "", sites: [], levels: ["word", "phrase", "sentence"], fromTimestamp: 0 },
  loaded: 0,
  total: 0,
  allSites: []
};

function initHistoryUi() {
  qs("#historySearch").addEventListener("input", debounce(onFilterChange, 200));
  qs("#historyDateRange").addEventListener("change", onFilterChange);
  document.querySelectorAll(".history-level").forEach(cb =>
    cb.addEventListener("change", onFilterChange));

  qs("#historySitesSelect").addEventListener("change", onFilterChange);

  qs("#historyExportFormat").addEventListener("change", refreshHistoryCounts);
  qs("#historyClearScope").addEventListener("change", refreshHistoryCounts);
  qs("#historyExportBtn").addEventListener("click", () =>
    doExport(qs("#historyExportFormat").value));
  qs("#historyClearBtn").addEventListener("click", () =>
    doClear(qs("#historyClearScope").value));

  qs("#historyLoadMore").addEventListener("click", loadMoreHistory);

  refreshHistory();
}

function debounce(fn, ms) {
  let t = null;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
}


function readCurrentFilter() {
  const search = qs("#historySearch").value.trim();
  const levels = Array.from(qsa(".history-level"))
    .filter(cb => cb.checked).map(cb => cb.value);
  const days = parseInt(qs("#historyDateRange").value, 10) || 0;
  const fromTimestamp = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const sites = activeSiteSelection();
  return { search, levels, fromTimestamp, sites };
}

function onFilterChange() {
  historyState.filter = readCurrentFilter();
  historyState.loaded = 0;
  refreshHistory();
}

async function refreshHistory() {
  const sitesRes = await send({ action: "history.distinctSites" });
  historyState.allSites = sitesRes?.sites || [];
  renderSiteOptions();

  historyState.filter = readCurrentFilter();
  await loadInitialPage();
  await refreshHistoryCounts();
  await refreshHistoryUsage();
}

function renderSiteOptions() {
  const row = qs("#historySitesRow");
  const sel = qs("#historySitesSelect");
  if (!historyState.allSites.length) {
    row.hidden = true;
    sel.replaceChildren(new Option("All sites", ""));
    sel.value = "";
    return;
  }
  row.hidden = false;

  const prev = sel.value;
  sel.replaceChildren();
  sel.appendChild(new Option("All sites", ""));
  for (const site of historyState.allSites) sel.appendChild(new Option(site, site));
  sel.value = historyState.allSites.includes(prev) ? prev : "";
}

function activeSiteSelection() {
  const v = qs("#historySitesSelect").value;
  return v ? [v] : [];
}

async function loadInitialPage() {
  const tbody = qs("#historyTbody");
  tbody.replaceChildren();
  historyState.loaded = 0;
  await loadMoreHistory();
}

async function loadMoreHistory() {
  const filter = historyState.filter;
  const res = await send({
    action: "history.list",
    filter,
    opts: { limit: PAGE_SIZE, offset: historyState.loaded }
  });
  const items = res?.items || [];
  const tbody = qs("#historyTbody");
  for (const item of items) tbody.appendChild(makeHistoryRow(item));
  historyState.loaded += items.length;
  updateLoadMoreVisibility(items.length);
  updateEmptyState();
}

function updateLoadMoreVisibility(lastBatchLen) {
  const btn = qs("#historyLoadMore");
  btn.hidden = lastBatchLen < PAGE_SIZE;
}

function updateEmptyState() {
  const hasRows = historyState.loaded > 0;
  qs("#historyEmpty").hidden = hasRows;
  qs("#historyTable").hidden = !hasRows;
}

function makeHistoryRow(item) {
  const tr = document.createElement("tr");
  const tds = [
    cell("col-text", item.text),
    cell("col-translation", item.translation),
    cell("col-site", item.siteKey || ""),
    cell("col-level", item.level || ""),
    cell("col-seen", String(item.seenCount || 1)),
    cell("col-date", formatDate(item.lastSeenAt))
  ];
  const tdAction = document.createElement("td");
  const del = document.createElement("button");
  del.type = "button";
  del.className = "row-delete";
  del.title = "Delete";
  del.setAttribute("aria-label", "Delete entry");
  del.textContent = "×";
  del.addEventListener("click", () => deleteHistoryRow(item.id, tr));
  tdAction.appendChild(del);
  tr.append(...tds, tdAction);
  return tr;
}

function cell(cls, text) {
  const td = document.createElement("td");
  td.className = cls;
  td.textContent = text == null ? "" : String(text);
  return td;
}

function formatDate(ts) {
  if (!ts) return "";
  try { return new Date(ts).toLocaleString(); } catch { return ""; }
}

async function deleteHistoryRow(id, tr) {
  await send({ action: "history.deleteById", id });
  tr.remove();
  historyState.loaded = Math.max(0, historyState.loaded - 1);
  await refreshHistoryCounts();
  await refreshHistoryUsage();
  updateEmptyState();
}

async function refreshHistoryCounts() {
  const filter = historyState.filter;
  const matching = await send({ action: "history.count", filter });
  const matchCount = matching?.count || 0;
  historyState.total = matchCount;

  const usageRes = await send({ action: "history.estimateUsage" });
  const totalAll = usageRes?.entries || 0;

  const scopeSel = qs("#historyClearScope");
  const matchingOpt = scopeSel.querySelector("option[value='matching']");
  matchingOpt.textContent =
    `Matching ${matchCount.toLocaleString()} ${matchCount === 1 ? "entry" : "entries"}`;
  matchingOpt.disabled = matchCount === 0;
  if (matchCount === 0 && scopeSel.value === "matching") scopeSel.value = "all";

  const exportBtn = qs("#historyExportBtn");
  exportBtn.textContent =
    `Export ${matchCount.toLocaleString()} ${matchCount === 1 ? "entry" : "entries"}`;
  exportBtn.disabled = matchCount === 0;

  const clearBtn = qs("#historyClearBtn");
  const effective = scopeSel.value === "matching" ? matchCount : totalAll;
  clearBtn.disabled = effective === 0;
  clearBtn.textContent = scopeSel.value === "all" ? "Clear all" : "Clear";
}

async function refreshHistoryUsage() {
  const res = await send({ action: "history.estimateUsage" });
  if (!res || res.ok === false) return;
  const entries = res.entries || 0;
  let line = `Storing ${entries.toLocaleString()} ${entries === 1 ? "entry" : "entries"}`;
  if (res.usageBytes) {
    line += ` · ~${formatBytes(res.usageBytes)} used`;
    if (res.quotaBytes) line += ` of ~${formatBytes(res.quotaBytes)} available`;
  }
  line += ".";
  qs("#historyUsage").textContent = line;
}

function formatBytes(b) {
  if (b < 1024) return b + " B";
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + " KB";
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(1) + " MB";
  return (b / 1024 / 1024 / 1024).toFixed(2) + " GB";
}

// Trigger a browser download of exported text. Shared by history and
// saved-words exports — same format -> extension/MIME mapping for both.
function downloadExport(text, format, filenameBase) {
  const ext = format === "tsv-anki" ? "tsv"
            : format === "csv-excel" ? "csv"
            : format === "markdown" ? "md"
            : format === "txt" ? "txt"
            : "json";
  const mime = format === "json" ? "application/json"
             : format === "markdown" ? "text/markdown"
             : "text/plain";
  const dateStr = new Date().toISOString().slice(0, 10);
  const blob = new Blob([text || ""], { type: mime + ";charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${filenameBase}-${dateStr}.${ext}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 500);
}

async function doExport(format) {
  const res = await send({ action: "history.exportFiltered", format, filter: historyState.filter });
  if (!res?.ok) {
    showToast("Export failed");
    return;
  }
  downloadExport(res.text, format, "hawk-translate-history");
  showToast(`Exported ${historyState.total} ${historyState.total === 1 ? "entry" : "entries"}`);
}

async function doClear(which) {
  if (which === "all") {
    if (!confirm("Clear ALL translation history? This cannot be undone.")) return;
    await send({ action: "history.clearAll" });
    showToast("Cleared all history");
  } else {
    const n = historyState.total;
    if (n === 0) { showToast("Nothing to clear"); return; }
    if (!confirm(`Clear ${n} matching ${n === 1 ? "entry" : "entries"}? This cannot be undone.`)) return;
    const res = await send({ action: "history.deleteMatching", filter: historyState.filter });
    showToast(`Cleared ${res?.deleted || 0} entries`);
  }
  await refreshHistory();
}

// ---------- Saved words / flash cards ----------

const CARDS_PAGE_SIZE = 200;
let cardsState = { search: "", loaded: 0, matching: 0, total: 0, learned: 0, due: 0 };

function initSavedWordsUi() {
  qs("#reviewNowBtn").addEventListener("click", () =>
    chrome.tabs.create({ url: chrome.runtime.getURL("review.html") }));
  qs("#cardsSearch").addEventListener("input", debounce(() => {
    cardsState.search = qs("#cardsSearch").value.trim();
    refreshSavedWords();
  }, 200));
  qs("#cardsLoadMore").addEventListener("click", loadMoreCards);
  qs("#cardsExportBtn").addEventListener("click", () =>
    doCardsExport(qs("#cardsExportFormat").value));
  qs("#cardsClearBtn").addEventListener("click", doCardsClear);
  refreshSavedWords();
}

async function refreshSavedWords() {
  qs("#cardsTbody").replaceChildren();
  cardsState.loaded = 0;
  const dueRes = await send({ action: "cards.dueCount" });
  cardsState.due = (dueRes && dueRes.count) || 0;
  await loadMoreCards();
}

async function loadMoreCards() {
  const res = await send({
    action: "cards.query",
    search: cardsState.search,
    offset: cardsState.loaded,
    limit: CARDS_PAGE_SIZE
  });
  const items = (res && res.items) || [];
  cardsState.matching = (res && res.matching) || 0;
  cardsState.total = (res && res.total) || 0;
  cardsState.learned = (res && res.learned) || 0;
  const tbody = qs("#cardsTbody");
  for (const card of items) tbody.appendChild(makeCardRow(card));
  cardsState.loaded += items.length;
  renderCardsControls();
}

function renderCardsControls() {
  const { total, matching, learned, due, loaded } = cardsState;
  const hasRows = loaded > 0;
  qs("#cardsTable").hidden = !hasRows;
  qs("#cardsLoadMore").hidden = loaded >= matching;
  const empty = qs("#cardsEmpty");
  empty.hidden = hasRows;
  if (!hasRows) {
    empty.textContent = total === 0
      ? "No saved words yet. Tap the ☆ on any translation to add one."
      : "No saved words match your search.";
  }
  qs("#reviewNowBtn").disabled = total === 0;
  qs("#cardsExportBtn").disabled = matching === 0;
  qs("#cardsClearBtn").disabled = total === 0;
  qs("#cardsExportBtn").textContent =
    `Export ${matching.toLocaleString()} ${matching === 1 ? "word" : "words"}`;

  let stat = total
    ? `${total.toLocaleString()} saved ${total === 1 ? "word" : "words"}`
    : "No saved words yet";
  if (due) stat += ` · ${due} due now`;
  if (learned) stat += ` · ${learned.toLocaleString()} learned`;
  stat += ".";
  qs("#savedWordsStat").textContent = stat;
}

function makeCardRow(card) {
  const tr = document.createElement("tr");
  const langs = `${hawkLangName(card.from)} → ${hawkLangName(card.to)}`;
  const now = Date.now();
  const dueText = card.learnedAt ? "—"
    : !card.due || card.due <= now ? "Due now"
    : formatDate(card.due);
  const tds = [
    cell("col-text", card.text),
    cell("col-translation", card.translation),
    cell("col-site", langs),
    cell("col-box", card.learnedAt ? "Learned" : `Box ${card.box || 1}`),
    cell("col-due", dueText)
  ];
  const tdAction = document.createElement("td");
  const del = document.createElement("button");
  del.type = "button";
  del.className = "row-delete";
  del.title = "Remove from saved words";
  del.setAttribute("aria-label", "Remove saved word");
  del.textContent = "×";
  del.addEventListener("click", () => deleteCardRow(card.dedupkey, tr));
  tdAction.appendChild(del);
  tr.append(...tds, tdAction);
  return tr;
}

async function deleteCardRow(dedupkey, tr) {
  await send({ action: "cards.remove", dedupkey });
  tr.remove();
  await refreshSavedWords();
}

async function doCardsExport(format) {
  const res = await send({ action: "cards.export", format, search: cardsState.search });
  if (!res?.ok) { showToast("Export failed"); return; }
  downloadExport(res.text, format, "hawk-translate-saved-words");
  showToast(`Exported ${cardsState.matching} ${cardsState.matching === 1 ? "word" : "words"}`);
}

async function doCardsClear() {
  if (!confirm("Remove ALL saved words? This cannot be undone.")) return;
  await send({ action: "cards.clearAll" });
  showToast("Cleared saved words");
  await refreshSavedWords();
}

function renderDisabledSites() {
  chrome.storage.local.get("siteDisabled", (data) => {
    if (chrome.runtime.lastError) return;
    const map = (data && data.siteDisabled) || {};
    const keys = Object.keys(map).filter(k => map[k]).sort();
    const ul = qs("#disabledSites");
    const empty = qs("#noDisabledSites");
    ul.replaceChildren();
    empty.hidden = keys.length > 0;
    for (const key of keys) {
      const li = document.createElement("li");
      li.className = "site-row";
      const name = document.createElement("span");
      name.className = "site-name";
      name.textContent = key;
      const rm = document.createElement("button");
      rm.type = "button";
      rm.className = "site-remove";
      rm.setAttribute("aria-label", `Remove ${key}`);
      rm.title = `Remove ${key}`;
      rm.textContent = "×";
      rm.addEventListener("click", () => removeDisabledSite(key));
      li.append(name, rm);
      ul.appendChild(li);
    }
  });
}

function removeDisabledSite(key) {
  chrome.storage.local.get("siteDisabled", (data) => {
    if (chrome.runtime.lastError) return;
    const map = (data && data.siteDisabled) || {};
    delete map[key];
    chrome.storage.local.set({ siteDisabled: map });
  });
}

async function onPdfViewerToggle(e) {
  const checked = e.target.checked;
  if (checked) {
    const granted = await new Promise(r =>
      chrome.permissions.request({ origins: ["<all_urls>"] }, r));
    if (!granted) {
      e.target.checked = false;
      showToast("Permission denied; PDF viewer stays off.");
      return;
    }
  }
  await save({ pdfViewer: checked });
}

async function onLibreEndpointChange(e) {
  const endpoint = e.target.value.trim();
  if (!endpoint) { await save({ libreEndpoint: "" }); return; }
  try {
    const u = new URL(endpoint);
    const origin = `${u.protocol}//${u.hostname}/*`;
    const hasKnown = ["https://libretranslate.com/*"].includes(origin);
    if (!hasKnown) {
      const has = await new Promise(r =>
        chrome.permissions.contains({ origins: [origin] }, r));
      if (!has) {
        const granted = await new Promise(r =>
          chrome.permissions.request({ origins: [origin] }, r));
        if (!granted) {
          showToast("Endpoint saved, but host permission was denied.");
        }
      }
    }
  } catch {
    showToast("Invalid URL; endpoint saved anyway.");
  }
  await save({ libreEndpoint: endpoint });
}

let toastTimer = null;
async function save(values) {
  const res = await send({ action: "setSettings", values });
  showToast(res?.ok ? "Saved" : (res?.message || "Save failed"));
}

function showToast(text) {
  const t = qs("#toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 1400);
}

document.addEventListener("DOMContentLoaded", init);
