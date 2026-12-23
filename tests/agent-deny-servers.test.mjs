import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cliAgent } from '../adapters/agent/cli.mjs';

const ticket = { id: 'T-1', title: 't', body: 'b' };
const sample = '{"type":"result","subtype":"success","is_error":false,"result":"RESULT: {\\"status\\":\\"done\\",\\"result\\":\\"ok\\"}"}\n';
const argsOf = async cfg => { let seen; await cliAgent({ run: async (_c, args) => { seen = args; return sample; }, ...cfg }).run({ index: 'i.md', ticket, outputs: {} }); return seen; };

test('a named tool server is denied by name and strict mode is never used', async () => {
  const args = await argsOf({ denyServers: ['slow-one', 'other'] });
  const i = args.indexOf('--settings');
  assert.ok(i > 0);
  assert.deepEqual(JSON.parse(args[i + 1]), { deniedMcpServers: [{ serverName: 'slow-one' }, { serverName: 'other' }] });
  assert.ok(!args.includes('--strict-mcp-config'));
  assert.ok(!args.includes('--mcp-config'));
});

test('with no setting, the job starts exactly as before', async () => {
  assert.ok(!(await argsOf({})).includes('--settings'));
  assert.ok(!(await argsOf({ denyServers: [] })).includes('--settings'));
});
