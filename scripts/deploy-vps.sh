#!/usr/bin/env bash
# Деплой на VPS: git pull, зависимости, сборка клиента, миграции, pm2.
# Запуск на сервере: bash /opt/erm/scripts/deploy-vps.sh
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/erm}"
PM2_NAME="${PM2_NAME:-erm-api}"
LOCK_FILE="${LOCK_FILE:-/tmp/erm-deploy.lock}"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "ERROR: деплой уже идёт (lock: $LOCK_FILE)"
  exit 1
fi

cd "$APP_ROOT"
echo "==> git pull"
git pull origin main

echo "==> server dependencies"
cd "$APP_ROOT/server"
if [ -f package-lock.json ]; then npm ci; else npm install; fi

# Не source .env целиком: значения вроде MAIL_FROM=Name <mail> ломают bash.
if [ -f "$APP_ROOT/server/.env" ]; then
  USE_POSTGRESQL="$(
    grep -E '^USE_POSTGRESQL=' "$APP_ROOT/server/.env" 2>/dev/null \
      | tail -n1 \
      | cut -d= -f2- \
      | tr -d '\r' \
      | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
  )"
fi
if [ "${USE_POSTGRESQL:-true}" != "true" ]; then
  echo "ERROR: USE_POSTGRESQL must be true on VPS (current: ${USE_POSTGRESQL:-unset})"
  echo "Fix: echo USE_POSTGRESQL=true >> $APP_ROOT/server/.env"
  exit 1
fi

echo "==> migrations"
npm run migrate

echo "==> client build"
cd "$APP_ROOT/client"
JS_ARCHIVE="$APP_ROOT/client/.js-bundle-archive"
mkdir -p "$JS_ARCHIVE"
if [ -d "$APP_ROOT/client/build/static/js" ]; then
  cp -f "$APP_ROOT/client/build/static/js/main."*.js "$JS_ARCHIVE/" 2>/dev/null || true
fi
if [ -f package-lock.json ]; then npm ci; else npm install; fi
umask 022
# Сборка в build.new и подмена в конце: react-scripts очищает каталог сборки в начале,
# при сборке прямо в build/ сайт без фронтенда всё время сборки (и навсегда, если она упала).
BUILD_DIR="$APP_ROOT/client/build"
BUILD_NEW="$APP_ROOT/client/build.new"
BUILD_OLD="$APP_ROOT/client/build.old"
rm -rf "$BUILD_NEW"
export BUILD_PATH=build.new
# На VPS после npm ci иногда ломается eslint (Cannot find module './no-await-in-loop').
# Сборка в prod не должна зависеть от lint-плагина webpack.
export DISABLE_ESLINT_PLUGIN=true
export CI="${CI:-false}"
npm run build
has_main_js() {
  local dir="$1/static/js"
  [ -d "$dir" ] || return 1
  ls "$dir"/main.*.js >/dev/null 2>&1
}
# Если npm/node не пробросил BUILD_PATH, CRA мог собрать прямо в build/ — тогда не подменяем пустым build.new.
if ! has_main_js "$BUILD_NEW" && has_main_js "$BUILD_DIR"; then
  echo "WARN: CRA собрал в build/ вместо build.new — копируем результат"
  rm -rf "$BUILD_NEW"
  cp -a "$BUILD_DIR" "$BUILD_NEW"
fi
# Страховка: public-ассеты (ArchitectUI и т.п.) обязаны быть в билде, иначе разъезжается вёрстка.
if [ -d "$APP_ROOT/client/public" ] && [ -d "$BUILD_NEW" ]; then
  # index.html уже из HtmlWebpackPlugin — не затираем
  for item in "$APP_ROOT/client/public"/*; do
    base="$(basename "$item")"
    if [ "$base" = "index.html" ]; then
      continue
    fi
    cp -a "$item" "$BUILD_NEW/"
  done
fi
if [ ! -f "$BUILD_NEW/architectui/assets/styles/main.css" ]; then
  echo "ERROR: в сборке нет architectui CSS — отмена подмены build"
  exit 1
fi
if ! has_main_js "$BUILD_NEW"; then
  echo "ERROR: в сборке нет main.*.js — отмена подмены build"
  exit 1
fi
# Сохраняем предыдущие main.*.js — иначе после деплоя F5 с закэшированным index.html даёт 404 и белый экран
mkdir -p "$BUILD_NEW/static/js"
cp -f "$JS_ARCHIVE/"main.*.js "$BUILD_NEW/static/js/" 2>/dev/null || true
chmod -R a+rX "$BUILD_NEW"
rm -rf "$BUILD_OLD"
if [ -d "$BUILD_DIR" ]; then mv "$BUILD_DIR" "$BUILD_OLD"; fi
mv "$BUILD_NEW" "$BUILD_DIR"
rm -rf "$BUILD_OLD"
echo "    client build swapped in"
# postbuild в package.json тоже выставляет права; дублируем на случай старого package.json
bash "$APP_ROOT/scripts/vps-fix-client-build-perms.sh" 2>/dev/null \
  || { chmod 755 "$APP_ROOT/client"; chmod -R a+rX "$APP_ROOT/client/build"; } 2>/dev/null \
  || true

echo "==> pm2 restart (cwd=$APP_ROOT/server)"
cd "$APP_ROOT/server"
NODE_HEAP_MB="${NODE_HEAP_MB:-3072}"
export NODE_OPTIONS="${NODE_OPTIONS:---max-old-space-size=${NODE_HEAP_MB}}"
echo "    NODE_OPTIONS=$NODE_OPTIONS"
# 9>&- : иначе демон pm2, если он стартует здесь, унаследует lock и следующий деплой не запустится
if pm2 describe "$PM2_NAME" >/dev/null 2>&1 9>&-; then
  pm2 restart "$PM2_NAME" --update-env 9>&-
else
  pm2 start server.js --name "$PM2_NAME" --cwd "$APP_ROOT/server" 9>&-
fi
pm2 save
pm2 list

echo "==> health check"
sleep 2
curl -sf "http://127.0.0.1:${PORT:-3001}/health" | head -c 400 || echo "WARN: /health failed — см. pm2 logs $PM2_NAME"
DOMAIN="${DOMAIN:-mysell.su}"
curl -sf -o /dev/null -w "HTTPS /api/auth/me → %{http_code}\n" -k -H "Host: $DOMAIN" "https://127.0.0.1/api/auth/me" 2>/dev/null \
  || echo "WARN: nginx HTTPS check skipped"

echo "==> nginx API timeouts (504 fix)"
if [ -f "$APP_ROOT/scripts/vps-fix-nginx-timeouts.sh" ]; then
  bash "$APP_ROOT/scripts/vps-fix-nginx-timeouts.sh" || echo "WARN: nginx timeout patch skipped (run with sudo if needed)"
fi

echo "==> nginx body size (413 fix for uploads)"
if [ -f "$APP_ROOT/scripts/vps-fix-nginx-body-size.sh" ]; then
  bash "$APP_ROOT/scripts/vps-fix-nginx-body-size.sh" || echo "WARN: nginx body size patch skipped"
fi

echo "==> nginx gzip (static assets)"
if [ -f "$APP_ROOT/scripts/vps-fix-nginx-gzip.sh" ]; then
  bash "$APP_ROOT/scripts/vps-fix-nginx-gzip.sh" || echo "WARN: nginx gzip patch skipped"
fi

echo "==> nginx SPA HTML cache"
if [ -f "$APP_ROOT/scripts/vps-fix-nginx-spa-cache.sh" ]; then
  bash "$APP_ROOT/scripts/vps-fix-nginx-spa-cache.sh" || echo "WARN: nginx SPA cache patch skipped"
fi

echo "==> done"
