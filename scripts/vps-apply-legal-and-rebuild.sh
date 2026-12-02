#!/usr/bin/env bash
set -euo pipefail
sed -i 's/\r$//' /tmp/vps-set-legal-env.sh || true
bash /tmp/vps-set-legal-env.sh
cp -f /tmp/landingContent.js /opt/erm/client/src/pages/Landing/landingContent.js
pm2 restart erm-api --update-env
sleep 4
curl -sS http://127.0.0.1:3001/api/billing/legal/offer | head -c 900
echo
cd /opt/erm/client
npm run build
bash /opt/erm/scripts/vps-fix-client-build-perms.sh 2>/dev/null || true
echo DONE
