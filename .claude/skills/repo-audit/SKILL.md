---
name: repo-audit
metadata:
  version: 1.0.0
description: Use when someone wants a deep code and product audit of a repository they do not own, with the findings they approve posted as issues on that repository. Files one outcome per repository with three tickets, on the template of the first such audit, asking only the choices that differ between repositories.
---

# Repo audit

One repository goes in. One filed outcome with three tickets comes out: a code audit, a product audit, and a ticket that
posts the findings the owner approves as issues on that repository. Ten repositories are ten outcomes, never one.

Follow the [outcome skill](../outcome/SKILL.md) for the grill, the attack and the approval. This file fixes what every
repository audit shares, so the grill is one short form, not an interview.

## Why it files its own tickets

The engine's own audit pick flow files every pick as a tracker ticket, and nothing in it posts to another owner's code
host. So this outcome is filed with its three tickets written by hand, and its audits end with their own pick question.
When the engine learns to post picks to an outside repository, this skill files a bare outcome instead.

## 1. Look up

- `gh repo view <owner/repo>`: public or private, owner, languages, issues on, the account's permission, default branch.
- The top-level folders. Name the core, each user interface (web, desktop, mobile), docs, install, and any vendored code.
- Issue forms, private vulnerability reporting (`gh api repos/<owner/repo>/private-vulnerability-reporting`), the open and
  closed issue counts, issues the owner's account already filed there, and whether the owner has a fork.
- The board: an open outcome that already audits this repository. If one exists, show it and stop.

## 2. Short form

One form, at most four questions, each choice with its impact. Offer only the parts the repository has.

| Question | Default |
|---|---|
| Where do approved findings go: issues on that repository, those plus tracker tickets, or tracker tickets only? | Issues on that repository |
| Code scope: the core only, or all of its own code? | All own code; vendored code only where own code duplicates it or never uses it |
| Product parts: design of each interface, first run and docs, fit and gaps? | Every part it has |
| Order in the open-source stream: first or last? | First |

Ask a fifth question only when the repository has no private way to report a security flaw: what happens to a picked
exploitable flaw (default: held for the owner, never posted).

## 3. Standing rulings (do not ask)

Copy these into Rulings, each with its date.

- Everything comes to the owner first. Nothing reaches the repository's people before he approves a pick list.
- Two pick lists: one for code, one for product.
- Benefits are estimates with their method plus the felt effect. No benchmarks; never an invented number.
- "Core integrity" means the core as a whole: bloat, waste, dead code, state machine issues, possible catastrophic failures.
- Voice: plain and direct. Short sentences, active voice, benefit first, first person, no praise or hedging.
- Out: fixing findings (a later outcome), pull requests, comments on existing issues, any other message to the maintainer.

## 4. The outcome

Write it at the altitude of the first one: a goal sentence, three short lines, the rulings, what was looked up, and why it
has no conductor. The detail lives in the tickets.

```markdown
A deep Chitragupta audit of <Repo>'s own code and a product audit of its <parts> show me every finding with what a fix
would give, and each finding I approve is posted as a GitHub issue on <owner/repo> in my voice.

## Done when

- [ ] Code findings are shown
      Chitragupta audits <code scope> for efficiency, leanness, architecture sanity and core integrity, and shows me every
      finding in one pick list, each with its benefit (<the benefits that fit this repo>), an estimate with its method,
      and what a user would feel.
- [ ] Product findings are shown
      <Hastkala audits each interface, a first-run pass times install to first success, a fit pass checks its promise
      against the code and similar tools>; all of it comes to me in one pick list, each finding with its benefit, an
      estimate with its method, and what a user would feel.
- [ ] Approved picks are issues
      Only after I approve a pick list, each finding I picked from either list is posted as an issue on <owner/repo> from
      my GitHub account, in my plain voice, with no AI attribution.

## Rulings

* Picks go to <owner/repo> as GitHub issues only; nothing is filed in the tracker for a pick (owner, <date>). This
  outcome is an exception to "never write tickets as issues in a code host".
* <the standing rulings of step 3 and the short-form answers, each with its date>

## Looked up

* <the facts of step 1>
* The engine's repository key is `<key>` (label `repo:<key>`), with a local clone whose `origin` is <owner/repo>.

No conductor: this is a top-level outcome of its own, because it audits a repository I do not own and posts the
approved findings to that repository's GitHub issues, not to the board.
```

Title: `Parent: <Repo>'s code and product are audited and my approved picks are issues on its repo`.

## 5. The tickets

Each has the label `repo:<key>`, the outcome as parent, the state To Do (the tracker may call it `Todo`), and a
`## Done when` list of one line. Write each so an agent who never saw this conversation can run it.

1. **Audit <Repo>'s own code and show the owner every finding as one pick list** (line 1). The local clone at the latest
   default branch, named in the report. Scope as ruled. Chitragupta for efficiency, leanness, architecture sanity and
   core integrity; add, for this run only and in the report, the questions its roster lacks for this repository, and do
   not change the Chitragupta skill. Code health only: look and use belong to the product audit, and no finding appears
   in both. Each finding cites its files at the audited commit, says whether it came from reading or from a run, and is
   marked if it is an exploitable flaw. Report at `.report/<key>-code-audit.md`. No repository change, nothing posted.
   End blocked with one multi-choice question, one choice per finding, each description giving benefit, estimate with
   method and felt effect; give a suggestion and attach the report as evidence. Picks never go through the tracker pick
   flow (`src/picks.mjs`).
2. **Run a product audit of <Repo> and show the owner one pick list** (line 2). One bullet per product part. Hastkala
   for each interface; it may build and run them for screenshots, with no model downloads. The first-run pass runs only
   in a clean throwaway environment, never on the owner's own setup, with the machine and steps as its method. Each fit
   claim names its source. The same finding shape, report, question and limits as ticket 1, with screenshots on the
   choices where they help.
3. **Post each finding the owner approved as an issue on <owner/repo>** (line 3), blocked by 1 and 2. Read the approved
   picks from the answered questions of tickets 1 and 2 (`GET /api/questions?state=answered&ticket=<id>`). Stop before
   any post if `gh` is not signed in as the owner. The repository's bug form for a "safer" finding and its feature form
   for the rest; with no forms, a title of at most 8 plain words, then benefit, estimate with method, felt effect, what
   I see, a suggested fix, and where. A field the code cannot answer says "Found by reading the code at <commit>; not
   reproduced". Code links pinned to the audited commit; title and body only (no labels, assignees or milestones, which
   a read-only account cannot set). No AI line, no co-author, no mention of the engine, its tools, the tracker, ticket
   numbers or anything private. An exploitable flaw is held for the owner and never posted. Search open and closed
   issues first; a duplicate or a failed post is a recorded skip with its reason and link. Record each link on the
   ticket right after its post. The run changes no code (`noChange: true`).

## 6. Set up, file, check

After the owner's yes:

1. Tracker label `repo:<key>` on the team that holds the open-source stream.
2. Clone into the engine's repos folder: `origin` the repository, a `fork` remote if the owner has one.
3. File the outcome, then its three tickets, ticket 3 blocked by 1 and 2.
4. Config (back it up first): `adapters.repos.<key>` with `path` and `github`; the outcome id in the tracker's
   `outcomes` list and first (or last) in the open-source stream's `outcomes`; that stream `live`. `adapters` is a boot
   key: restart the engine once.
5. A ticket the engine pulled before the restart keeps "no job is set". Change it once in the tracker (a link to the
   repository will do) so it is read again with the new repository list.
6. Tie each ticket to its line: `PUT /api/tickets/<id>/line` with `{"line": n}`.
7. `node scripts/check-filing.mjs <outcome id>` until it prints `ok`, and each ticket shows a job and a place in line.
