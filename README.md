# Hawk Translate

A small, private translation extension for Firefox, Chrome and Edge. Select text on any page to translate it, watch videos with two subtitle languages at once, practise dictation on real video lines, and review saved words as flash cards.

**Install:** [Firefox](https://addons.mozilla.org/en-US/firefox/addon/hawk-translate/) · [Chrome](https://chromewebstore.google.com/detail/hawk-translate/eomdhibmjbngkoamipfhkelfakobmpgo) · [Edge](https://microsoftedge.microsoft.com/addons/detail/hawk-translate/gflfiefmoehbmjgkadphdgachogngido) · [Website](https://huongat.github.io/hawk-translate/) · [Privacy policy](https://huongat.github.io/hawk-translate/privacy.html)

## Features

- Translation bubble, toolbar popup, right-click menu and keyboard shortcut
- Bilingual subtitles on YouTube, Netflix, Prime Video and LinkedIn Learning
- Dictation practice on YouTube, Prime Video and LinkedIn Learning
- Saved words with spaced-repetition review, and a local history
- Providers: Google (default), MyMemory, DeepL, Azure, LibreTranslate
- No analytics and no accounts; settings, history and saved words stay on your device

## Build and try it

You need `bash` and `zip`, plus [`gjs`](https://gjs.guide/) to run the tests (`sudo apt install gjs zip` on Ubuntu). There is nothing to install with npm.

```sh
./build.sh                 # run the tests, build all three
./build.sh --skip-tests    # build without gjs
```

Then load the build:

- **Chrome / Edge:** open `chrome://extensions` or `edge://extensions`, turn on Developer mode, choose **Load unpacked** and pick `dist/chrome` or `dist/edge`.
- **Firefox:** open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on** and pick `dist/firefox/manifest.json`.

After an edit, run the build again, reload the extension, and refresh the page you are testing on.

## Where things are

| Folder | Contents |
|---|---|
| `src/` | Code shared by every browser. Most changes belong here. |
| `src/core/` | Subtitle engine: pairing, overlay, machine translation, dictation |
| `src/sites/` | Netflix, Prime Video and LinkedIn Learning support |
| `src/lib/` | Translation providers, speech, history, saved words |
| `src/pdfjs/` | Bundled Mozilla PDF.js; its changes are listed in `platform/firefox/pdfjs/UPSTREAM.md` |
| `platform/firefox/`, `platform/chromium/` | What differs: manifest, `background.js`, icons |
| `test/` | Tests, run with `gjs test/<name>.test.js` from the repo root |
| `docs/` | Website, privacy policy, store listings |

## Contributing

Bug reports, translations and code are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md). Please report security problems privately, as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). The bundled PDF.js is Apache-2.0 ([LICENSE-pdfjs](src/LICENSE-pdfjs)), and its fonts and decoders carry their own licenses beside them.

Hawk Translate is an independent project. It is not affiliated with Google, Microsoft, DeepL, MyMemory, or the video sites it supports.
