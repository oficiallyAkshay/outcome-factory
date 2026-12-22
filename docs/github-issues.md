# GitHub Issues as the board

The engine can use one GitHub repository's issues as its tickets. The adapter is in alpha.

## Set it up

Use a private repository: anyone can write an issue on a public one.

1. Sign in with the GitHub CLI: `gh auth login`. The engine uses that sign-in. `GITHUB_TOKEN`, or `apiKey` in the
   config, comes first when set.
2. Put the tracker in the config:

   ```json
   "adapters": {
     "tracker": { "kind": "github-issues", "repo": "owner/name", "team": "GH" }
   }
   ```

   `repo` is the repository that holds the issues. `team` is the ticket id prefix: issue 12 is ticket `GH-12`
   (default `GH`). `readyLabel` names the label that marks an issue for the engine (default `for-of`). With one
   repository in `adapters.repos`, a ticket with no `repo:` label is built there; with more, `teamRepos`
   (`{ "GH": "app" }`) names it.
3. Run `outcome-factory doctor`. The `tracker key` and `tracker repository` lines say what is missing.

## How issues map to tickets

| On GitHub | In the engine |
| --- | --- |
| Open, labeled `for-of` | Open: the engine starts it |
| Open, no `for-of` label | Not read. If the engine already holds it: parked, and an outcome here holds every ticket under it |
| Closed as completed | Done |
| Closed as not planned, or as a duplicate | Cancelled |
| Sub-issue | A ticket under its parent; a parent is an outcome, and the engine reviews it. A sub-issue of a labeled issue gets the label |
| "Blocked by" link (issue dependency) | A blocker |
| `job:<name>`, `repo:<name>`, `role:<name>` labels | The ticket's job, repository and roles |

The engine closes an issue as completed when its work is done, and as not planned when it stops the work. To start
a stopped issue again, reopen it with the `for-of` label. A ticket the engine files gets the `for-of` label. The engine makes a missing label in the repository.

Questions, answers and stop reasons go to the issue as comments. The engine never reads a comment: answer a question
in the app or in chat. Each comment starts with a hidden mark, so a repeated post edits the same comment.

The engine reads the repository every 30 seconds by default (`pullEverySeconds` changes it), and reads all issues
once every 15 minutes.

## Not supported

- A "blocked by" issue with no label still blocks until it is closed.
- Webhooks: the engine polls.
- A parent issue or a blocker in another repository is not read.
- The `outcomes` list of a scoped install: every issue in the repository is in scope.
- Sort order: GitHub issues have none, so an older issue goes first.
- A create whose answer is lost on the network can file the issue twice: GitHub takes no client id for a new issue.
