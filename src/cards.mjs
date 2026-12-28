// The cards switch (settings `cards.reviews`, off by default). A question carries a page or file card only while the switch is on.
// The file is read at each call, so a change takes effect with no restart. Whatever the switch or the card does, the question
// itself is always returned in its plain form, so it can be answered.
import { settings } from './config.mjs';

export const cardsOn = file => { try { return settings(file).cards.reviews === true; } catch { return false; } };

// `question` is the plain question. `draw()` makes its card (it may throw, or call the engine and fail). Off: the question is
// returned as it is and `draw` is never called. On: the card is added when it draws; when it cannot, the plain question is
// returned and `fault(cause)` is called once.
export function withCard(file, question, draw, fault = () => {}) {
  if (!cardsOn(file)) return question;
  try { return { ...question, card: draw(question) }; } catch (e) { fault(String(e?.message ?? e)); return question; }
}

// A run that ends when the switch goes off: its question is answered in the plain form (the card is dropped).
export const plainForm = (file, question) => {
  if (cardsOn(file) || !('card' in question)) return question;
  const { card, ...plain } = question;
  return plain;
};
