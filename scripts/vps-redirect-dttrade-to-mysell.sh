#!/usr/bin/env bash
# Старый VPS: редирект dttrade.ru (и всего остального на этом IP) → https://mysell.su
# Запуск на 137.22.146.136: bash scripts/vps-redirect-dttrade-to-mysell.sh
set -euo pipefail

SITE=/etc/nginx/sites-available/erm
cp -a "$SITE" "$SITE.bak.redirect.$(date +%Y%m%d%H%M%S)"

cat > "$SITE" <<'NGINX'
# Старый VPS (dttrade / бывший mysell): всё на https://mysell.su
# ACME оставляем для продления сертификатов.

# --- HTTPS default / mysell на этом IP тоже редирект ---
server {
    listen 443 ssl default_server;
    listen [::]:443 ssl default_server;
    server_name mysell.su www.mysell.su _;

    ssl_certificate /etc/letsencrypt/live/mysell.su/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mysell.su/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://mysell.su$request_uri;
    }
}

# --- HTTPS: dttrade.ru ---
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name dttrade.ru www.dttrade.ru;

    ssl_certificate /etc/letsencrypt/live/dttrade.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dttrade.ru/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://mysell.su$request_uri;
    }
}

# --- HTTP: dttrade ---
server {
    listen 80;
    listen [::]:80;
    server_name dttrade.ru www.dttrade.ru;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://mysell.su$request_uri;
    }
}

# --- HTTP: mysell / default ---
server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name mysell.su www.mysell.su _;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://mysell.su$request_uri;
    }
}
NGINX

ln -sfn "$SITE" /etc/nginx/sites-enabled/erm
nginx -t
systemctl reload nginx

echo '=== VERIFY ==='
curl -sI --max-time 10 https://dttrade.ru/ | head -8
curl -sI --max-time 10 http://dttrade.ru/ | head -8
echo REDIRECT_OK
