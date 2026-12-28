// `chats check opens|answers|cases|runs` (docs/reference/chats.md): `opens` and `answers` are filled in; the rest by their own tickets. Until then it prints no number and
// says what is missing: a number that nothing measures would read as a pass.
export const CHAT_CHECKS = ['opens', 'answers', 'cases', 'runs'];
export const CHAT_CHECK_MISSING = {
  cases: 'no list yet names the cases each kind must show',
  runs: 'no rule yet counts the runs of the chat check on every kind',
};
