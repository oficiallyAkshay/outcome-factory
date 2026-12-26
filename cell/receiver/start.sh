#!/bin/sh
# The start of a Linux cell, the only part that runs as root: the root step clones Spillproof (spillproof.mjs) while the receiver starts
# as the cell's user. The clone is then root's, and no job can change it. The root step gets no other variable of the cell.
rm -rf /opt/spillproof
(env -i PATH="$PATH" HOME=/root CELL_SPILLPROOF_REPO="$CELL_SPILLPROOF_REPO" node cell/receiver/spillproof.mjs &)
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node cell/receiver/main.mjs
