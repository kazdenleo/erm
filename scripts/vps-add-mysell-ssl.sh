#!/usr/bin/env bash
# Добавить mysell.su + SSL рядом с dttrade.ru (не затирая старый домен).
set -euo pipefail

SITE=/etc/nginx/sites-available/erm
ENV=/opt/erm/server/.env
DOMAIN=mysell.su
EMAIL="${CERTBOT_EMAIL:-admin@mysell.su}"

cp -a "$SITE" "$SITE.bak.mysell.$(date +%Y%m%d%H%M%S)"

python3 - <<'PY'
from pathlib import Path
p = Path('/etc/nginx/sites-available/erm')
text = p.read_text()
if 'mysell.su' not in text:
    replacements = [
        (
            'server_name dttrade.ru www.dttrade.ru _;',
            'server_name dttrade.ru www.dttrade.ru mysell.su www.mysell.su _;',
        ),
        (
            'server_name dttrade.ru www.dttrade.ru;',
            'server_name dttrade.ru www.dttrade.ru mysell.su www.mysell.su;',
        ),
    ]
    for old, new in replacements:
        text = text.replace(old, new)
    p.write_text(text)
    print('UPDATED_SERVER_NAME')
else:
    print('SERVER_NAME_ALREADY_HAS_MYSELL')
for line in text.splitlines():
    if 'server_name' in line:
        print(line.strip())
PY

nginx -t
systemctl reload nginx

certbot --nginx \
  -d "$DOMAIN" \
  -d "www.$DOMAIN" \
  --non-interactive \
  --agree-tos \
  --email "$EMAIL" \
  --redirect \
  --keep-until-expiring

nginx -t
systemctl reload nginx

set_env() {
  local key="$1" val="$2"
  if grep -q "^${key}=" "$ENV"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV"
  else
    echo "${key}=${val}" >> "$ENV"
  fi
}

set_env CLIENT_URL "https://${DOMAIN}"
set_env LEGAL_DOMAIN "$DOMAIN"
set_env YOOKASSA_RETURN_URL "https://${DOMAIN}/pricing"

pm2 reload erm-api --update-env || pm2 restart erm-api --update-env
sleep 3

echo '=== VERIFY ==='
curl -sS -o /dev/null -w "mysell_https=%{http_code}\n" "https://${DOMAIN}/api/health"
curl -sS -o /dev/null -w "mysell_www=%{http_code}\n" "https://www.${DOMAIN}/api/health"
curl -sS -o /dev/null -w "dttrade_https=%{http_code}\n" "https://dttrade.ru/api/health"
grep -E '^(CLIENT_URL|LEGAL_DOMAIN|YOOKASSA_RETURN_URL)=' "$ENV"
grep server_name /etc/nginx/sites-enabled/erm | head -n 20
echo 'MYSELL_SSL_OK'
