"use strict";

// TTS audio player. Lives in an offscreen document because the MV3 service
// worker can't play audio, and content-script <audio> elements are subject
// to the host page's CSP (a strict media-src blocks data: MP3s). The
// background creates this document on demand and relays "playTTSAudio"
// requests here as "offscreenPlayTTS".

let current = null;

// Report "stopped" ourselves: clearing src runs the media load algorithm,
// which drops the still-queued pause event, so the only event the element
// would fire is "error" — and lib/tts.js treats a failure as "fall back to
// speechSynthesis", talking over whoever just took the player.
function stopCurrent() {
  if (current) {
    const audio = current;
    current = null;
    if (audio.hawkFinish) audio.hawkFinish({ ok: true, stopped: true });
    try { audio.pause(); } catch {}
    try { audio.src = ""; } catch {}
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.action === "offscreenPlayTTS") {
    stopCurrent();
    const audio = new Audio("data:audio/mpeg;base64," + msg.audio);
    current = audio;
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (current === audio) current = null;
      sendResponse(res);
    };
    audio.hawkFinish = finish;
    audio.onended = () => finish({ ok: true });
    // A pause fires at the natural end of the media too, BEFORE "ended" —
    // only a pause short of the end means someone stopped us. Reporting the
    // end as "stopped" made lib/tts.js drop every chunk after the first.
    audio.onpause = () => finish(audio.ended ? { ok: true } : { ok: true, stopped: true });
    audio.onerror = () => finish({ ok: false, message: "audio failed" });
    audio.play().catch(e => finish({ ok: false, message: e.message || String(e) }));
    return true;
  }

  if (msg.action === "offscreenStopTTS") {
    stopCurrent();
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
