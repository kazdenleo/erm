#!/usr/bin/env bash
# Два HTTPS-домена: dttrade.ru + mysell.su (отдельные сертификаты).
set -euo pipefail

APP_ROOT="${APP_ROOT:-/opt/erm}"
SITE=/etc/nginx/sites-available/erm

cp -a "$SITE" "$SITE.bak.dual.$(date +%Y%m%d%H%M%S)"

cat > "$SITE" <<'NGINX'
# --- HTTPS: mysell.su (основной) ---
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name mysell.su www.mysell.su;

    ssl_certificate /etc/letsencrypt/live/mysell.su/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/mysell.su/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_comp_level 5;
    gzip_types text/plain text/css application/json application/javascript application/xml text/xml image/svg+xml font/woff font/woff2;

    client_max_body_size 512m;

    root /opt/erm/client/build;
    index index.html;

    location /uploads/ {
        root /opt/erm/server;
        access_log off;
        expires 7d;
        add_header Cache-Control "public";
    }

    location /api/ {
        proxy_pass http://127.0.0.1:3001/api/;
        proxy_read_timeout 600s;
        proxy_connect_timeout 600s;
        proxy_send_timeout 600s;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /health {
        proxy_pass http://127.0.0.1:3001/health;
        proxy_set_header Host $host;
    }

    location / {
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        try_files $uri $uri/ /index.html;
    }
}

# --- HTTPS: dttrade.ru (старый домен) ---
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name dttrade.ru www.dttrade.ru;

    ssl_certificate /etc/letsencrypt/live/dttrade.ru/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/dttrade.ru/privkey.pem;
    include /etc/letsencrypt/options-ssl-nginx.conf;
    ssl_dhparam /etc/letsencrypt/ssl-dhparams.pem;

    gzip on;
    gzip_vary on;
    gzip_min_length 1024;
    gzip_comp_level 5;
    gzip_types text/plain text/css application/json application/javascript application/xml text/xml image/svg+xml font/woff font/woff2;

    client_max_body_size 512m;

    root /opt/erm/client/build;
    index index.html;

    location /uploads/ {
        root /opt/erm/server;
        access_log off;
        expires 7d;
        add_header Cache-Control "public";
    }

    location /api/ {
        proxy_pass http://127.0.0.1:3001/api/;
        proxy_read_timeout 600s;
        proxy_connect_timeout 600s;
        proxy_send_timeout 600s;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }

    location /health {
        proxy_pass http://127.0.0.1:3001/health;
        proxy_set_header Host $host;
    }

    location / {
        add_header Cache-Control "no-cache, no-store, must-revalidate";
        try_files $uri $uri/ /index.html;
    }
}

# --- HTTP → HTTPS ---
server {
    listen 80;
    listen [::]:80;
    server_name mysell.su www.mysell.su dttrade.ru www.dttrade.ru _;

    location /.well-known/acme-challenge/ {
        root /var/www/html;
    }

    location / {
        return 301 https://$host$request_uri;
    }
}
NGINX

ln -sfn "$SITE" /etc/nginx/sites-enabled/erm
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx

echo '=== VERIFY ==='
curl -sS -o /dev/null -w "mysell=%{http_code}\n" https://mysell.su/api/health
curl -sS -o /dev/null -w "mysell_www=%{http_code}\n" https://www.mysell.su/api/health
curl -sS -o /dev/null -w "dttrade=%{http_code}\n" https://dttrade.ru/api/health
echo DUAL_DOMAINS_OK
