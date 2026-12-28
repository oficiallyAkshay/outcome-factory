#!/bin/sh
cd "$(dirname "$0")"; mkdir -p ../pictures
for d in a b c; do for s in signin file password elsewhere nocheck closed empty; do
 for w in 1440x900:desktop 390x844:phone; do sz=${w%%:*}; n=${w##*:}
  chromium --headless=new --no-sandbox --disable-gpu --hide-scrollbars --allow-file-access-from-files --force-device-scale-factor=1 --window-size=${sz%x*},${sz#*x} --virtual-time-budget=2500 --user-data-dir=/tmp/ofc-d --screenshot="$PWD/../pictures/$d-$s-$n.png" "file://$PWD/page.html?d=$d&s=$s" >/dev/null 2>&1
 done; done; done
ls ../pictures | wc -l
