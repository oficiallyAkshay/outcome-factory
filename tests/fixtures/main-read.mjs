// One process of tests/shared-main-reads.test.mjs, as a job process asks GitHub: through the engine's kernel over its socket, with the
// work database beside it. argv: <socket> <database> <pull request number> | <socket> - archived
import { open } from '../../src/db.mjs';
import { createKernelClient } from '../../src/github-kernel-socket.mjs';
import { github } from '../../adapters/github.mjs';

const [socket, file, what] = process.argv.slice(2);
const db = file === '-' ? null : open(file, { job: true });
const hub = github({ repo: 'o/r', kernel: createKernelClient(socket, { wait: 5000 }), ...(db && { commits: db }) });
process.stdout.write(JSON.stringify(what === 'archived' ? await hub.archived() : await hub.mainClash(Number(what))));
db?.close();
