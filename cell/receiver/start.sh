#!/bin/sh
# The start of a Linux cell, the only part that runs as root: the root step clones Spillproof (spillproof.mjs) while the receiver starts
# as the cell's user. The clone is then root's, and no job can change it. The root step gets the GitHub token on its input,
# only to run the list command once as the cell's user, whether there is a hash list, and no other variable of the cell.
rm -rf /opt/spillproof /opt/skills
(printf '%s' "$GH_TOKEN" | env -i PATH="$PATH" HOME=/root CELL_SPILLPROOF_REPO="$CELL_SPILLPROOF_REPO" CELL_SPILLPROOF_LIST_COMMAND="$CELL_SPILLPROOF_LIST_COMMAND" CELL_SPILLPROOF_HASHES="${CELL_SPILLPROOF_HASHES:+yes}" node cell/receiver/spillproof.mjs &)
# The skills step is the same kind of root step: it clones the skills repositories the settings name (skills.mjs), with the token on its input.
(printf '%s' "$GH_TOKEN" | env -i PATH="$PATH" HOME=/root CELL_SKILLS_REPOS="$CELL_SKILLS_REPOS" CELL_SKILLS="$CELL_SKILLS" node cell/receiver/skills.mjs &)
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs node cell/receiver/main.mjs
