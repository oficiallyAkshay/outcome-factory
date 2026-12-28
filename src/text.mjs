// Text helpers with no engine imports (a leaf).
// Escape a string so a regular expression matches it literally.
export const reEscape = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
