# GitHub Issues as the board

The engine can use one GitHub repository's issues as its tickets. The adapter is in alpha.

## Set it up

1. Sign in to the GitHub CLI (`gh auth login`): with no other key, the engine uses its token. To use another token,
   make one that can read and write issues of the repository (a fine-grained token with **Issues: read and write**)
   and put it in `GITHUB_TOKEN`, or in `apiKey` in the config. Keep the repository private: its issues hold your work.
2. Put the tracker in the config:

   ```json
   "adapters": {
     "tracker": { "kind": "github-issues", "repo": "owner/name", "team": "GH" }
   }
   ```

   `repo` is the repository that holds the issues. `team` is the ticket id prefix: issue 12 is ticket `GH-12`
   (default `GH`). `readyLabel` names the start label (default `for-of`). `teamRepos` (`{ "GH": "app" }`) names the
   repository a ticket with no `repo:` label is built in; with one repository in `adapters.repos`, it is that one.
3. Run `outcome-factory doctor`. The `tracker key` line says which sign-in is used. The `tracker repo` line says
   whether the repository can be reached and is private. The `tracker label` line says whether the repository still has
   the start label: with it renamed or deleted, no issue starts and the held tickets are parked.

## How issues map to tickets

| On GitHub | In the engine |
| --- | --- |
| Open, labeled `for-of` | Open: the engine starts it |
| Open, no `for-of` label | Not read: it never becomes a ticket. A sub-issue of a labeled issue is read, held until it has the label |
| Label removed from a ticket the engine holds | Held (parked). An outcome here holds every ticket under it |
| Closed as completed | Done |
| Closed as not planned, or as a duplicate | Cancelled |
| Sub-issue | A ticket under its parent; a parent is an outcome, and the engine reviews it |
| "Blocked by" link (issue dependency) | A blocker |
| `job:<name>`, `repo:<name>`, `role:<name>` labels | The ticket's job, repository and roles |

The engine closes an issue as completed when its work is done, and as not planned when it stops the work. To start
a stopped issue again, reopen it with the `for-of` label. A ticket the engine files gets the `for-of` label, unless it
files it parked. The engine makes a missing label in the repository.

Questions, answers and stop reasons go to the issue as comments. The engine never reads a comment: answer a question
in the app or in chat. Each comment starts with a hidden mark, so a repeated post edits the same comment.

The engine reads the repository every 30 seconds by default (`pullEverySeconds` changes it), and reads all issues
once every 15 minutes.

## Not supported

- Webhooks: the engine polls.
- A parent issue or a blocker in another repository is not read.
- The `outcomes` list of a scoped install: every issue in the repository is in scope.
- Sort order: GitHub issues have none, so an older issue goes first.
- A create whose answer is lost on the network can file the issue twice: GitHub takes no client id for a new issue.
