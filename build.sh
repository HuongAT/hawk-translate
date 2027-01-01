#!/usr/bin/env bash
# Build the Firefox, Chrome and Edge extensions.
#
#   ./build.sh                 run the tests, build all three
#   ./build.sh firefox chrome  build only the named targets
#   ./build.sh --skip-tests    don't run test/*.test.js first
#
# Each build is src/ plus one platform/ folder:
#   dist/firefox/   src + platform/firefox
#   dist/chrome/    src + platform/chromium
#   dist/edge/      src + platform/chromium
# Load those folders in a browser to try the extension. The store packages land
# beside them as dist/hawk-translate-<target>-<version>.zip.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

skip_tests=0
targets=()
for arg in "$@"; do
  case "$arg" in
    --skip-tests) skip_tests=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    firefox|chrome|edge) targets+=("$arg") ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done
[ ${#targets[@]} -eq 0 ] && targets=(firefox chrome edge)

platform_for() { case "$1" in firefox) echo platform/firefox ;; *) echo platform/chromium ;; esac; }
version_of() {
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$1/manifest.json" | head -n1
}

version="$(version_of platform/firefox)"
[ -n "$version" ] || { echo "no version in platform/firefox/manifest.json" >&2; exit 1; }
if [ "$(version_of platform/chromium)" != "$version" ]; then
  echo "version mismatch: both platform/*/manifest.json must have the same version" >&2; exit 1
fi
echo "version $version"

# A file lives in src/ or in platform/, never both: one would silently hide
# the other.
for p in platform/firefox platform/chromium; do
  while read -r f; do
    if [ -e "src/$f" ]; then echo "$f is in both src/ and $p/" >&2; exit 1; fi
  done < <(cd "$p" && find . -type f)
done

if [ "$skip_tests" -eq 0 ]; then
  command -v gjs >/dev/null || { echo "gjs is needed for the tests (or pass --skip-tests)" >&2; exit 1; }
  for t in test/*.test.js; do
    if out="$(gjs "$t" 2>&1)"; then echo "test ok   $t"
    else echo "$out" >&2; echo "test FAIL $t" >&2; exit 1; fi
  done
fi

for t in "${targets[@]}"; do
  name="hawk-translate-$t-$version.zip"
  rm -rf "./dist/${t:?}" "./dist/${name:?}"
  mkdir -p "dist/$t"
  cp -R src/. "dist/$t/"
  cp -R "$(platform_for "$t")/." "dist/$t/"
  cp LICENSE "dist/$t/"
  # Packages are public downloads: no dotfiles, no local notes.
  (cd "dist/$t" && zip -r -X -q "../$name" . -x '.*' -x '*/.*' -x 'CLAUDE*.md' -x '*/CLAUDE*.md')

  unzip -tq "dist/$name" >/dev/null || { echo "$name: unzip -t failed" >&2; exit 1; }
  listing="$(unzip -Z1 "dist/$name")"
  grep -qx 'manifest.json' <<<"$listing" || {
    echo "$name: manifest.json not at the top level" >&2; exit 1; }
  echo "built     dist/$t/ and dist/$name"
done
