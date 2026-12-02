#!/usr/bin/env bash
set -euo pipefail
APP_ROOT=/opt/erm
cd "$APP_ROOT/client"
JS_ARCHIVE="$APP_ROOT/client/.js-bundle-archive"
mkdir -p "$JS_ARCHIVE"
if [ -d "$APP_ROOT/client/build/static/js" ]; then
  cp -f "$APP_ROOT/client/build/static/js"/main.*.js "$JS_ARCHIVE/" 2>/dev/null || true
fi
BUILD_DIR="$APP_ROOT/client/build"
BUILD_NEW="$APP_ROOT/client/build.new"
BUILD_OLD="$APP_ROOT/client/build.old"
rm -rf "$BUILD_NEW"
export BUILD_PATH=build.new
umask 022
echo "==> npm run build"
npm run build
has_main_js() {
  local dir="$1/static/js"
  [ -d "$dir" ] || return 1
  ls "$dir"/main.*.js >/dev/null 2>&1
}
if ! has_main_js "$BUILD_NEW" && has_main_js "$BUILD_DIR"; then
  echo "WARN: CRA built into build/ — copying"
  rm -rf "$BUILD_NEW"
  cp -a "$BUILD_DIR" "$BUILD_NEW"
fi
if [ -d "$APP_ROOT/client/public" ] && [ -d "$BUILD_NEW" ]; then
  for item in "$APP_ROOT/client/public"/*; do
    base="$(basename "$item")"
    [ "$base" = "index.html" ] && continue
    cp -a "$item" "$BUILD_NEW/"
  done
fi
if [ ! -f "$BUILD_NEW/architectui/assets/styles/main.css" ]; then
  echo "ERROR: no architectui CSS"
  exit 1
fi
if ! has_main_js "$BUILD_NEW"; then
  echo "ERROR: no main.js"
  exit 1
fi
mkdir -p "$BUILD_NEW/static/js"
cp -f "$JS_ARCHIVE/"main.*.js "$BUILD_NEW/static/js/" 2>/dev/null || true
chmod -R a+rX "$BUILD_NEW"
rm -rf "$BUILD_OLD"
if [ -d "$BUILD_DIR" ]; then mv "$BUILD_DIR" "$BUILD_OLD"; fi
mv "$BUILD_NEW" "$BUILD_DIR"
rm -rf "$BUILD_OLD"
chmod -R a+rX "$BUILD_DIR" || true
if grep -q 'erm-sticky-table-header-top' "$BUILD_DIR"/static/css/*.css; then
  echo "OK: sticky fix present in CSS bundle"
else
  echo "WARN: sticky token not found in CSS"
fi
echo "ERM_CLIENT_BUILD_OK"
