# browser

```bash
outcome-factory browser [--json] [--config <file>]
outcome-factory browser check [--live]
```

Prints the debugging address of the worker browser, or the reason a session may not attach (exit 1).

## One browser for each job

A job that names an app gets a browser of its own. The engine's code starts it and proves it signed in before the agent starts, so the agent never looks for one.

- **Its own.** Each job gets its own Chrome for Testing, data folder (`<browser folder>/jobs/<run>/worker`), free port, keeper and relay. No job reaches the tabs or the cookies of another job's browser. Both Macs use the same code (`src/job-browser.mjs`).
- **Proof first.** The engine imports the cookies of the ticket's apps, sets the write block, plants one change and gives the run its address in `OF_BROWSER_CDP`. Then it opens each app that has a `signedIn` text in that browser and looks for it. The agent starts only when every one shows it.
- **Repair order.** A signed-out app gets a new cookie import, then Sign in with Google, then the app's 1Password item. Only then does the engine give up or ask ([Sign-in check](#sign-in-check)).
- **Restart at the same address.** The engine looks at the browser about once a second. When it or its keeper ends or stops answering, the engine starts a new one, proves it again and keeps the address the agent holds. At most 5 restarts that work are made in one job. A start that does not work is tried again after 5, 15, 30 and then every 60 seconds, for as long as the job runs. After 2 restarts that are refused because the app is signed out or the keychain refused, there are no more, so no sign-in is tried again and again.
- **At most 3 at once** on one machine. A fourth job waits up to 10 minutes for a place, then is refused.
- **The end.** The browser and its folder are deleted when the job ends. A browser whose job process died is swept away later.
- **Order of places.** Railway stays first. A Railway cell holds no browser, so it refuses such a job at once and the run goes to the next place with no failed try.

The settings name one `port` and one `profileDir`. Each job's browser takes a copy of them with its own folder and port. The shared browser on that port stays for `browser check`, the sign-in check of the engine's Mac and the routine checks.

## How a worker gets your logins

You sign in only in your own Chrome. The engine reads that Chrome's cookies, read only, and copies the ones for the apps you name into a hidden browser of the engine's own. A worker never opens a copy of your profile as a running Chrome: such a copy is always signed out, because Chrome ties a profile's logins to the folder and the key store of its own user.

The copy needs one approval, once: the first import asks the macOS keychain for the key that decrypts your Chrome cookies. Choose "Always Allow" and later imports ask nothing. The engine never writes a cookie to a log or a file outside the worker browser's own folder.

## The setting

In the private config, under `adapters.agent.browser`:

```json
{
  "port": 9333,
  "profileDir": "~/.outcome-factory/browser/worker",
  "app": "<the Chrome for Testing program>",
  "apps": { "example": { "hosts": ["example.com"] } }
}
```

- `apps` names each app a ticket may need, and the sites that hold its login. The names are the ones a worker gives when it needs a login.
- `app` is the worker's browser: Chrome for Testing, not your own Chrome. The engine starts it hidden (`--headless=new`, the profile folder, the port, bound to 127.0.0.1). It shows no window and no Dock icon, and your own Chrome, its Dock icon and your windows stay as they are.
- `port` and `profileDir` are fixed for the shared browser; a job's browser takes its own folder and port beside them. The check never trusts the port alone: it reads the profile folder of the Chrome behind it and passes only on an exact match.

## Tabs

Each run that needs the browser works in tabs of its own in its job's browser. It opens pages and clicks as a person does, and it takes pictures as in any Chrome, so screen checks and design reviews run on these pages. A run leaves its tabs open: the engine ends the browser with the job.

A run that has the need (its ticket or step names the signed-in browser) is told this, in the shipped build, audit and review instructions. A run with no need gets one sentence only: when it needs a page behind a sign-in, it ends blocked with `"needs": { "app": "<name>" }`, and the known names are the keys of `apps`. With no app in the settings it gets nothing. A board's own index folder gets the same text by the same include.

A page that asks for a sign-in anyway ends the run blocked with the app's name. The agent of a run never types a password, never presses "sign out" and never reads or prints a cookie. The engine's own code may type a password, only as [Sign in with 1Password](#sign-in-with-1password) says.

## Writes

A change to a live app works only when the ticket names it; the one other case is the engine's own sign-in, in a tab that no run owns. While it runs, it may post to the sign-in hosts: Google's sign-in host and the app's own (its `hosts`, and the hosts of its `address` and `signInAddress`) for Sign in with Google, and the hosts of the item for Sign in with 1Password. The keeper's guard holds every request of every tab, pop-up, frame and service worker of the worker browser at the browser's network layer, and lets only these out: GET, HEAD and OPTIONS; pages on this machine (`127.0.0.1`, `localhost`) except the engine's own port and any address the settings give to an app; addresses an app lists in `reads` or `keepAlive`; and a change the ticket's browser block names (`app`, `method`, `path`, `*` for one part of a path) while its `times` is not used up. `times` is counted for the ticket, so a step that starts again never sends a change twice. The browser's debugging port is refused for every request. A web socket is refused unless the app sets `wsReads`. Sites of banks, brokers, crypto, payment companies and tax offices are refused for every request and cannot be named on a ticket: the engine ships a short list and `refusedSites` in the settings only adds to it, and the cookie import leaves their cookies out. A refused request gets a 403 whose text names the method and address (never a query, body or cookie), and is written once on the ticket. A GET that changes data cannot be told from a read: the sign-out addresses are the one named case. A web socket is refused from a page's first script, a frame, a pop-up and a dedicated or service worker alike: the guard's script goes into each document with its response and into each worker before its first line, and the browser's blocked-address list is the second wall. One ticket at a time may hold changes for an app: a ticket whose browser block names `changes` for an app waits, as for any blocker, while another open run belongs to a ticket that names changes for the same app, and its card says which ticket it waits for. A ticket that only reads never waits for this. At each start of the browser, and at each hourly look, the keeper plants one change on a page of its own under a made-up app name, on a route that changes each time (click, form, pop-up, frame, service worker, beacon, web socket, web socket from a worker, refused site); if it arrives, or the guard did not see it, the browser is ended and no run gets a tab. The result is `guard` and `route` in `browser-starts.jsonl`.

## An item of the run's own, and pretended changes

Two settings of an app let an audit press the controls of a live page without a change to anything real. `*` in a ticket's browser block stands for any id, so they are the way for a run to save its own draft without opening every real post.

```json
"apps": { "example": {
  "ownItem": {
    "make": { "method": "POST", "path": "/api/copy" },
    "idField": "item.id",
    "changes": [{ "method": "PATCH", "path": "/api/items/{id}" }],
    "remove": { "method": "DELETE", "path": "/api/items/{id}" }
  },
  "pretend": [{ "method": "POST", "path": "/api/items/*/schedule", "status": 200, "body": "{\"ok\":true}" }],
  "designDefaults": { "browser": true, "ownerReview": "no" }
} }
```

- `ownItem.make` is the one request that makes a copy. It goes out once for each job, also after the job's browser starts again: it is written in the job's own folder (`own-made.jsonl`) before it leaves. A step that starts again makes its item anew, because the engine removed the first one when the job ended. The guard keeps the id from the answer's field `idField` (a dotted name; a plain id of letters, digits and `_ . : -` only) in the keeper's own file `own-items.json`.
- `ownItem.changes` are the changes allowed on that id. `{id}` stands for the id the run made, and for no other. The same change to another id, and any change not listed, stays refused.
- `ownItem.remove` takes the item away. The engine sends it through the signed-in browser when the run ends, and at the next run for an item a run that died left. It removes only ids it kept itself, never an item of yours. A removal that fails stays kept for the next time.
- `pretend` lists changes that never leave the browser. Each gets the `status` and `body` the settings give, so a control such as Schedule can be pressed and nothing real moves.
- `designDefaults` gives a design audit of the app its browser need (`browser: true`) and its `Owner review` (`yes` or `no`). A ticket that says only "Run a FULL design audit on <app>" then needs no more text. A browser block or an `Owner review:` line on the ticket wins.

## Clean-up

A job's browser ends with its job, with its tabs, downloads and folder. In the shared browser the engine closes the tabs that runs leave open. It looks once a minute, and only at pages on `localhost`, `127.0.0.1` or `[::1]` and at the tabs of finished runs. The browser's own pages and the last page stay. The engine ends only a browser it started: once no run has used it for 30 minutes, and when it stops (an update restart hands jobs over and keeps it). A browser that does not start is a retried fault with the alarm `engine:browser`; no question reaches you for it.

## Checks

- `browser check` runs the routine check by hand and prints one line for each of its 6 parts (exit 1 on a fault). It starts no browser and opens no page. On a machine that is not a Mac, or with no browser set, it says "not set" and raises nothing.
- `browser check --live` also opens one page of each app in a tab of its own and says whether the page shows a signed-in view.
- `doctor` prints one line, `browser logins`: the time and result of the last import, the worker browser's state, and the last check. It reads the newest lines of `browser-imports.jsonl` and `browser-starts.jsonl` in the state folder, and says "none yet" for a missing file.

## The routine check

The engine checks the shared worker browser each hour, and once after an engine update or a new Chrome for Testing. A job's own browser is not counted as a second one. It costs no model call, never opens a page in your Chrome and never reads your keychain. A check that takes longer than 30 seconds is stopped and counts as one fault of the check.

| Part | Passes when |
|---|---|
| 1 folders | no data folder of a worker browser that is not running, and no temporary cookie copy older than 10 minutes |
| 2 tabs | no tab and no download folder of a run that is not running |
| 3 one-browser | at most one worker browser; it is Chrome for Testing and runs the worker's data folder. Only a Chrome program counts: a shell or script whose command only names the folder does not |
| 4 quiet | the quiet checks of the start pass |
| 5 write-block | the write block stops a planted change, on the next route in turn (only when the browser runs already; the check does not start it) |
| 6 import | the newest line of `browser-imports.jsonl` says the import worked with no prompt and left your cookie file the same |

A fault of 1 or 2 is repaired at once and logged. A fault that is there again at the next check raises one alarm (`engine:browser`), not one an hour. A fault of 3, 4, 5 or 6 closes the browser to new runs until the check passes: a run that needs it waits, and nobody is asked. The note is `browser-closed.json` in the state folder. After a close the engine looks again after 5 minutes, not after an hour; the note holds `retryAt`.

Every 15 minutes, for each app in `apps`, the engine does what a run does and changes nothing: it imports the app's cookies, opens the app's `address` in a tab of its own, looks for its `signedIn` mark, plants one change for the write block, and closes the tab. It writes the records a run writes: a line in `browser-imports.jsonl`, a look in `browser-starts.jsonl` (`when: "run-end"`, with the quiet `checks`, `guard`, `route` and `owned`: whether each open tab had one running owner while the app's tab was open) and a line in `browser-runs.jsonl` with `run: "planted-<time>"`. A signed-out app is recorded and asks you nothing.

## Limits

- Every worker can use the logins of the apps its ticket names. Treat a login you import as lent to all workers of that ticket.
- The guards stop mistakes. They are no wall: a worker that is set on harm can still do it with the login it has.
- A site may sign you out because the worker shares your login. Some sites end a session when two places use it.
- A site that ties a login to one device may refuse an imported cookie. The check then shows the app as signed out.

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

A start that waits 10 minutes starts without a place and says so on stderr. The signed-in browsers above take none of these places: a job's browser has its own 3 places ([One browser for each job](#one-browser-for-each-job)). A run on another machine does not get the launcher, and a browser that a job starts by another path than these two is not counted.

Back to the [README](../../README.md) · [all commands](./)

## Tabs of each run (the keeper and the relay)

Each job's browser has a small process beside it, the keeper, named in the browser's record file (`keeper`: its process, control port and key). The keeper holds one DevTools connection open for as long as the browser runs (Node's own `WebSocket`; it follows new tabs with `Target.setDiscoverTargets`, whose events name the opener of a pop-up), the relay and the table of who owns which tab. It carries no job tag, so it outlasts a restart of the engine. When the keeper ends, it ends its browser with it, and the engine ends the keeper whenever it ends the browser.

A run with an id gets `OF_BROWSER_CDP`: `http://127.0.0.1:<relay port>/<key>`, the address of a relay with a key for this run only; the raw port is not given to a run. A Playwright `connectOverCDP` script can use it. Through the relay the run sees its own tabs, opens more (`Target.createTarget`, `/json/new`), and controls them. A tab or pop-up opened from a run's tab (`openerId`) belongs to the same run. A run that asks for another run's tab gets "no such tab". A made-up key is "no such run".

The relay refuses the commands that act on the whole browser: `Browser.*` (except `getVersion`; `Browser.setDownloadBehavior`, which Playwright sends at connect, is answered as done and changes nothing), `Storage.*`, `Network.getCookies`, `getAllCookies`, `setCookie`, `setCookies`, `deleteCookies`, `clearBrowserCookies`, `Page.setDownloadBehavior`, `SystemInfo.*` and `IO.*`. Only the engine sets cookies, through the keeper's control port. A new tab is a normal desktop page (1440 by 900); a run can set a phone size for its own tab with `Emulation.setDeviceMetricsOverride`.

**The relay is a guard against mistakes, not a wall.** A worker on this machine that looks for the browser's raw debugging port can find it, and a page script can still read what the page may read. Each job's browser holds its own copy of the login: a sign-out in one may end that login for the other jobs and for the owner too. A run must not open a sign-out address named in the app's settings.

Each line of `browser-starts.jsonl` has a field `owned`: `true` when every open tab belongs to exactly one running run (or to the engine's own look) and no relay key reaches a tab of another run; `false` when one does not (a tab of a run that has ended counts, until its tabs are closed); `null` when no tab is open or there is no keeper yet (the start look). A proof counts the looks whose `owned` is not null.

A run with the browser need gets its logins before its first tab. The engine reads the apps of the ticket's `browser` block, takes the hosts the settings give them (`hosts`, else the host of `address`), reads the owner's Chrome cookies for those hosts (the Chrome folder is `adapters.agent.browser.chromeDir`, default the macOS Chrome folder in the user's Library) and loads them through the keeper. A block with no app that has a host loads nothing and never asks the keychain. A browser that starts again while a step runs loads them again and is proven again before the run reaches it.

## Cookie import

`src/cookie-import.mjs` reads the owner's own Chrome cookies, read only, and loads the cookies of the sites a run names into its browser over DevTools. `adapters.agent.browser.from` names the profile folder inside the Chrome folder (default `Default`). The cookie file is copied with its `-wal` and `-journal` to a temporary folder, read there and deleted, so the owner's Chrome is never locked or changed. The copy is opened for writing, so a hot journal or a WAL beside it is rolled back or replayed in the copy; a read-only open of it fails with "attempt to write a readonly database". The key comes from the keychain item `Chrome Safe Storage`; the first read shows the owner the macOS approval window. A value that does not decrypt is left out and counted. Each import writes one line of counts, never a name or a value, to `browser-imports.jsonl` beside `work.db` (newest 1,000 kept): `at`, `ok`, `sites`, `cookies`, `skipped`, `prompt`, `same`, `kept`. After a refused key read there is no second prompt within the hour. After the keychain refused, imports leave it alone for an hour and write no line. The owner's answer to the keychain question lifts that once: the next import reads the keychain at once.

## Apps and the browser block

`adapters.agent.browser.apps` names the apps a ticket may need: `{ "<name>": { "address": "https://app.example.com", "signedIn": "<text or selector only a signed-in page has>", "google": "<part of the label of the Google account the sign-in with Google picks>", "signInAddress": "<the page with the sign-in form or button>", "password": { "item": "<1Password item title>", "hosts": ["<sign-in host>"] }, "repo": "<repository key>", "reads": ["<addresses that read with POST>"], "keepAlive": ["<addresses that keep a login alive>"], "signOut": ["<sign-out addresses>"] } }`. Only `address` is required. It also names the site whose cookies the engine imports for a run. The name `repo` is kept: it means the app of the ticket's repository.

A ticket's text may hold one fenced block, in JSON:

````
```browser
{ "apps": ["repo"], "changes": [{ "app": "repo", "method": "POST", "path": "/api/verdict", "times": 3 }] }
```
````

`changes` is optional, and each app in it is in `apps`. A ticket with a block needs the signed-in browser, so it runs only on a machine whose sheet has the browser flag. A ticket with the `needs:` label for it and no block keeps the need. The words of a ticket never give or take the need. A block that is not valid JSON gives no need, and the ticket gets one note that names the line.

A run that finds it needs an app its block lacks ends blocked with `"needs": { "app": "<name>" }`. When the settings hold the app, the engine adds it to the block and starts the step again, with no question. This happens once for each app. An app the settings lack becomes one question that names it.

A step that asks for the signed-in browser while its ticket needs none yet (no block and no label) gets the app of its repository (the app whose `repo` is the ticket's) added to the block. It starts again on the same machine when that machine has all the step needs, else the run goes to the next place.

When the engine ends the worker browser, it sends SIGTERM and waits until the browser and every process whose command line names the worker folder have ended, up to `adapters.agent.browser.endWaitMs` milliseconds (default 5000). It then sends SIGKILL to what is left and waits again, and only then deletes the folder. A folder that still cannot be deleted is recorded as a `reap` line in `browser-starts.jsonl` (the cause and the last part of the path) and tried again at the next check. A process that does not name the worker folder is never signalled.

## Sign-in check

Before the agent of a run starts (the first thing its start does), the engine loads the check page of each app the ticket's browser block names, in a tab of the engine's own browser, and looks for the app's `signedIn` text. A good result counts for 30 minutes for that app, so 10 runs do not load the page 10 times. A page that does not load, or whose server answers with an error, is not signed out: the engine raises the alarm `engine:sign-in:<app>`, tries again later and asks no one. This check leaves a page that wants a code or a captcha alone. The proof in a job's own browser counts such a page as not signed in.

A signed-out app is renewed: runs that need it wait, no new tab is given for it, and the engine tries these in order and looks again after each:

1. a new import of that app's cookies from the owner's Chrome (`src/cookie-import.mjs`, no restart of the browser);
2. [Sign in with Google](#sign-in-with-google);
3. [Sign in with 1Password](#sign-in-with-1password).

A new import that fails, or a keychain that refuses, does not stop the repair: the engine still tries Google and then 1Password. A login that one of these repairs makes no question. A login that stays signed out gets one question, "Sign in to <site> in your own Chrome", whose cause is `{ "kind": "sign-in", "key": "<app>" }`, so every ticket that needs the app joins it. The question says what each step answered. Each hour while it is open, and at once when the owner answers, the engine runs the same steps again. A good result closes the question by itself and every waiting ticket starts again with no failed try. A page that turns into a sign-in page in the middle of a run ends the run with the app's name and takes the same cause. "No" or "skip" holds the tickets of that app with that reason and nothing asks again.

When nothing repairs it, a refused keychain read, or a missing approval, is one question of its own with the cause `{ "kind": "sign-in", "key": "keychain" }` ("Approve the keychain window, with Always Allow"), asked once and never once for each site. While the keychain still refuses, only a Google or 1Password sign-in of a signed-out app closes it. An import that fails for another cause, with no other step that works, raises the alarm and no question. A site that signs out again within an hour of each of 3 new imports is marked "cannot be shared": the imports stop, Google and 1Password are still tried, and then the owner is asked once with that fact.

Two files in the state folder hold one line each, the newest 1,000 kept. `browser-runs.jsonl` gets `{ "at", "run": null, "ticket", "app", "opened": false, "asked": true }` at once when a sign-in question is raised. `browser-signouts.jsonl` gets `{ "at", "app", "planted", "tickets", "questions", "restarted", "failed" }` when a case is settled: `tickets` waited, `questions` made, `restarted` started again by themselves, `failed` counted a failed try. Each hour a planted case runs on a stand-in app on 127.0.0.1 with 3 stand-in tickets: in turn the new import repairs it, or it stays signed out and one planted question is raised and closed by the engine. Its lines have `planted: true` and an app name that is not in the settings.

While the other Mac can still take the run, the engine's Mac runs the same steps and asks nobody: a run it cannot sign in goes there first.

The check uses the engine's shared browser. A job's own browser can still be signed out after the check passed, or show a page that wants a code. The engine then raises or joins the same question of that app, or the keychain question, with what each step answered. The step waits with no failed try. The shared browser is no proof for this question, so only the owner's answer closes it. A job browser that is down is a fault that tries again.

A ticket that names no app never meets the check, and an app with no `signedIn` text in the settings is not checked. One signed-out app holds only the tickets that name it. A step held for a sign-in waits on the question and counts no failed try; an app that is down holds it for 10 minutes with the alarm and no question. An engine restart keeps the wait: the open question is taken up again and looked at each hour.


### Sign in with Google

After the new import fails to sign an app in, and before 1Password, the engine presses the app's Sign in with Google in the browser (`src/google-sign-in.mjs`, driven by `src/google-tab.mjs`). Both Macs run the same code. The engine does this, never the agent of a run.

- **Settings.** An app may name `google` (the Google account, such as its email) and `signInAddress` (the page that holds the button; the app's `address` when absent). With no account named and more than one signed in, the engine does not guess: the existing question is raised.
- **The Google login** comes from the profile that the settings name (`chromeDir` and `from`), which is only read. It is loaded into the browser for the sign-in alone and taken out (`dropCookies` of the keeper, which sets each cookie again already expired, as the browser connection has no `Network.deleteCookies`) before the sign-in returns, in every case, so no run gets a tab while it is there. Before the login is loaded, one harmless Google cookie is set and taken out through the same keeper; a keeper that cannot do it loads nothing. A login that cannot be taken out ends the worker browser and deletes its folder. A page that gives no answer for 15 seconds ends the sign-in with its reason. After an update, a keeper of another version is replaced (its browser stays) once no run uses it. Only the app's own login stays. It is never written to a log, record or ticket; the app's login is kept in the worker folder (`worker`, emptied at each start of the browser, mode for this user only), so a run signs in again only when the app has ended it.
- **The write block** lets out only Google's sign-in host (`accounts.google.com` and its static hosts) and the app's hosts, only while the sign-in runs. A post (the account chooser, the consent, an answer the app takes as a post) goes out only to `accounts.google.com` and the app's hosts. The keeper closes this after every try. A bank, broker, crypto, payment or tax site stays refused.
- **The keychain.** After the keychain refused an import, the Google step does not ask it again within the hour, unless the owner has answered the keychain question since.
- **The app's Google flow never** types a password or a code, passes a captcha, or accepts a permission beyond name, email and profile. A password page, a captcha, a code page, a wider permission or an unclear account stops it, and the next step (1Password) is tried.
- **Signed out of Google.** When the Google step finds the Mac signed out of Google and the app has no `password` item of its own, the engine may sign in to Google itself. It uses the item of `adapters.agent.browser.google` (`{ "item": "<title>", "hosts": ["accounts.google.com"] }`), by the rules of [Sign in with 1Password](#sign-in-with-1password), then presses the app's button once more. The Google login is taken out of the browser after, as above. A captcha or a phone prompt stops it. A Mac with no such item says which to add.
- **A Mac still signed out of Google** (no item, or it did not work) raises one question for that Mac, "Sign in to Google in Chrome on <Mac>", with the cause `{ "kind": "sign-in", "key": "google:<Mac>" }`, however many apps wait. The other Mac refuses the job as signed out and asks nobody. An app with no Sign in with Google keeps today's question.
- **A setup** on the production Mac accepts a profile that has a Google login and no login for the apps.
- **Log.** Each try writes one line in `browser-signouts.jsonl`: `{ "at", "app", "mac", "google": true, "result": "signed-in" | "stopped", "reason" }`.

### Sign in with 1Password

The last step (`src/password-sign-in.mjs`). The engine's code does it, never the agent of a run.

- **Settings.** An app names `password`: `{ "item": "<title of a Login item>", "hosts": ["<sign-in host>"] }`, and `signInAddress` when the form is not on `address`. With no item the step stops and says which to add.
- **The item** is a Login item with a user name, a password and, for a site that asks for one, a one-time password field. Give it a normal title: an item titled like a variable name is a key that every job gets, so the engine refuses it. The other Mac reads it from the 1Password Connect of its job service (`OP_CONNECT_HOST`, `OP_CONNECT_TOKEN`, `OP_VAULT`). The engine's Mac reads it as it reads step secrets (`adapters.agent.connect`, else the 1Password CLI), from the vaults in `adapters.agent.secretVaults`.
- **Where it types.** In a tab of the engine's own that no run owns, closed at the end. It types only while the tab is on `https` at exactly one of `hosts` (`http` only for `127.0.0.1`), and checks the host again right before each value. A form that sends to another host gets nothing. The form may be one page or two.
- **It stops** with a plain reason on a captcha, a code sent to a phone or a mail box, a refused password, a page on another host, a missing item or a vault it cannot read. It types each value once. A refused password is not typed again until the item changes; after a code page or a captcha the item rests for an hour, and so it does when the password was typed and the app still did not show its mark.
- **The hold** of an item is a file in the state folder (`sign-in-holds/`) with the item's title, its version, the reason and the end time. It never holds the password or a hash of it. The engine writes it as `in use` before it types, so two processes never type one password at the same time. The second one waits up to 2 minutes and goes by what the first found. A process that dies leaves the item resting for an hour, and a hold that does not read rests it for an hour from the time it was written. With no state folder the engine types nothing.
- **Values** are never in a reason, a log, a record or a ticket. Each try writes one line in `browser-signouts.jsonl`: `{ "at", "app", "mac", "password": true, "result": "signed-in" | "stopped", "reason" }`.
- **The login stays** in the browser that signed in: a job's own browser loses it when the job ends.

## The other Mac

A run that names an app may go to the other Mac. Its receiver (`browser` in its settings, the shape of `adapters.agent.browser`) does what the engine does for a run on the engine's Mac, with the same code: it starts a browser of the job's own with the cookies imported from the owner's Chrome on that Mac, gives the run its tabs and the write block, proves each app signed in, and ends the browser with the job. The cookies of one Mac are never sent to the other.

The engine sends with the job its settings of the apps the ticket names, so an app that the other Mac's settings lack is checked and opened there too. For an app both hold, the other Mac's own settings win.

- The install and each update of the job service bring the files its browser module needs: `cell/mac.mjs` reads them from what `src/receiver-browser.mjs` imports (with `package.json` and `schemas/`) and copies them beside the cell, so a new import is never missed. With `browser` in its settings the service makes the first import of the owner's cookies and the first routine check itself at its start when none has run on that Mac, then repeats the routine check each hour, as the engine's Mac does (`keepBrowser`). Nothing is done by hand beyond the settings.
- Its sheet says `browser: true` when it can start a browser for a job: Chrome for Testing is there and the newest line of `browser-imports.jsonl` needed no keychain approval. A fault of the routine check, or a shared browser that is closed or missing, does not take the browser away: each job starts its own and proves it. Before the first import the sheet says false. Otherwise `lacks` holds the reason.
- A run that names an app may go to a Railway cell first, as any run does. A cell has no browser, so its receiver refuses the job with `browser-down` before the checkout, any key or an agent, and the run goes to the next place. No try is charged and the cell is free for other runs.
- A run on the engine's Mac that is signed out there goes to the other Mac first, when that one has a browser and has not refused the run. This holds at the check before the run and when the job's own browser refuses. The owner is asked only after that. An agent whose job names an app is never told that its machine lacks `signed-in-browser`.
- A site still signed out after every step (the refusal names what the import, Google and 1Password each answered), a keychain that refused, or a browser that is down refuses the job there with `browser-signed-out`, `browser-keychain` or `browser-down`. The run goes to the engine's Mac, which has its own cookies. No question is raised and no try is charged.
- The keychain approval on that Mac is one step of the owner's, made once at the first import there.
- `browser-runs.jsonl` lines carry `machine` (`engine Mac` or `other Mac`) and `keys` (true when the job got keys). The receiver sends its lines back with the answer of the job, and the engine writes them in its own file. The same answer carries the lines of `browser-starts.jsonl` that hold the job's run id (the start look and the run-end look); the engine writes each once in its own `browser-starts.jsonl`, with the machine that made it.
