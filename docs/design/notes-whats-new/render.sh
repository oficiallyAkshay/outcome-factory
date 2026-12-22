#!/bin/sh
# Render each screen of screens.html to png/<nn>-<id>.png (1920 x 1200) with headless Chrome.
cd "$(dirname "$0")"; D=$(pwd); mkdir -p png
C="${CHROME:-$HOME/.outcome-factory/browser/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing}"
i=1
for id in notes-app notes-dev open-toast open-window notification entry-button tab-app tab-dev note-open show-me web-timeline web-filter web-note; do
  n=$(printf "%02d" $i)
  "$C" --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1.5 --window-size=1280,800 \
    --user-data-dir="${TMPDIR:-/tmp}/notes-mock-chrome" --screenshot="$D/png/$n-$id.png" "file://$D/screens.html#$id" >/dev/null 2>&1
  i=$((i+1))
done
