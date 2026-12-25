// The GitHub kernel of this process, for a caller that is handed none. `serve`, `tick` and a job name their own (nameKernel). A process
// started by a serving engine asks that engine over its socket (OF_GITHUB_SOCKET). Any other process makes a kernel of its own.
import { createKernel } from './github-kernel.mjs';
import { createKernelClient, SOCKET_ENV } from './github-kernel-socket.mjs';
import { useKernel } from '../adapters/github.mjs';

// The adapter cannot import the kernel (an adapter reaches the engine only through leaves): a hub handed no kernel makes one with this.
useKernel(createKernel);

let named = null, made = null;
export const nameKernel = kernel => { named = kernel; };
export const processKernel = () => named ?? (made ??= process.env[SOCKET_ENV] ? createKernelClient(process.env[SOCKET_ENV]) : createKernel());

// A read whose answer differs with who asks (a user's or a search's list, releases with their drafts) goes with the login.
export const asksWho = path => /^(users?|search)([/?]|$)|\/releases(\?|$)/.test(path);
