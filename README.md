<h1 align="center">🏭 Outcome Factory</h1>

<p align="center">
  <b>Turns your goals into finished work, and asks you only what only you can decide.</b>
</p>

<p align="center"><img alt="Alpha" src="https://img.shields.io/badge/status-alpha%20(research%20preview)-c2410c"></p>

> **Alpha (research preview).** Outcome Factory is early software. Expect rough edges and breaking changes between versions. Try it on a repository you can afford to experiment in.

<p align="center"><img alt="A finished run in Outcome Factory: one goal broken into six pieces of work, each with what done means checked off, and a count of how often it came back to you" src="assets/readme/hero.png" width="900"></p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/license-MIT-2f6f4e?logo=opensourceinitiative&logoColor=white"></a>
  <a href="../../releases/latest"><img alt="latest release" src="https://img.shields.io/github/v/release/oficiallyAkshay/outcome-factory?logo=github&logoColor=white"></a>
  <a href="https://github.com/oficiallyAkshay/clonometer"><img alt="clones of this repository, last seven days and all time" src="https://img.shields.io/badge/dynamic/json?url=https://raw.githubusercontent.com/oficiallyAkshay/outcome-factory/badges/clones.json&query=$.badge&label=clones&logo=github&logoColor=white"></a>
  <a href="https://github.com/oficiallyAkshay/clonometer"><img alt="views of this repository, last seven days and all time" src="https://img.shields.io/badge/dynamic/json?url=https://raw.githubusercontent.com/oficiallyAkshay/outcome-factory/badges/views.json&query=$.badge&label=views&logo=github&logoColor=white"></a>
</p>

<p align="center">Works with<br>
  <a href="https://github.com/anthropics/claude-code"><img alt="Claude Code" src="https://img.shields.io/badge/Claude%20Code-1e1b4b?logo=claude&logoColor=white"></a>
  <a href="https://github.com/openai/codex"><img alt="Codex" src="https://img.shields.io/badge/Codex-1e1b4b?logo=data:image/svg%2bxml;base64,PHN2ZyBmaWxsPSJ3aGl0ZSIgcm9sZT0iaW1nIiB2aWV3Qm94PSIwIDAgMjQgMjQiIHhtbG5zPSJodHRwOi8vd3d3LnczLm9yZy8yMDAwL3N2ZyI+PHRpdGxlPk9wZW5BSTwvdGl0bGU+PHBhdGggZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4="></a>
  <a href="https://github.com/google-gemini/gemini-cli"><img alt="Gemini CLI" src="https://img.shields.io/badge/Gemini%20CLI-1e1b4b?logo=googlegemini&logoColor=white"></a>
  <a href="https://linear.app"><img alt="Linear" src="https://img.shields.io/badge/Linear-1e1b4b?logo=linear&logoColor=white"></a>
  <a href="https://slack.com"><img alt="Slack" src="https://img.shields.io/badge/Slack-1e1b4b?logo=data:image/svg%2bxml;base64,PHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU+U2xhY2s8L3RpdGxlPjxwYXRoIGZpbGw9IndoaXRlIiBkPSJNNS4wNDIgMTUuMTY1YTIuNTI4IDIuNTI4IDAgMCAxLTIuNTIgMi41MjNBMi41MjggMi41MjggMCAwIDEgMCAxNS4xNjVhMi41MjcgMi41MjcgMCAwIDEgMi41MjItMi41MmgyLjUydjIuNTJ6TTYuMzEzIDE1LjE2NWEyLjUyNyAyLjUyNyAwIDAgMSAyLjUyMS0yLjUyIDIuNTI3IDIuNTI3IDAgMCAxIDIuNTIxIDIuNTJ2Ni4zMTNBMi41MjggMi41MjggMCAwIDEgOC44MzQgMjRhMi41MjggMi41MjggMCAwIDEtMi41MjEtMi41MjJ2LTYuMzEzek04LjgzNCA1LjA0MmEyLjUyOCAyLjUyOCAwIDAgMS0yLjUyMS0yLjUyQTIuNTI4IDIuNTI4IDAgMCAxIDguODM0IDBhMi41MjggMi41MjggMCAwIDEgMi41MjEgMi41MjJ2Mi41Mkg4LjgzNHpNOC44MzQgNi4zMTNhMi41MjggMi41MjggMCAwIDEgMi41MjEgMi41MjEgMi41MjggMi41MjggMCAwIDEtMi41MjEgMi41MjFIMi41MjJBMi41MjggMi41MjggMCAwIDEgMCA4LjgzNGEyLjUyOCAyLjUyOCAwIDAgMSAyLjUyMi0yLjUyMWg2LjMxMnpNMTguOTU2IDguODM0YTIuNTI4IDIuNTI4IDAgMCAxIDIuNTIyLTIuNTIxQTIuNTI4IDIuNTI4IDAgMCAxIDI0IDguODM0YTIuNTI4IDIuNTI4IDAgMCAxLTIuNTIyIDIuNTIxaC0yLjUyMlY4LjgzNHpNMTcuNjg4IDguODM0YTIuNTI4IDIuNTI4IDAgMCAxLTIuNTIzIDIuNTIxIDIuNTI3IDIuNTI3IDAgMCAxLTIuNTItMi41MjFWMi41MjJBMi41MjcgMi41MjcgMCAwIDEgMTUuMTY1IDBhMi41MjggMi41MjggMCAwIDEgMi41MjMgMi41MjJ2Ni4zMTJ6TTE1LjE2NSAxOC45NTZhMi41MjggMi41MjggMCAwIDEgMi41MjMgMi41MjJBMi41MjggMi41MjggMCAwIDEgMTUuMTY1IDI0YTIuNTI3IDIuNTI3IDAgMCAxLTIuNTItMi41MjJ2LTIuNTIyaDIuNTJ6TTE1LjE2NSAxNy42ODhhMi41MjcgMi41MjcgMCAwIDEtMi41Mi0yLjUyMyAyLjUyNiAyLjUyNiAwIDAgMSAyLjUyLTIuNTJoNi4zMTNBMi41MjcgMi41MjcgMCAwIDEgMjQgMTUuMTY1YTIuNTI4IDIuNTI4IDAgMCAxLTIuNTIyIDIuNTIzaC02LjMxM3oiLz48L3N2Zz4="></a>
  <a href="https://github.com"><img alt="GitHub" src="https://img.shields.io/badge/GitHub-1e1b4b?logo=github&logoColor=white"></a>
</p>

## Get started on a Mac

No terminal and no other accounts. You need a Claude account and a GitHub account.

1. [Download Outcome Factory for Mac](../../releases/latest/download/OutcomeFactory.dmg) and drag it to Applications.
2. Open it. The setup guide signs you in to Claude and to GitHub in your browser, and asks which project to work on.
3. Type a goal and say when it is done, for example: "Add a dark mode. Done when every page reads well in dark mode."

Outcome Factory splits the goal into pieces, builds each one, and merges it into your project. It asks you only when a choice is yours. When every piece is in, it checks the goal and closes it. Your goals stay on your Mac; no Linear or other tracker is needed.

<details>
<summary>From a terminal (for developers)</summary>

Needs Node 22.13 or newer, Claude Code signed in, and the GitHub CLI signed in (`gh auth login`).

```bash
gh release download --repo oficiallyAkshay/outcome-factory --pattern '*.tgz'
npm install -g ./outcome-factory-*.tgz
outcome-factory init my-factory --repo ~/code/my-app
cd my-factory
outcome-factory serve
```

`--repo` is a local clone of a GitHub repository. In a second terminal, in the same folder, type a goal:

```bash
outcome-factory goal "Add a dark mode. Done when: every page reads well in dark mode."
```

`of` is a short name for `outcome-factory`. The goal becomes ticket `G-1`, and its review writes the build tickets `G-1-1`, `G-1-2` and so on. `outcome-factory status` shows the board. A front end lists it with `GET /api/tickets` and types a goal with `POST /api/goals`. `outcome-factory claude` checks that Claude Code is found and signed in, whatever way you installed it. To use Linear as the board, set `LINEAR_API_KEY` and run `init` with `--team <team key>`.

</details>

## Features

Outcome Factory takes the goals you rank and works each one to done, on your own machine.

- ✅ **Done when, line by line.** Each goal lists what done means. A line holds the tickets that serve it and is checked as soon as they finish. The goal closes only after one last review of the whole.
- 🗺️ **One graph of all your work.** Every goal sits on one map, in the work stream of its repository, with what waits on what. Work starts only when everything upstream of it is done.
- 🙋 **Questions with pictures.** A question gives one choice for each thing, says what each choice changes, and can show labelled pictures. A no with a note sends the work back. You never get the same pick twice.
- 📝 **Plans with versions.** A plan reaches you only after three clean reviews. Each version (v1, v2) is named in its approval question and carried to the tickets built from it.
- 🔄 **Live Linear sync.** Link changes arrive within 10 seconds and everything else within 15 minutes. Linear's default statuses work with no settings, and each status the engine writes is read back so the tracker wins.
- 🔁 **It picks up where it stopped.** A finished step never runs again, through sleep, crashes, restarts and spent accounts. A failed run asks you "Try again" or "Drop it".
- 🐳 **Runs in Docker.** Tickets can run in Docker containers on Railway, as many at once as you set, while the engine and its state stay on your machine ([setup](docs/guides/cell.md#turn-it-on)).
- 🧰 **Bring your own tools.** Your tracker, your code host, your coding agents, your chat, on your machine.
- 📖 **Small enough to read.** A small engine with no dependencies.

<p align="center"><img alt="The graph: demo goals in three work streams (games, apps, everything else), each card with its Done when lines and a badge for each open question" src="assets/readme/graph.png" width="900"></p>

<table>
  <tr>
    <td width="50%"><img alt="One demo goal card: an endless runner for the offline page, with four Done when lines, two met at review and two with no ticket yet" src="assets/readme/outcome-card.png"></td>
    <td width="50%"><img alt="A demo question: which home-screen widget design ships, with a suggested choice, its pros and cons, and two labelled pictures for each choice" src="assets/readme/question.png"></td>
  </tr>
</table>

## Work streams

A work stream (a lane in the config) is a row: a filter (repositories or tracker teams) and a fixed number of slots. An outcome's `stream:<id>` label puts it in that work stream. One catch-all work stream takes the rest, and asks you which work stream runs each outcome in it. A config with no work stream (one made by an earlier version, or by hand) loads with one catch-all work stream `main` of 2 slots; it is written to the file on its first change.
Pools run jobs such as triage for every work stream. An outcome's review and a proof check run on this machine, each in a slot of its work stream. Inside a work stream, goals go in your order; one goal waits on another only through a blocker.
The fields are in the [config README](template/README.md#a-lane).

## Fit

Use it when:

- You have more goals than hours, and each one takes many steps over days.
- You want work to keep going while you sleep, and to wait for you only where your call matters.
- Your code is on GitHub. Your goals can stay in the engine's own board, in Linear, in GitHub Issues ([setup](docs/github-issues.md)), or in Jira (alpha, [setup](docs/jira.md)).

Look elsewhere when:

- You want to drive several coding agents by hand from one terminal: [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) does that.
- You want a board to plan and review each agent's diff yourself: [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) does that.

On a Mac, the app is all you need. From a terminal, it needs Node 22.13 or newer on a Mac or a Linux machine: install the package from the latest GitHub release, then follow [CONTRIBUTING](.github/CONTRIBUTING.md) to write your first config.

## How it compares

| | Outcome Factory | [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) | [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) |
| --- | --- | --- | --- |
| Work tracker | Own board, Linear, GitHub Issues or Jira | None | Own board |
| Unattended runs | ✅ | Experimental | ❌ |
| Resume after a crash | ✅ | ❌ | ❌ |
| Questions to you | Chat | ❌ | ❌ |
| Coding agents | Any CLI | Any CLI | Ten presets |
| Installation | Mac app or release package | Homebrew | npm |

## Security and limits

It uses the logins you already have: your coding agent's own login, the GitHub CLI's login, a Linear API key and a chat webhook, each read from your config at run time.

- ❌ sends your files anywhere you did not choose. Your code goes only to your coding agent and, if you turn on Docker containers, to the ones in your own Railway project
- ✅ updates itself by default: a minute after start and then every 5 minutes, `serve` checks the latest GitHub release, installs a newer one and restarts on it. Turn it off with `"update": { "auto": false }` in the config
- ✅ sends usage data only if you turn it on: anonymized counts and timings, never your words, code or names. The Mac app asks once during setup, shares every 6 hours, and stays off until you confirm. Otherwise it talks only to your tracker, GitHub, your chat, your coding agent and the machines you add
- ❌ keeps its memory in a cloud. That is one local file on your machine, also when tickets run in containers

The coding agent runs unattended in its own git worktree, with leave to edit files and run commands there (tests, commits, pushes) without asking. Set `adapters.agent.permissionMode` to a stricter mode if you want a prompt, but an unattended run then stops at the first command.

The agent gets only a few variables of the engine's environment. To give every run more, such as a folder first on `PATH` so it runs your own copy of a tool, list them in `adapters.agent.environment`: `{ "PATH": "~/tools/bin:${PATH}", "MY_TOOL_DIR": "~/tools/my-tool" }`. A leading `~/` is your home folder, and `${NAME}` is that variable's value. The variables of a login and of a step's secrets win over these.

By default its API listens on your own machine only, and every `/api/` request needs the token (`OF_TOKEN`, else the one in `engine.json`) except `GET /api/version` and `GET /api/blobs/:hash`.
