# Jira as the board

The engine can use one Jira Cloud project's issues as its tickets. The adapter is in **alpha**: it passes the same
contract tests as the Linear and GitHub Issues adapters, against a fake of the Jira REST API v3. It has not run
against a live Jira site yet. See [What is untested](#what-is-untested).

## Set it up

1. Make an API token for the account the engine works as (Atlassian account settings, Security, API tokens). The
   engine reads it from `JIRA_API_KEY` and the account's email from `JIRA_EMAIL`, or from `apiKey` and `email` in the
   config. With no email, the token is sent as a bearer token.
2. Put the tracker in the config:

   ```json
   "adapters": {
     "tracker": { "kind": "jira", "site": "your-site.atlassian.net", "team": "PROJ" }
   }
   ```

   `site` is your Jira site. `team` is the project key: issue `PROJ-12` is ticket `PROJ-12`. `issueType` names the type
   of a new issue (default `Task`), and `subtaskType` the type of a new issue under a task (default `Subtask`; a
   company-managed project often calls it `Sub-task`). `teamRepos` (`{ "PROJ": "app" }`) names the repository a ticket
   with no `repo:` label is built in.
3. Run `outcome-factory doctor`. The `tracker key` line says whether `JIRA_API_KEY` is found.

## How issues map to tickets

| In Jira | In the engine |
| --- | --- |
| A status in the To Do or In Progress category | Open: the engine starts it |
| A status named Backlog or Triage | Held: never started. An outcome here holds every ticket under it |
| A status in the Done category | Done |
| A Done-category status or resolution that reads cancelled, won't do, declined or duplicate | Cancelled |
| An epic, or a task with sub-tasks | An outcome: the engine reviews it, never builds it |
| The `parent` field | The outcome a ticket is under |
| A "Blocks" link ("is blocked by") | A blocker |
| `job:<name>`, `repo:<name>`, `role:<name>` labels | The ticket's job, repository and roles |

A status maps by its name first, then by its category, and `states.in` and `states.out` in the config override
both, as for Linear. The engine moves an issue with its workflow's transitions: to `To Do`, `In Progress`, `Done`
and, when it stops the work, `Canceled` (or the first status whose name reads cancelled). A workflow with no
transition to a status gets one finding, and the engine writes nothing. A ticket the engine files under a task is a
sub-task, and under an epic it is an issue of `issueType`. A ticket filed to start moves out of a Backlog first status.

Questions, answers and stop reasons go to the issue as comments. The engine never reads a comment: answer a question
in the app or in chat. The engine keeps the id of each comment it posts in an issue property
(`outcome-factory.comments`), so a repeated post edits the same comment.

Jira text is rich text (Atlassian Document Format). The engine reads headings as `#` lines, list items as `- ` lines
and task items as `- [ ]` or `- [x]` lines, so a Done-when task list works. It writes text as one paragraph per line.

The engine reads the project every 30 seconds by default (`pullEverySeconds` changes it), and reads all issues once
every 15 minutes.

## What is untested

These parts follow the Jira REST API v3 reference (its OpenAPI file and the rate limiting and basic auth pages), but
no test has run them on a live Jira site:

- The sign-in: basic auth with the email and API token. The bearer fallback (Jira Data Center tokens) is untested.
- The direction of a new "Blocks" link: the engine sends the blocker as `inwardIssue`. If Jira reverses it, blockers
  come out turned around.
- The search: `POST /rest/api/3/search/jql` with `nextPageToken`, and the relative time (`updated >= "-5m"`) the pull
  uses to avoid the time zone of the JQL clock.
- Transitions in a workflow with conditions, validators or a required screen (such as a resolution field): the move
  fails or stops part way.
- Status names: a workflow whose names differ from To Do, In Progress, Done and Canceled needs `states.out`.
- Issue type names (`Task`, `Subtask`) in a project that names them differently.
- Rich text that Jira stores in a way the reader does not know (tables, panels, mentions): it reads as plain text, and
  a ticked Done-when line rewrites the description as plain paragraphs.
- Rate limits: the engine waits until `X-RateLimit-Reset` after a 429, or one minute when it is missing. `Retry-After`
  is not read.

## Not supported

- Webhooks: the engine polls.
- Jira Data Center and Server (the adapter uses the Cloud REST API v3).
- A parent or a blocker in another project is read as an id, but its tickets are not.
- The `outcomes` list of a scoped install: every issue in the project is in scope.
- Rank: the engine does not read Jira's rank, so an older issue goes first.
- A create whose answer is lost on the network can file the issue twice: Jira takes no client id for a new issue.
