#!/usr/bin/env bash
# Builds installable Chrome and Firefox packages containing only the files the extension needs.
#   dist/chrome/    unpacked extension  -> dist/sitecheck-chrome.zip  (zip has a sitecheck-chrome/ folder for "Load unpacked")
#   dist/firefox/   unpacked extension  -> dist/sitecheck-firefox.zip (manifest at zip root, loadable as a temporary add-on)
set -euo pipefail

cd "$(dirname "$0")/../.."

FILES=(
  manifest.json
  background.js
  content.js
  inject.js
  popup.html
  popup.css
  popup.js
  categories.json
  technologies.json
)
DIRS=(
  icons
  images/icons
)

rm -rf dist
for target in chrome firefox; do
  out="dist/$target"
  mkdir -p "$out/images"
  cp "${FILES[@]}" "$out/"
  cp -r icons "$out/icons"
  cp -r images/icons "$out/images/icons"
done

# Per-browser manifests:
#   Chrome  — MV3 service worker; drop the Firefox-only key (Chrome warns about it)
#   Firefox — no MV3 service worker support, so run background.js as a background script
node - <<'EOF'
const fs = require('fs');
const base = JSON.parse(fs.readFileSync('manifest.json', 'utf8'));

const chrome = structuredClone(base);
delete chrome.browser_specific_settings;
fs.writeFileSync('dist/chrome/manifest.json', JSON.stringify(chrome, null, 2) + '\n');

const firefox = structuredClone(base);
firefox.background = { scripts: ['background.js'] };
fs.writeFileSync('dist/firefox/manifest.json', JSON.stringify(firefox, null, 2) + '\n');
EOF

if command -v zip >/dev/null; then
  (cd dist && mv chrome sitecheck-chrome && zip -qr -X sitecheck-chrome.zip sitecheck-chrome && mv sitecheck-chrome chrome)
  (cd dist/firefox && zip -qr -X ../sitecheck-firefox.zip .)
  ls -lh dist/*.zip
else
  echo "zip not found — skipped archiving; unpacked builds are in dist/chrome and dist/firefox"
fi
