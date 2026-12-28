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

## How many browsers jobs run at once

A slot limits jobs, not the browsers a job starts. When `adapters.agent.environment` sets `CHROME` or `PUPPETEER_EXECUTABLE_PATH`, the engine gives each run on this machine a small launcher in its place. The launcher waits for one of 3 places on the machine and then becomes the browser you set: same process, arguments, input, output and exit code. A place is free again when the browser ends, also when it was killed. A browser with a debugging port or pipe (Playwright, Puppeteer) takes a place too. Give such a tool a start limit longer than its default when many browsers may wait.

A start that waits 10 minutes starts without a place and says so on stderr. The signed-in browser above takes no place. A run on another machine does not get the launcher, and a browser that a job starts by another path than these two is not counted.

Back to the [README](../../README.md) · [all commands](./)

<<<<<<< HEAD
## Tabs of each run (the keeper and the relay)

Runs share the one worker browser, each in tabs of its own. When the engine started the browser, it also starts a small process beside it, the keeper, and names it in the same record file (`keeper`: its process, control port and key). The keeper holds one DevTools connection open for as long as the browser runs (Node's own `WebSocket`; it follows new tabs with `Target.setDiscoverTargets`, whose events name the opener of a pop-up), the relay and the table of who owns which tab. It carries no job tag, so it outlasts a job and an update restart of the engine, and the new engine finds it through the record. When the keeper ends, it ends the worker's browser with it, and the engine ends the keeper whenever it ends the browser.

A run with an id gets `OF_BROWSER_CDP`: `http://127.0.0.1:<relay port>/<key>`, the address of a relay with a key for this run only; the raw port is not given to a run. A Playwright `connectOverCDP` script can use it. Through the relay the run sees its own tabs, opens more (`Target.createTarget`, `/json/new`), and controls them. A tab or pop-up opened from a run's tab (`openerId`) belongs to the same run. A run that asks for another run's tab gets "no such tab". A made-up key is "no such run".

The relay refuses the commands that act on the whole browser: `Browser.*` (except `getVersion`), `Storage.*`, `Network.getCookies`, `getAllCookies`, `setCookie`, `setCookies`, `deleteCookies`, `clearBrowserCookies`, `Page.setDownloadBehavior`, `SystemInfo.*` and `IO.*`. Only the engine sets cookies, through the keeper's control port. A new tab is a normal desktop page (1440 by 900); a run can set a phone size for its own tab with `Emulation.setDeviceMetricsOverride`.

**The relay is a guard against mistakes, not a wall.** A worker on this machine that looks for the browser's raw debugging port can find it, and a page script can still read what the page may read. Runs share one login: a sign-out in one tab signs all of them out, and may end that login for the owner too. A run must not open a sign-out address named in the app's settings.

Each line of `browser-starts.jsonl` has a field `owned`: `true` when every open tab belongs to exactly one running run (or to the engine's own look) and no relay key reaches a tab of another run; `false` when one does not (a tab of a run that has ended counts, until its tabs are closed); `null` when no tab is open or there is no keeper yet (the start look). A proof counts the looks whose `owned` is not null.

Not yet built: importing the owner's cookies for a run (the keeper takes the cookies in its `cookies` order; the importer module is a separate change), closing a run's tabs at its end, blocking the writes of a run, and starting a run's step again after the worker browser restarts.
=======
## Cookie import

`src/cookie-import.mjs` reads the owner's own Chrome cookies, read only, and loads the cookies of the sites a run names into the worker's browser over DevTools. `adapters.agent.browser.from` names the profile folder inside the Chrome folder (default `Default`). The cookie file is copied with its `-wal` and `-journal` to a temporary folder, read there and deleted, so the owner's Chrome is never locked or changed. The key comes from the keychain item `Chrome Safe Storage`; the first read shows the owner the macOS approval window. A value that does not decrypt is left out and counted. Each import writes one line of counts, never a name or a value, to `browser-imports.jsonl` beside `work.db` (newest 1,000 kept): `at`, `ok`, `sites`, `cookies`, `skipped`, `prompt`, `same`, `kept`. After a refused key read there is no second prompt within the hour.
>>>>>>> origin/main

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
