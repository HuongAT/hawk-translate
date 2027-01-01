"use strict";

// Single source of truth for the storage key used by per-site enable/disable.
// fromUrl(url) returns the registrable domain (no leading "www."), or null
// when the URL has no meaningful key (chrome://, about:, file://, etc.).

(function (root) {
  const TWO_PART_SUFFIXES = new Set([
    "co.uk", "co.jp", "co.kr", "co.nz", "co.za",
    "com.au", "com.br", "com.cn", "com.mx", "com.tr", "com.vn",
    "ac.uk", "gov.uk", "org.uk", "ne.jp", "or.jp"
  ]);

  function fromHost(host) {
    if (!host) return null;
    if (host.startsWith("www.")) host = host.slice(4);
    if (!host) return null;
    if (host.includes(":") || /^[\d.]+$/.test(host)) return host;
    const parts = host.split(".").filter(Boolean);
    if (parts.length <= 2) return parts.join(".");
    const last2 = parts.slice(-2).join(".");
    if (TWO_PART_SUFFIXES.has(last2)) return parts.slice(-3).join(".");
    return last2;
  }

  function fromUrl(url) {
    if (!url) return null;
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.pathname && u.pathname.indexOf("/pdfjs/web/viewer.html") !== -1) {
      const file = u.searchParams.get("file");
      if (file) return fromUrl(file);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return fromHost(u.hostname);
  }

  root.HawkSiteKey = { fromHost, fromUrl };
})(typeof self !== "undefined" ? self : globalThis);
