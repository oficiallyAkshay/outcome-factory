// A leaf (it imports nothing): whether a ticket is a fix of an engine fault that names its test (`faultTest` of its RESULT).
// A fix the engine filed has a `made` entry keyed `diagnose:`; one filed for a step the agent could not finish (key ending `:unfinished`) names no test.
export const needsTest = (db, id) => db.keyed('diagnose:').some(e => e.kind === 'made' && e.body?.id === id && !e.key.endsWith(':unfinished'));
