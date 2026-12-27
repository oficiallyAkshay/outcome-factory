#!/bin/sh
# Render the one-pager to a US Letter PDF with headless Chrome (any Chrome or Chromium; set CHROME to its binary).
set -e
cd "$(dirname "$0")"
CHROME="${CHROME:-$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac*/"Google Chrome for Testing.app"/Contents/MacOS/"Google Chrome for Testing" 2>/dev/null | tail -1)}"
"$CHROME" --headless --disable-gpu --no-pdf-header-footer --print-to-pdf=outcome-factory-architecture.pdf "file://$PWD/index.html"
