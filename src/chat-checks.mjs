// `chats check opens|answers|cases|runs` (docs/reference/chats.md): each is filled in by its own ticket. Until then it prints no number and
// says what is missing: a number that nothing measures would read as a pass.
export const CHAT_CHECKS = ['opens', 'answers', 'cases', 'runs'];
export const CHAT_CHECK_MISSING = {
  opens: 'no rule yet counts the presses of every kind that kept their start and end (the records exist)',
  answers: 'no rule yet counts the replies of every kind that came whole',
  cases: 'no list yet names the cases each kind must show',
  runs: 'no rule yet counts the runs of the chat check on every kind',
};
