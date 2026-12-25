# browser

```bash
outcome-factory browser [--json] [--config <file>]
```

Prints the debugging address of the signed-in browser, or the reason a session may not attach (exit 1).

The signed-in browser is a Chrome the owner signed in to once, on its own profile folder and a fixed debugging port. Set it in the private config: `adapters.agent.browser: { "port": 9333, "profileDir": "~/.outcome-factory/browser/signed-in", "app": "<the browser program that made the profile>" }`. Recent Chrome refuses remote debugging on its default profile, so this is always a dedicated folder. Use the app that made the profile: its sign-ins are encrypted for that app, and another Chrome build opens the same folder signed out.

With `app` set, the engine starts the browser itself. Before an agent run on this machine, when nothing answers on the port, it starts `app` hidden (`--headless=new`, the profile folder, the port, bound to 127.0.0.1), waits for it, and runs the check it has. It shows no window and no Dock icon, and the owner's own Chrome opens as usual beside it. Runs share that one browser; two runs that start together start it once. The engine ends only a browser it started: once no run has used it for 30 minutes, and when the engine stops (an update restart hands jobs over and keeps it). A browser already running on the right folder is attached to and never ended. A browser that does not start is a fault: the step retries and the alarm `engine:browser` shows; no question reaches the owner for it. The one question left is a real expired sign-in, which names the site.

The check never trusts the port alone. It asks the Chrome on the port for its browser process, reads that process's `--user-data-dir`, and passes only on an exact match with `profileDir`. Before each agent run the engine does the same and gives the run `OF_BROWSER_CDP` (the address) or `OF_BROWSER_ERROR` (the reason). With no setting, the reason is that no signed-in browser is set up on this machine; `doctor` (its `signed-in browser` line) and `browser` print the same words. The shipped agent instructions tell a screen task behind a sign-in to read `OF_BROWSER_ERROR` before any other work and to ask with that reason, to attach to `OF_BROWSER_CDP`, never to type a password, and to keep writes in a local copy of the app. A second ticket stopped by the same browser reason joins the first ticket's question and takes its answer.

## Check a clone of the owner's Chrome

```bash
outcome-factory browser check --live --sites <file> [--config <file>]
```

Tests on this machine whether a clone of the owner's Chrome profile opens signed in and leaves his Chrome alone. It copies `Local State` and the profile folder named by `adapters.agent.browser.from` (default `Default`) with APFS clones (`cp -c`) into a new folder under the factory's browser folder. It leaves out caches, extensions, open tabs, history and downloads. It starts the clone hidden, runs 9 checks, ends it and deletes it.

The sites file is a private JSON list of two sites, kept outside the repository: `[{ "name", "address", "signedInMark" }]`. `signedInMark` is a text that only a signed-in page holds.

The 9 checks: `signed-in`, `second-site`, `no-dock`, `no-window`, `link-open`, `link-closed`, `dock-click`, `file-open`, `quit-apart`. Three ways run in order, and the first that passes all 9 wins: A the installed Chrome, hidden; B an unchanged copy of the Chrome app in the factory folder; C Chrome for Testing, given the cookies of the clone over DevTools. The command writes `browser-check.json` beside `work.db`: `{ at, way, checks, tried }`. It never quits, restarts or closes a tab of the owner's Chrome. `link-closed` and `dock-click` need his Chrome closed: they stay `null` until he closes it by himself, and a later run fills them in. Exit 0: all 9 pass. Exit 1: a check failed. Exit 2: a check waits for him to close Chrome. Exit 3: the wait passed 24 hours, so ask him once to quit Chrome.

Measured on this machine on 2026-12-25: the hidden installed Chrome that the engine runs is listed by `lsappinfo` as `BackgroundOnly`, and the owner's Chrome beside it as `Foreground`.

## How many browsers jobs run at once

A slot limits jobs, not the browsers a job starts. When `adapters.agent.environment` sets `CHROME` or `PUPPETEER_EXECUTABLE_PATH`, the engine gives each run on this machine a small launcher in its place. The launcher waits for one of 3 places on the machine and then becomes the browser you set: same process, arguments, input, output and exit code. A place is free again when the browser ends, also when it was killed. A browser with a debugging port or pipe (Playwright, Puppeteer) takes a place too. Give such a tool a start limit longer than its default when many browsers may wait.

A start that waits 10 minutes starts without a place and says so on stderr. The signed-in browser above takes no place. A run on another machine does not get the launcher, and a browser that a job starts by another path than these two is not counted.

Back to the [README](../../README.md) · [all commands](./)
