// `chats check opens|answers|cases|runs` (docs/reference/chats.md): `opens`, `answers` and `cases` are filled in; the rest by their own tickets. Until then it prints no number and
// says what is missing: a number that nothing measures would read as a pass.
export const CHAT_CHECKS = ['opens', 'answers', 'cases', 'runs'];
export const CHAT_CHECK_MISSING = {
  runs: 'no rule yet counts the runs of the chat check on every kind',
};
