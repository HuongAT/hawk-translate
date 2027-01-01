This add-on bundles Mozilla PDF.js v6.5.438, sourced from
https://github.com/mozilla/pdf.js/releases/tag/v6.5.438
(pdfjs-6.5.438-dist.zip, modern build).

Modifications from upstream:
1. pdfjs/web/viewer.mjs — added 3 lines to validateFileURL() to permit
   the cross-origin file load when the viewer is running from a
   moz-extension:// or chrome-extension:// origin (required because the
   viewer is now served by the add-on and fetches the original PDF URL).
   Diff:

       const viewerOrigin = URL.parse(window.location)?.origin || "null";
       if (HOSTED_VIEWER_ORIGINS.has(viewerOrigin)) {
         return;
       }
   +   if (viewerOrigin.startsWith("moz-extension://") ||
   +       viewerOrigin.startsWith("chrome-extension://")) {
   +     return;
   +   }

2. pdfjs/web/viewer.html — appended <link>/<script> tags to load
   ../../content.css, ../../lib/tts.js, ../../content.js (the
   selection-to-translate bubble) and hawk-welcome.css/js (the empty-viewer
   onboarding overlay). No upstream behavior changed.

3. pdfjs/web/viewer.html — in the Content-Security-Policy <meta> that
   upstream ships since 6.x, style-src is 'self' 'unsafe-inline' instead of
   'self'. The selection-to-translate bubble (content.js) styles itself with
   a <style> element inside its shadow root, which 'self' alone blocks,
   leaving the bubble unstyled. Nothing else in the policy is changed.

4. Removed from the dist for size: *.map source-map files, LICENSE
   (kept at the add-on root as LICENSE-pdfjs),
   compressed.tracemonkey-pldi-09.pdf (sample), debugger.css, debugger.mjs.

All other files under pdfjs/web/ and pdfjs/build/ are byte-identical to
the upstream release.
