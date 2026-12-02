#!/usr/bin/env bash
# Запуск на VPS: bash /opt/erm/scripts/vps-set-legal-env.sh
set -euo pipefail
ENV="${1:-/opt/erm/server/.env}"

set_env() {
  local key="$1"
  local val="$2"
  if grep -qE "^${key}=" "$ENV"; then
    # Escape & \ for sed replacement
    local esc
    esc=$(printf '%s' "$val" | sed -e 's/[&\\]/\\&/g')
    sed -i -E "s|^${key}=.*|${key}=${esc}|" "$ENV"
  else
    printf '%s=%s\n' "$key" "$val" >> "$ENV"
  fi
}

set_env LEGAL_BRAND "MySell"
set_env LEGAL_COMPANY "ИП Казаков Денис Леонидович"
set_env LEGAL_INN "ИНН 434581338785"
set_env LEGAL_OGRN "ОГРНИП 324430000018509"
set_env LEGAL_ADDRESS "г. Москва, Электролитный проезд, д. 3А, стр. 2"
set_env LEGAL_EMAIL "support@mysell.su"
set_env LEGAL_TELEGRAM "@Mysell_chatbot"
set_env LEGAL_DOMAIN "mysell.su"
set_env LEGAL_REVISED_AT "2026-11-23"

echo "=== LEGAL_* ==="
grep -E '^LEGAL_' "$ENV"
