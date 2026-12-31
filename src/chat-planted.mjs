// The planted objects of the chat press (src/chat-plant.mjs): one open and one closed for each kind. They are not tickets and not proofs: no
// list holds them unless the page carries the planted flag (`?planted=1`, src/chat-markers.mjs), and the chat answers for them with no model (src/chat-kinds.mjs, src/api.mjs). A leaf file: the kinds and the presses both read it.
export const PLANTED_PREFIX = 'planted-chat-';
export const PLANTED_OPEN = `${PLANTED_PREFIX}open`;
export const PLANTED_CLOSED = `${PLANTED_PREFIX}closed`;
export const PLANTED_PROOF_OPEN = `${PLANTED_PREFIX}proof-open`;
export const PLANTED_PROOF_CLOSED = `${PLANTED_PREFIX}proof-closed`;
export const isPlanted = id => String(id ?? '').startsWith(PLANTED_PREFIX);
// The planted open and closed object of a kind.
export const plantedOf = kind => (kind === 'proof' ? { open: PLANTED_PROOF_OPEN, closed: PLANTED_PROOF_CLOSED } : { open: PLANTED_OPEN, closed: PLANTED_CLOSED });
// The words of a planted object's chat: it is read only when closed, and it takes no message either way.
export const plantedState = (kind, id) => (id === plantedOf(kind).open ? { closed: false, words: '' } : id === plantedOf(kind).closed ? { closed: true, words: `This planted ${kind} is closed. Its chat is read only.` } : null);
// The planted question rows and proof lines a list holds when the page carries the planted flag.
export const plantedQuestions = (state = 'all') => [[PLANTED_OPEN, false], [PLANTED_CLOSED, true]].filter(([, closed]) => state === 'all' || (state === 'open' ? !closed : closed))
  .map(([ticket, closed]) => ({ ticket, round: 1, planted: true, title: `Planted question (${closed ? 'closed' : 'open'})`, state: closed ? 'answered' : 'open', choices: [], holds: [], at: 0 }));
export const plantedProofs = () => [[PLANTED_PROOF_OPEN, false], [PLANTED_PROOF_CLOSED, true]].map(([id, closed]) => ({ line: id, key: id, text: `Planted proof (${closed ? 'closed' : 'open'})`, planted: true, proof: { id, closed }, parents: [], children: [] }));
