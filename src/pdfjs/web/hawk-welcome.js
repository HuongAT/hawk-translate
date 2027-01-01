"use strict";
(function () {
  if (new URLSearchParams(location.search).has("file")) return;

  function build() {
    if (document.getElementById("hawk-welcome")) return;
    const overlay = document.createElement("div");
    overlay.id = "hawk-welcome";

    const card = document.createElement("div");
    card.className = "hawk-welcome-card";

    const h = document.createElement("h2");
    h.textContent = "Open a PDF to translate";

    const p = document.createElement("p");
    p.textContent = "Choose a file from your computer, or drag one onto this window.";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Choose PDF…";
    btn.addEventListener("click", () => {
      const fi = document.getElementById("fileInput");
      if (!fi) return;
      const onChange = () => { overlay.remove(); fi.removeEventListener("change", onChange); };
      fi.addEventListener("change", onChange);
      fi.click();
    });

    card.append(h, p, btn);
    overlay.append(card);
    document.body.append(overlay);

    overlay.addEventListener("dragover", (e) => {
      e.preventDefault();
      overlay.classList.add("dropping");
    });
    overlay.addEventListener("dragleave", () => overlay.classList.remove("dropping"));
    overlay.addEventListener("drop", () => overlay.remove(), { capture: true });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", build);
  } else {
    build();
  }
})();
