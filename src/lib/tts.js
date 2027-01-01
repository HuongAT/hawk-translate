"use strict";

// Shared TTS helper.
//   - Primary path: fetch MP3 from Google's unofficial TTS endpoint (via
//     background, to bypass CORS in content scripts) and play it through
//     an <Audio> element. Natural-sounding voices. Text longer than the
//     endpoint's 200-char limit is split into sentence-sized chunks and
//     the MP3s are played back to back, so long selections keep the
//     correct target-language voice instead of dropping to the fallback.
//     In-page playback is subject to the host page's CSP in Chromium — a
//     strict media-src blocks data: MP3s — so when the <Audio> element
//     errors, playback retries in an extension context via the background
//     ("playTTSAudio": event-page <Audio> on Firefox, offscreen document
//     on Chrome/Edge), which page CSP cannot touch.
//   - Fallback: the browser's speechSynthesis (OS-provided local TTS),
//     with an explicit voice matched to the requested language — relying
//     on u.lang alone makes browsers with no matching voice read the text
//     with their default (usually English) voice.
// Google-Translate-style slow-repeat:
//   Click 1 on text X       -> normal speed
//   Click 2 on same text X  -> slow (Google ttsspeed=0.24, or rate 0.7 fallback)
//   Click 3 on same text X  -> back to normal
// Resets when the text changes or after 30s of inactivity.

(function() {
  const REPEAT_WINDOW_MS = 30000;
  const GOOGLE_TTS_CHAR_LIMIT = 200;

  let lastText = "";
  let lastSlow = false;
  let lastTime = 0;
  let currentAudio = null;
  let playSeq = 0;
  let localAudioBlocked = false; // page CSP rejected a data: MP3 this utterance; relay its remaining chunks via the background (re-probed on the next click)
  let remotePlaying = false;

  // Chromium populates getVoices() asynchronously; touch it early so the
  // list is ready by the time the fallback needs to match a voice.
  try { if (typeof speechSynthesis !== "undefined") speechSynthesis.getVoices(); } catch {}

  function stop() {
    playSeq++;
    if (currentAudio) {
      try { currentAudio.pause(); } catch {}
      try { currentAudio.src = ""; } catch {}
      currentAudio = null;
    }
    if (remotePlaying) {
      remotePlaying = false;
      try {
        chrome.runtime.sendMessage({ action: "stopTTSAudio" }, () => { void chrome.runtime.lastError; });
      } catch {}
    }
    if (typeof speechSynthesis !== "undefined") {
      try { speechSynthesis.cancel(); } catch {}
    }
  }

  // Split into chunks of at most `limit` chars, preferring sentence ends,
  // then clause punctuation, then whitespace; hard cut as a last resort.
  function splitChunks(text, limit) {
    const BOUNDARIES = [
      /[.!?…。！？]["'”’)\]]*\s+/g,
      /[,;:、，；：]\s*/g,
      /\s+/g
    ];
    const chunks = [];
    let rest = text.trim();
    while (rest.length > limit) {
      let cut = 0;
      for (const re of BOUNDARIES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(rest))) {
          const end = m.index + m[0].length;
          if (end > limit) break;
          if (end > cut) cut = end;
        }
        if (cut > 0) break;
      }
      if (cut === 0) cut = limit;
      chunks.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) chunks.push(rest);
    return chunks.filter(Boolean);
  }

  function fetchTTSViaBackground(text, lang, slow) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(
          { action: "fetchTTS", text, lang, slow },
          (res) => {
            const err = chrome.runtime.lastError;
            if (err) resolve(null); else resolve(res);
          }
        );
      } catch {
        resolve(null);
      }
    });
  }

  // One element is reused across a multi-chunk playback: the user's click
  // "unlocks" it, and re-playing an already-played element sidesteps
  // autoplay rejections that a fresh Audio would hit once the click's
  // transient activation has expired.
  function playAudio(b64) {
    return new Promise((resolve, reject) => {
      const audio = currentAudio || new Audio();
      currentAudio = audio;
      audio.onended = () => resolve(true);
      // Resolve false on pause so the caller can tell an interruption from
      // completion: stop() pauses the element (the chunk loop notices its
      // stale sequence number and bails), and an external pause — media
      // hardware key, OS media session — must not be mistaken for "chunk
      // finished" or the loop would skip ahead. A pause fired at the natural
      // end of the media still counts as completion.
      audio.onpause = () => resolve(!!audio.ended);
      audio.onerror = () => reject(new Error("audio failed"));
      audio.src = "data:audio/mpeg;base64," + b64;
      audio.play().catch(reject);
    });
  }

  // Extension-context playback (event page on Firefox, offscreen document
  // on Chrome/Edge). Resolves true when the audio played to completion,
  // false when the shared player stopped it early — e.g. another tab's TTS
  // preempted it; advancing to our next chunk would steal the player back
  // and the two tabs would ping-pong interleaved audio.
  function playViaBackground(b64) {
    return new Promise((resolve, reject) => {
      try {
        remotePlaying = true;
        chrome.runtime.sendMessage({ action: "playTTSAudio", audio: b64 }, (res) => {
          const err = chrome.runtime.lastError;
          if (err || !res || !res.ok) {
            reject(new Error((res && res.message) || (err && err.message) || "playback failed"));
          } else {
            if (res.stopped) remotePlaying = false; // someone else owns the player now
            resolve(!res.stopped);
          }
        });
      } catch (e) {
        reject(e);
      }
    });
  }

  // Plays one chunk; resolves true when it played to completion, false when
  // playback was paused or stopped before the end.
  async function playChunk(b64, seq) {
    if (!localAudioBlocked) {
      try {
        return await playAudio(b64);
      } catch {
        currentAudio = null;
        // A rejection caused by stop() — its pause + src reset aborts a
        // pending play() — is a cancellation, not page CSP: don't misdiagnose
        // it, and never replay a stale chunk through the background.
        if (seq !== playSeq) return false;
        localAudioBlocked = true;
      }
    }
    return playViaBackground(b64);
  }

  async function speak(text, lang) {
    if (!text) return;
    stop();
    const seq = ++playSeq;
    // Re-probe in-page playback each utterance: a one-off failure (autoplay
    // timing, decode) must not route this tab through the background forever.
    localAudioBlocked = false;
    const now = Date.now();
    const sameText = text === lastText;
    const within = (now - lastTime) < REPEAT_WINDOW_MS;
    const slow = (sameText && within) ? !lastSlow : false;
    lastText = text;
    lastSlow = slow;
    lastTime = now;

    const chunks = splitChunks(text, GOOGLE_TTS_CHAR_LIMIT);
    for (let i = 0; i < chunks.length; i++) {
      const res = await fetchTTSViaBackground(chunks[i], lang, slow);
      if (seq !== playSeq) return;
      if (!res?.ok || !res.audio) {
        fallbackSpeak(chunks.slice(i).join(" "), lang, slow);
        return;
      }
      let done;
      try {
        done = await playChunk(res.audio, seq);
      } catch {
        if (seq !== playSeq) return;
        fallbackSpeak(chunks.slice(i).join(" "), lang, slow);
        return;
      }
      if (seq !== playSeq) return;
      if (!done) return; // paused mid-chunk — honor it, don't skip ahead
    }
    remotePlaying = false;
    if (currentAudio) {
      try { currentAudio.src = ""; } catch {}
      currentAudio = null;
    }
  }

  function pickVoice(lang) {
    if (!lang || typeof speechSynthesis === "undefined") return null;
    let voices = [];
    try { voices = speechSynthesis.getVoices() || []; } catch {}
    const want = lang.toLowerCase().replace("_", "-");
    const base = want.split("-")[0];
    let exact = null, baseMatch = null;
    for (const v of voices) {
      const vl = (v.lang || "").toLowerCase().replace("_", "-");
      if (!exact && vl === want) exact = v;
      if (!baseMatch && vl.split("-")[0] === base) baseMatch = v;
    }
    return exact || baseMatch;
  }

  function fallbackSpeak(text, lang, slow) {
    if (typeof speechSynthesis === "undefined") return;
    const u = new SpeechSynthesisUtterance(text);
    if (lang) {
      u.lang = lang;
      const voice = pickVoice(lang);
      if (voice) u.voice = voice;
    }
    u.rate = slow ? 0.7 : 1.0;
    speechSynthesis.speak(u);
  }

  globalThis.HawkTTS = { speak, stop };
})();
