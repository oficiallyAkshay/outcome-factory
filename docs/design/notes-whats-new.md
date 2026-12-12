# Notes and What's new: the owner's pick

## Round 1: the look (2026-12-10)

Five directions were shown (A to E). The owner picked **B: Picture cards** for
everything, and asked for the website page to take the timeline of direction C,
which he found slightly nicer than B's.

What B means everywhere:

- A note is one line under a picture. For an app user the picture is cut from
  the screen the change touched. For a developer the picture is the call they
  make: the command, then what comes back.
- A fix gets one line and no picture. Fixes fold into one row per release.
- Each card has a tag (Added, Fixed, API, CLI, Config) and one way to the
  change: "Show me" in the app, "Docs" for developers.

What C gives the website: a vertical timeline, version and date on the left
rail, one row per change with B's picture on the left and its line and "where
it lives" link on the right.

## Round 2: the screens (asked 2026-12-10)

The owner asked for a deeper version of this combination, split into screens
he can multi-select. The 13 screens are in [notes-whats-new/](notes-whats-new/):
`screens.html` holds them, `render.sh` takes one picture per screen into
`png/`.

| # | Screen | Where |
|---|---|---|
| 1 | Notes for app users | Note style |
| 2 | Notes for developers | Note style |
| 3 | Small card at the corner when the app opens | Opening the app |
| 4 | Window of new cards when the app opens | Opening the app |
| 5 | Mac notification with a picture | Notification |
| 6 | What's new button with a preview | Way in |
| 7 | What's new, App tab | In-app page |
| 8 | What's new, Developers tab | In-app page |
| 9 | One note opened large | In-app page |
| 10 | Show me: a guide on the real control | Flow to the feature |
| 11 | Website: timeline | Website |
| 12 | Website: filter, Developers | Website |
| 13 | Website: one note's own page | Website |

The screens the owner selects are recorded below. No app or website screen is
built before that.

### Selected (2026-12-11)

The owner selected 10 of the 13 screens. Only these are built.

| # | Screen | Picture |
|---|---|---|
| 1 | Notes for app users | [01](notes-whats-new/png/01-notes-app.png) |
| 2 | Notes for developers | [02](notes-whats-new/png/02-notes-dev.png) |
| 3 | Small card at the corner when the app opens | [03](notes-whats-new/png/03-open-toast.png) |
| 7 | What's new, App tab | [07](notes-whats-new/png/07-tab-app.png) |
| 8 | What's new, Developers tab | [08](notes-whats-new/png/08-tab-dev.png) |
| 9 | One note opened large | [09](notes-whats-new/png/09-note-open.png) |
| 10 | Show me: a guide on the real control | [10](notes-whats-new/png/10-show-me.png) |
| 11 | Website: timeline | [11](notes-whats-new/png/11-web-timeline.png) |
| 12 | Website: filter, Developers | [12](notes-whats-new/png/12-web-filter.png) |
| 13 | Website: one note's own page | [13](notes-whats-new/png/13-web-note.png) |

Not selected, so not built:

- 4 · Window of new cards when the app opens. The corner card (3) is the
  only thing shown when the app opens.
- 5 · Mac notification with a picture. No system notification is sent for
  a new release.
- 6 · What's new button with a preview. The way in is the corner card (3)
  and the What's new page itself, with no preview on its button.

What this means for the flow: the app opens, the corner card (3) shows the
newest notes, and from it the user opens the What's new page (7, 8) or one
note (9); "Show me" (10) then guides them to the real control.
