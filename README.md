<h1 align="center">🏭 Outcome Factory</h1>

<p align="center">
  <b>Turns your goals into finished work, and asks you only what only you can decide.</b>
</p>

<p align="center"><img alt="Alpha" src="https://img.shields.io/badge/status-alpha%20(research%20preview)-c2410c"></p>

> **Alpha (research preview).** Outcome Factory is early software. Expect rough edges and breaking changes between versions. Try it on a repository you can afford to experiment in.

<p align="center"><img alt="A finished run in Outcome Factory: one goal broken into six pieces of work, each with what done means checked off, and a count of how often it came back to you" src="assets/readme/hero.png" width="900"></p>

<p align="center">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/license-MIT-2f6f4e?logo=opensourceinitiative&logoColor=white"></a>
  <a href="https://www.npmjs.com/package/outcome-factory"><img alt="npm version" src="https://img.shields.io/npm/v/outcome-factory?logo=npm&logoColor=white"></a>
  <a href="https://www.npmjs.com/package/outcome-factory"><img alt="npm downloads per week" src="https://img.shields.io/npm/dw/outcome-factory?logo=npm&logoColor=white"></a>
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
npm install -g outcome-factory
outcome-factory init my-factory --repo ~/code/my-app
cd my-factory
outcome-factory serve
```

`--repo` is a local clone of a GitHub repository. In a second terminal, in the same folder, type a goal:

```bash
outcome-factory goal "Add a dark mode. Done when: every page reads well in dark mode."
```

`of` is a short name for `outcome-factory`. The goal becomes ticket `G-1`, and its review writes the build tickets `G-1-1`, `G-1-2` and so on. `outcome-factory status` shows the board. A front end lists it with `GET /api/tickets` and types a goal with `POST /api/goals`. To use Linear as the board, set `LINEAR_API_KEY` and run `init` with `--team <team key>`.

</details>

## Features

Outcome Factory takes the goals you rank and works each one to done, on your own machine.

- 🧭 **Your order holds.** Each goal runs in the lane of its repository or team, in the order you set. A lane has a fixed number of slots, so you can see what runs and why.
- 🔁 **It picks up where it stopped.** A finished step never runs again, through sleep, crashes, restarts and spent accounts.
- 🙋 **It asks, you decide.** A question comes with options and a recommendation. Only the branch that needs your answer waits.
- 🧰 **Bring your own tools.** Your tracker, your code host, your coding agents, your chat, on your machine.
- 📖 **Small enough to read.** About 7,200 lines in 50 files, no dependencies.

## Lanes

A lane is a row: a filter (repositories or tracker teams) and a fixed number of slots. One catch-all lane takes the rest.
Pools run triage and review for every lane. Inside a lane, goals go in your order; one goal waits on another only through a blocker.
The fields are in the [config README](template/README.md#a-lane).

A config with the old lanes by jobs (`min`, `max`, `rank`) still loads, mapped like this:

| Old lane | New place |
| --- | --- |
| Jobs all `review` or `triage` | A pool with the old `max` as its slots. |
| Any other lane | One catch-all lane: the first such lane's id, and the old `slots` less the pool slots (at least 1). |
| A lane that lists `outcomes` | Stays a lane by outcomes: it keeps its id, outcomes, jobs, mode, `rank` and `min`. |
| `outcomeMax`, `aging` | Dropped. |

Save the lanes once from the web page, or by hand, to write the new form. The page refuses to save over a lane by outcomes (it would drop the outcomes): edit the file by hand.

## Fit

Use it when:

- You have more goals than hours, and each one takes many steps over days.
- You want work to keep going while you sleep, and to wait for you only where your call matters.
- Your code is on GitHub. Your goals can stay in the engine's own board, or in Linear.

Look elsewhere when:

- You want to drive several coding agents by hand from one terminal: [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) does that.
- You want a board to plan and review each agent's diff yourself: [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) does that.

On a Mac, the app is all you need. From a terminal, it needs Node 22.13 or newer on a Mac or a Linux machine: install it from npm as the outcome-factory package, then follow [CONTRIBUTING](.github/CONTRIBUTING.md) to write your first config.

## How it compares

| | Outcome Factory | [smtg-ai/claude-squad](https://github.com/smtg-ai/claude-squad) | [BloopAI/vibe-kanban](https://github.com/BloopAI/vibe-kanban) |
| --- | --- | --- | --- |
| Work tracker | Own board or Linear | None | Own board |
| Unattended runs | ✅ | Experimental | ❌ |
| Resume after a crash | ✅ | ❌ | ❌ |
| Questions to you | Chat | ❌ | ❌ |
| Coding agents | Any CLI | Any CLI | Ten presets |
| Installation | npm | Homebrew | npm |

## Security and limits

It uses the logins you already have: your coding agent's own login, the GitHub CLI's login, a Linear API key and a chat webhook, each read from your config at run time.

- ❌ sends your files anywhere. Your code goes only to the coding agent you chose
- ✅ updates itself by default: a minute after start and then every 6 hours, `serve` checks the latest GitHub release, installs a newer one and restarts on it. Turn it off with `"update": { "auto": false }` in the config
- ❌ sends telemetry. It talks only to your tracker, GitHub, your chat and your coding agent
- ❌ runs in a cloud. Its memory is one local file on your machine

The coding agent runs unattended in its own git worktree, with leave to edit files and run commands there (tests, commits, pushes) without asking. Set `adapters.agent.permissionMode` to a stricter mode if you want a prompt, but an unattended run then stops at the first command.

By default its API listens on your own machine only, and every `/api/` request needs the token (`OF_TOKEN`, else the one in `engine.json`) except `GET /api/version` and `GET /api/blobs/:hash`.
