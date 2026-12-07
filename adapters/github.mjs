// The GitHub adapter, through the gh CLI: open a pull request, read its checks, arm the merge.
import { exec } from './exec.mjs';

export function github({ repo, run = exec } = {}) {
  const gh = (...a) => run('gh', [...a, ...(repo ? ['--repo', repo] : [])]);
  return {
    name: 'github',
    async openPr({ branch, title, body }) {
      const out = await gh('pr', 'create', '--head', branch, '--title', title, '--body', body);
      return out.trim().split('\n').at(-1);
    },
    async pr(number) {
      return JSON.parse(await gh('pr', 'view', String(number), '--json', 'state,mergeable,statusCheckRollup,url'));
    },
    async armMerge(number) { await gh('pr', 'merge', String(number), '--auto', '--squash'); },
    async merged(number) { return (await this.pr(number)).state === 'MERGED'; },
  };
}
