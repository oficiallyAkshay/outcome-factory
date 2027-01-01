import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandFaults } from '../src/command-place.mjs';
import { askFaults } from '../src/questions.mjs';

const ok = cmds => assert.deepEqual(commandFaults(cmds), [], cmds.join(' | '));
const bad = (cmds, re) => assert.match(commandFaults(cmds).join('; '), re, cmds.join(' | '));

test('commands that run as they are pasted pass', () => {
  ok(['gh secret set TOKEN -R o/r', 'gh workflow run x.yml -R o/r']);
  ok(['cd ~/.app/src && git pull --ff-only origin main', 'node ~/.app/src/install.mjs --sync']);
  ok(['git clone https://github.com/o/r ~/r', 'cd ~/r && node src/install.mjs', 'npm publish']);
  ok(['git -C ~/r push origin v1', 'git -C "/Users/me/My Repos/r" diff main...work']);
  ok(['gh repo unarchive o/r --yes', 'gh auth login -h github.com', 'railway login', 'npm login', 'npm install --global npm@latest', 'gh pr view https://github.com/o/r/pull/1']);
});
test('a blank to fill, words, and a folder that is not named are refused', () => {
  bad(['git -C <your checkout> push origin v1'], /blank to fill: <your checkout>/);
  bad(['cat /path/to/file'], /blank to fill/);
  bad(['Then run: sudo xcodebuild -license accept'], /is words, not a command/);
  bad(['git push origin v1'], /folder it does not name/);
  bad(['gh pr merge 23 --squash'], /folder it does not name/);
  bad(['npm publish'], /folder it does not name/);
  bad(['node bin/of.mjs check'], /folder it does not name/);
  bad(['cd checkout && git push'], /no full path/);
});
test('the question check holds the command faults, and a question with no command has none', () => {
  assert.equal(askFaults({ text: 'Push it?', body: 'Short.', commands: ['git push'] }).length, 1);
  assert.deepEqual(askFaults({ text: 'Push it?', body: 'Short.' }), []);
});
