// One process of tests/shared-main-reads.test.mjs, as a job process asks GitHub: through the engine's kernel over its socket.
// argv: <socket>
import { createKernelClient } from '../../src/github-kernel-socket.mjs';
import { github } from '../../adapters/github.mjs';

const [socket] = process.argv.slice(2);
const hub = github({ repo: 'o/r', kernel: createKernelClient(socket, { wait: 5000 }) });
process.stdout.write(JSON.stringify(await hub.archived()));
