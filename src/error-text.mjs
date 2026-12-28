// The words of a failure. An error with an empty message (a bare throw, a child process that exited with no output) used to be stored
// as "", so the step's record showed no cause and the engine could only retry it blindly. It now says what is left of the error.
export function errorText(e) {
  const own = String(e?.message ?? e ?? '').trim();
  if (own) return String(e?.message ?? e);
  const bits = [e?.name && e.name !== 'Error' ? e.name : '', e?.code != null ? `code ${e.code}` : '', e?.signal ? `signal ${e.signal}` : '', e?.kind ? `kind ${e.kind}` : '', String(e?.stack ?? '').split('\n').find(l => /^\s+at /.test(l))?.trim() ?? ''].filter(Boolean);
  return `the step failed with an empty error (${bits.join(', ') || 'nothing else is known'})`;
}
