"use strict";
(function () {
  var raw = location.hash.slice(1);
  if (!raw) { location.replace("web/viewer.html"); return; }
  try { raw = decodeURIComponent(raw); } catch (e) { /* leave as-is */ }
  location.replace("web/viewer.html?file=" + encodeURIComponent(raw));
})();
