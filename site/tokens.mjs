// The site's colours for scripts that cannot read page variables (the footfall bar is embedded on other sites).
// Each value equals its token in tokens.css; tests/site-no-stray-hex.test.mjs checks that.
export const COLOURS = {
  '141414': '#141414',
  '1a1a1a': '#1a1a1a',
  '2e2e2e': '#2e2e2e',
  'b45309': '#b45309',
  'e2e2e2': '#e2e2e2',
  'f2f2f2': '#f2f2f2',
  'fbbf24': '#fbbf24',
  'ffffff': '#ffffff',
};
export const colour = (h) => COLOURS[h];
