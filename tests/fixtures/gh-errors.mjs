// Error text `gh` printed in real runs, kept in one place so every test replays the same wording.
// Add a line here when a live run shows a wording the adapter did not know.
const gh = text => new Error(`gh exited 1: ${text}`);

export const GH = {
  // --auto on a repository that has auto-merge switched off, with and without GitHub's trailing mutation name.
  autoOff: () => gh('GraphQL: Auto merge is not allowed for this repository (enablePullRequestAutoMerge)'),
  autoOffBare: () => gh('GraphQL: Auto merge is not allowed for this repository'),
  // A merge method the repository refuses: the two wordings GitHub uses.
  methodRefused: () => gh('GraphQL: Merge method squash merging is not allowed on this repository (enablePullRequestAutoMerge)'),
  squashRefused: () => gh('GraphQL: Squash merges are not allowed on this repository. (mergePullRequest)'),
  // A conflict, and a race with another merge.
  notMergeable: () => gh('X Pull request o/r#33 is not mergeable: the merge commit cannot be cleanly created.'),
  baseModified: () => gh('GraphQL: Base branch was modified. Review and try the merge again. (mergePullRequest)'),
  // A rebase merge of a branch that holds a merge commit (live, 2026-12-22).
  noRebase: () => gh("GraphQL: This branch can't be rebased (mergePullRequest)"),
};
