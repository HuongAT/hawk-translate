"use strict";

// Shared "save to study list" star toggle, used by both the in-page selection
// bubble (content.js) and the toolbar popup (popup.js). Given a <button>, the
// card payload, and a chrome.runtime sendMessage-style function, it wires the
// saved-state glyph and the save/remove click handler.
//
//   payload: { text, translation, from, to, dict }
//   send:    (msg) => Promise<response>  (popup's send / content's sendMsg)
//
// `from` is the detected/selected source language; the background derives the
// card's identity from text|from|to (the same dedupkey history uses). Keying on
// the source language means the rare case of auto-detect classifying identical
// text differently could create a second card — accepted on purpose, since the
// alternative (key on text|to only) would merge homographs from different
// source languages into one card, which is worse for a vocabulary tool.
//
// Uses btn.onclick (not addEventListener) so re-wiring the same element across
// renders replaces the handler instead of stacking duplicates.

(function (root) {
  function wire(btn, payload, send) {
    const { text, from, to } = payload;
    // The initial cards.has probe is async and unsequenced against re-wires
    // (the popup reuses one #saveWord button across translations) and against
    // user clicks: each wire and each click takes a fresh epoch on the
    // button, and a probe reply from an older epoch is dropped instead of
    // overwriting newer state.
    const epoch = (btn._hawkStarEpoch = (btn._hawkStarEpoch || 0) + 1);
    let saved = false;
    const setState = (on) => {
      saved = on;
      btn.textContent = on ? "★" : "☆";
      btn.classList.toggle("on", on);
      btn.title = on ? "Saved — click to remove" : "Save word";
    };
    setState(false);
    send({ action: "cards.has", text, from, to })
      .then(r => { if (btn._hawkStarEpoch === epoch && r && r.ok) setState(!!r.saved); });
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      btn._hawkStarEpoch++; // the user decided; a late probe reply is stale now
      if (saved) {
        setState(false);
        send({ action: "cards.remove", text, from, to });
      } else {
        setState(true);
        send({
          action: "cards.save",
          text, translation: payload.translation, from, to, dict: payload.dict
        });
      }
    };
  }

  root.HawkSaveStar = { wire };
})(typeof self !== "undefined" ? self : globalThis);
