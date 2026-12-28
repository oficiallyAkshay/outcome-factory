# browser

```bash
outcome-factory browser [--json] [--config <file>]
```

Prints the debugging address of the signed-in browser, or the reason a session may not attach (exit 1).

The signed-in browser is a Chrome the owner signed in to once, on its own profile folder and a fixed debugging port. Set it in the private config: `adapters.agent.browser: { "port": 9333, "profileDir": "~/.outcome-factory/browser/signed-in", "app": "<the browser program that made the profile>" }`. Recent Chrome refuses remote debugging on its default profile, so this is always a dedicated folder. Use the app that made the profile: its sign-ins are encrypted for that app, and another Chrome build opens the same folder signed out.

With `app` set, the engine starts the browser itself. Before an agent run on this machine, when nothing answers on the port, it starts `app` hidden (`--headless=new`, the profile folder, the port, bound to 127.0.0.1), waits for it, and runs the check it has. It shows no window and no Dock icon, and the owner's own Chrome opens as usual beside it. Runs share that one browser; two runs that start together start it once. The engine ends only a browser it started: once no run has used it for 30 minutes, and when the engine stops (an update restart hands jobs over and keeps it). A browser already running on the right folder is attached to and never ended. A browser that does not start is a fault: the step retries and the alarm `engine:browser` shows; no question reaches the owner for it. The one question left is a real expired sign-in, which names the site.

In a browser it started, the engine also closes tabs that jobs leave open. It looks once a minute, and only at pages on `localhost`, `127.0.0.1` or `[::1]`. A page closes when nothing listened on its port at two looks in a row, or when its address and title have not changed for 60 minutes (the engine cannot tell which job uses which tab, and a restart starts the count again). Pages of other sites, the browser's own pages and the last page stay. A browser the engine did not start is left alone. A look or a close that fails is logged and tried again at the next one.

Every agent run on this machine counts as use of the browser, so on a busy machine the 30-minute stop may never come.

The check never trusts the port alone. It asks the Chrome on the port for its browser process, reads that process's `--user-data-dir`, and passes only on an exact match with `profileDir`. Before each agent run the engine does the same and gives the run `OF_BROWSER_CDP` (the address) or `OF_BROWSER_ERROR` (the reason). With no setting, the reason is that no signed-in browser is set up on this machine; `doctor` (its `signed-in browser` line) and `browser` print the same words. The shipped agent instructions tell a screen task behind a sign-in to read `OF_BROWSER_ERROR` before any other work and to ask with that reason, to attach to `OF_BROWSER_CDP`, never to type a password, and to keep writes in a local copy of the app. A second ticket stopped by the same browser reason joins the first ticket's question and takes its answer.

## Check the imported cookies

```bash
outcome-factory browser check --live --sites <file> [--config <file>]
```

Tests on this machine that the owner's cookies, imported into the worker's own browser, open signed-in pages, and that his own Chrome is left alone. It starts Chrome for Testing hidden on a new temporary data folder, imports the cookies of the two sites with `src/cookie-import.mjs`, opens each site, runs 9 checks, ends the browser and deletes the folder. No copy of his profile is ever opened as a running Chrome. The first run shows him the macOS keychain approval window: the command says so in one line and waits up to 5 minutes; a refusal or no answer is a failed run with every check not passed, and the reason.

The sites file is a private JSON list of two sites, kept outside the repository: `[{ "name", "address", "signedInMark" }]`. `signedInMark` is a text, or a CSS selector, that only a signed-in page has. In the result file and in every output the sites are `site 1` and `site 2`: no name, no address and no cookie value.

The 9 checks: `signed-in`, `second-site`, `pictures` (one picture of each page in `browser-check/` beside `work.db`, taken after the mark showed, not one flat colour), `no-dock` (`lsappinfo` lists no process of the worker's browser as a foreground app), `no-window` (no window on screen; the front app is the same before and after), `chrome-untouched` (his Chrome kept its process id, or was not started; no process started on his profile folder; nothing new in the folder; his cookie file has the same name and size), `no-values` (no imported value in the result file, the output or the log), `link-apart` and `file-apart` (a link, and an `.html` file, opened by macOS while the worker's browser runs do not reach it; each opens one small local page in his own browser, once). The command writes `browser-check.json` beside `work.db`: `{ at, way: "import", checks: [{ name, ok, why }] }`. Exit 0: all 9 pass. Exit 1: any other result, also a temporary folder or a browser process left behind. It never quits, restarts or closes a tab of his Chrome, and works the same with his Chrome open or closed.

Measured on 2026-12-27: this Chrome version ties the cookie key to the exact path of the profile folder, so a copy of his profile, opened as a running Chrome, is always signed out. Cookies are therefore imported, never a profile copied. Measured on 2026-12-25: a hidden second Chrome that the engine runs is listed by `lsappinfo` as `BackgroundOnly`, and his Chrome beside it as `Foreground`.

## How many browsers jobs run at once

A slot limits jobs, not the browsers a job starts. When `adapters.agent.environment` sets `CHROME` or `PUPPETEER_EXECUTABLE_PATH`, the engine gives each run on this machine a small launcher in its place. The launcher waits for one of 3 places on the machine and then becomes the browser you set: same process, arguments, input, output and exit code. A place is free again when the browser ends, also when it was killed. A browser with a debugging port or pipe (Playwright, Puppeteer) takes a place too. Give such a tool a start limit longer than its default when many browsers may wait.

A start that waits 10 minutes starts without a place and says so on stderr. The signed-in browser above takes no place. A run on another machine does not get the launcher, and a browser that a job starts by another path than these two is not counted.

Back to the [README](../../README.md) · [all commands](./)

## Cookie import

`src/cookie-import.mjs` reads the owner's own Chrome cookies, read only, and loads the cookies of the sites a run names into the worker's browser over DevTools. `adapters.agent.browser.from` names the profile folder inside the Chrome folder (default `Default`). The cookie file is copied with its `-wal` and `-journal` to a temporary folder, read there and deleted, so the owner's Chrome is never locked or changed. The key comes from the keychain item `Chrome Safe Storage`; the first read shows the owner the macOS approval window. A value that does not decrypt is left out and counted. Each import writes one line of counts, never a name or a value, to `browser-imports.jsonl` beside `work.db` (newest 1,000 kept): `at`, `ok`, `sites`, `cookies`, `skipped`, `prompt`, `same`, `kept`. After a refused key read there is no second prompt within the hour.

## Apps and the browser block

`adapters.agent.browser.apps` names the apps a ticket may need: `{ "<name>": { "address": "https://app.example.com", "signedIn": "<text or selector only a signed-in page has>", "repo": "<repository key>", "reads": ["<addresses that read with POST>"], "keepAlive": ["<addresses that keep a login alive>"], "signOut": ["<sign-out addresses>"] } }`. Only `address` is required. It also names the site whose cookies the engine imports for a run. The name `repo` is kept: it means the app of the ticket's repository.

A ticket's text may hold one fenced block, in JSON:

````
```browser
{ "apps": ["repo"], "changes": [{ "app": "repo", "method": "POST", "path": "/api/verdict", "times": 3 }] }
```
````

`changes` is optional, and each app in it is in `apps`. A ticket with a block needs the signed-in browser, so it runs only on a machine whose sheet has the browser flag. A ticket with the `needs:` label for it and no block keeps the need. The words of a ticket never give or take the need. A block that is not valid JSON gives no need, and the ticket gets one note that names the line.

A run that finds it needs an app its block lacks ends blocked with `"needs": { "app": "<name>" }`. When the settings hold the app, the engine adds it to the block and starts the step again, with no question. This happens once for each app. An app the settings lack becomes one question that names it. The engine does not yet enforce `changes`.

When the engine ends the worker browser, it sends SIGTERM and waits until the browser and every process whose command line names the worker folder have ended, up to `adapters.agent.browser.endWaitMs` milliseconds (default 5000). It then sends SIGKILL to what is left and waits again, and only then deletes the folder. A folder that still cannot be deleted is recorded as a `reap` line in `browser-starts.jsonl` (the cause and the last part of the path) and tried again at the next check. A process that does not name the worker folder is never signalled.
