// The markers of the chat press, in one list: the planted press (src/chat-plant.mjs) reads its selectors from here, and the app's tests check
// its markup against the same list. A leaf file.
import { PLANTED_OPEN, PLANTED_CLOSED, PLANTED_PROOF_OPEN, PLANTED_PROOF_CLOSED } from './chat-planted.mjs';

export const CHAT_MARKERS = Object.freeze({
  object: Object.freeze({ question: Object.freeze({ attr: 'data-question', open: PLANTED_OPEN, closed: PLANTED_CLOSED }), proof: Object.freeze({ attr: 'data-proof', open: PLANTED_PROOF_OPEN, closed: PLANTED_PROOF_CLOSED }) }),
  chat: '[data-chat-open]',
  field: '[data-chat-field]',
  send: '[data-chat-send]',
  note: '[data-chat-closed]',
  version: '[data-chat-version]',
});
// The attribute the version marker carries its value in.
export const VERSION_ATTR = 'data-chat-version';
// The planted flag in the address the press opens, and in the reads the app makes from such a page.
export const PLANTED_FLAG = 'planted';
// The flag the app reads to draw its two planted questions (web/app.js: params.has('chatPlant')). The press sets both: the app draws the
// objects from this one, and the engine lists them from the other. With only `planted`, the app drew none and every press failed.
export const APP_PLANT_FLAG = 'chatPlant';
// The selector of one planted object of a kind.
export const objectSelector = (kind, id) => `[${CHAT_MARKERS.object[kind]?.attr ?? `data-${kind}`}="${id}"]`;
// The selectors the press uses, as a map: each must be a marker of the list.
export const pressSelectors = () => ({ chat: CHAT_MARKERS.chat, field: CHAT_MARKERS.field, send: CHAT_MARKERS.send, note: CHAT_MARKERS.note, version: CHAT_MARKERS.version, object: objectSelector });
