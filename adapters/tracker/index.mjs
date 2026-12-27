// The outside trackers the engine knows, one descriptor each, listed once. To add a tracker: write adapters/tracker/<name>.mjs,
// export its `descriptor` there and add one line below. A descriptor is { kind, connector, keyEnv, make(config, { scope, limiter, designJob }), labels?, signIn? }:
// `kind` is the config's tracker kind and the adapter's name, `connector` the word the fault counts send, `keyEnv` the variable
// that holds its key, `labels` whether it has labels the engine can make, `signIn` whether the gh sign-in stands in for a key.
import { descriptor as linear } from './linear.mjs';
import { descriptor as githubIssues } from './github-issues.mjs';
import { descriptor as jira } from './jira.mjs';

export const TRACKERS = [linear, githubIssues, jira];
export const trackerOf = kind => TRACKERS.find(d => d.kind === kind) ?? null;
