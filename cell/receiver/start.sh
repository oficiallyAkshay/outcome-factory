#!/bin/sh
# The start of a Linux cell, the only part that runs as root: the root step clones Spillproof (spillproof.mjs) while the receiver starts
# as the cell's user. The clone is then root's, and no job can change it. The root step gets the GitHub token on its input,
# only to run the list command once as the cell's user, whether there is a hash list, and no other variable of the cell.
rm -rf /opt/spillproof
(printf '%s' "$GH_TOKEN" | env -i PATH="$PATH" HOME=/root CELL_SPILLPROOF_REPO="$CELL_SPILLPROOF_REPO" CELL_SPILLPROOF_LIST_COMMAND="$CELL_SPILLPROOF_LIST_COMMAND" CELL_SPILLPROOF_HASHES="${CELL_SPILLPROOF_HASHES:+yes}" node cell/receiver/spillproof.mjs &)
# The configuration repositories are root's too: with a list set, a small root step stays up and updates them when the receiver asks (config-repos.mjs).
if [ -n "$CELL_CONFIG_REPOS" ]; then
	(printf '%s' "$GH_TOKEN" | env -i PATH="$PATH" HOME=/root CELL_CONFIG_REPOS="$CELL_CONFIG_REPOS" node cell/receiver/config-repos.mjs &)
fi
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node cell/receiver/main.mjs
