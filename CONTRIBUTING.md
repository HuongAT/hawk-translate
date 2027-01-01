# Contributing to Hawk Translate

Thank you for helping! For anything bigger than a small fix, please open an issue first so we can agree on the idea before you spend time on it.

## Making a change

1. Fork the repo and create a branch.
2. Edit `src/`. Only edit `platform/` for something that truly differs between browsers; a change to one `background.js` usually needs the same change in the other.
3. Run `./build.sh` and try the result in a browser (see the [README](README.md#build-and-try-it)).
4. Open a pull request. Say what changed, why, and which browsers and sites you tested.

Keep each pull request to one topic. Don't change the version number; the maintainer does that at release time.

## Rules

- **Your own work only.** Don't copy code, icons or text from Google Translate or any other extension.
- **No tracking.** No analytics, no telemetry, and no new server contacted without discussing it first.
- **No remote or minified code.** Everything the extension runs must be readable in this repo.
- **New permissions need a reason.** Explain in the issue why the feature can't work without one.
- **Privacy text stays true.** If a change affects what data is sent where, update `docs/privacy.html` too.
- **Add a test** for a bug fix in `src/core/` or `src/lib/` when you can. It should fail without your fix.
- **Don't edit `src/pdfjs/`** except to update PDF.js, and record any change in `platform/firefox/pdfjs/UPSTREAM.md`.

Code is plain JavaScript with no framework and no build tools beyond `build.sh`. Match the style of the file you are editing.

## Translations

Store names and descriptions are in `src/_locales/<language>/messages.json`, and store listings are in `docs/store-listings/`. Corrections from native speakers are very welcome.

## License

By contributing, you agree that your work is released under the project's [MIT license](LICENSE).
