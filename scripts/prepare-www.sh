#!/usr/bin/env bash
# Web fayllarni Capacitor uchun www/ papkasiga yig'adi.
# Backend manzili: QOQONIM_API_BASE env (standart — ushbu kompyuterning LAN manzili).
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p www/icons
cp index.html styles.css app.js data.js speed_limits.json pois.json manifest.webmanifest service-worker.js www/
cp icons/*.png www/icons/
API_BASE="${QOQONIM_API_BASE:-http://192.168.1.6:8000}"
printf '// Capacitor build: backend manzili (scripts/prepare-www.sh generatsiya qiladi)\nwindow.QOQONIM_API_BASE = "%s";\n' "$API_BASE" > www/config.js
echo "www tayyor (API_BASE=$API_BASE)"
ls -lh www/ | head -20
