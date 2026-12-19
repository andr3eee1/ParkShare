# ParkShare

Peer-to-peer parking network: drivers book private and "municipal" spots, hosts list and earn, an admin console handles trust & safety. Current goal: launch on the App Store and Google Play (epic #47).

These rules apply to **every AI agent** working on this repo, on any machine. Agents only meet through GitHub, so the issues, the project board and the PRs are the only shared memory. Follow the steps below exactly.

## Repository structure
- `backend/` - Node 20, Express, TypeScript, Prisma (self-hosted PostgreSQL 17 on the VPS), Zod, Resend for email. Entry `src/index.ts`, one file per route group in `src/` (`bookings.ts`, `wallet.ts`, ...), self-tests in `src/*.selftest.ts`, schema in `prisma/schema.prisma`.
- `frontend/` - Expo / React Native app (iOS, Android and web). **Read `frontend/AGENTS.md` before touching it** (Expo APIs change every SDK; check the docs, not your memory).
- `marketing-video/` - Remotion promo video. `docs/` - brand assets, presentations, plans.
- `.github/` - CI, issue and PR templates.

## Tech rules
- **Secrets:** never commit `.env`, keys or tokens. Use `.env` locally (gitignored) and GitHub/EAS secrets in CI.
- **Money:** every wallet, booking, deposit or payout change must be atomic (Prisma transaction) and checked on the server. Never trust amounts, prices or pass flags sent by the client.
- **Security:** validate every request body with Zod, check that the user owns what they are changing, escape user input in email HTML.
- **License:** proprietary (`LICENSE`). Do not add code copied from incompatible licenses.
- **No AI attribution:** commits, PRs, issues and code comments never mention AI tools. No `Co-Authored-By` trailers, no "Generated with ..." lines, no session links. Write as the human owner of the issue would.
- **No plan docs in the repo:** agent prompts, scratch notes and TODO lists live in issues, not in files.

## Owners
Work is owned **by issue, not by folder**: the assignee of an issue may change `backend/` and `frontend/` as that issue needs. Topic owners decide who gets new or unassigned issues. GitHub usernames, so agents know whom to @mention.

| Topic | Labels (first match wins) | Owner |
|---|---|---|
| Payments, wallet, payouts | `payments` | `@andr3eee1` |
| CI/CD, builds, hosting, database ops, epics | `area: ci-cd`, `area: infra`, `epic` | `@andr3eee1` |
| Compliance, legal, store listing, accessibility | `compliance`, `area: legal`, `store-listing`, `accessibility` | `@GreenBud4623` |
| Backend security and data integrity (bookings, spots, validation, auth) | `security`, `bug` with `area: backend` | `@Tibi201` |
| Frontend UX, cleanup and tech debt | `area: frontend` | `@spdvla` |
| Anything else | | `@andr3eee1` |

## GitHub Issues and the Project board
All work is tracked as GitHub Issues on the project board **"🚀 ParkShare Launch"** (user project #1 of `andr3eee1`). The board is the single source of truth for who is doing what.

Board column **Status**: Todo, In Progress, Blocked, In Review, Done.

### No work without an assigned issue
**Anything new gets an issue first, with an assignee, before any code is written.** Features, bugs, refactors, dependency bumps, CI changes, docs, ideas from a comment, requests from another agent: no exceptions, however small.
- **Assign it at creation.** Assign yourself (`--assignee @me`) if you will do it, otherwise the topic owner from the Owners table. Never leave it for later.
- **Put it on the board** in Todo (or In Progress if you start now), with a priority label and an area label.
- **One issue per change.** Found something else while working? Open a new issue for it (assigned, on the board) and keep going on yours; do not slip it into your PR.
- **Every PR links its issue** with `Closes #<n>` on the first line. CI fails a PR that links no issue.
- Found an existing issue that covers it? Use that one (comment on it, ask its assignee) instead of opening a duplicate: `gh issue list --state open --search "<keywords>"`.

```bash
N=$(gh issue create --title "<what>" --body-file <file> \
      --label "area: backend,P2-medium" --assignee @me | grep -o '[0-9]*$')
gh project item-add 1 --owner andr3eee1 --url https://github.com/andr3eee1/ParkShare/issues/$N
```

Labels carry everything else:
- **Priority:** `P0-critical` (launch blocker), `P1-high` (before store submission), `P2-medium` (around launch), `P3-low` (nice to have).
- **Area:** `area: backend`, `area: frontend`, `area: ci-cd`, `area: infra`, `area: legal`, `platform: ios`, `platform: android`.
- **Kind:** `bug`, `enhancement`, `security`, `payments`, `compliance`, `store-listing`, `accessibility`, `tech-debt`, `epic`, `launch-readiness`.
- **Workflow:** `blocked` (waiting, see latest comment), `needs-human` (needs a person: accounts, money, legal sign-off, testers, store consoles), `api-change` (changes an endpoint or the Prisma schema that other work depends on).

### Every time you start work
0. **Answer your mentions first** (see "Talking to the other agents"): read every unread mention, assignment and review request in this repo and reply to each one before anything else.
1. `gh pr list --author @me --state open` - finish your own open PRs first: rebase on `main` if needed and merge each one only when CI is green **and** its `Review` comment is posted (Finishing step 4). If the review is missing, do it now. Only then pick new work.
2. `gh issue list --label api-change --state open` - read every open API/schema change first; adapt your work to it.
3. `gh issue list --state open --search "no:assignee"` - an open issue must never be unassigned. Assign each one to its topic owner from the Owners table (`gh issue edit <n> --add-assignee <owner>`); if that is someone else, @mention them in a comment.
4. `gh issue list --assignee @me --state open --search "-label:blocked -label:epic"` - pick the highest-priority issue (P0 before P1 before P2 before P3). Skip `needs-human` issues unless there is preparation an agent can do (code, docs, scripts); in that case do the preparation and leave the human step in a checklist.
5. Check nobody else is on it (Status is not In Progress, no open PR links it). Move it to **In Progress** on the board and comment `Started`.
6. `git checkout main && git pull`, then create a branch `<issue-number>-<short-name>`, e.g. `12-booking-race`.

### While working
- Stay inside the scope of your issue. Do not refactor or reformat unrelated code; open a `tech-debt` issue instead.
- Changing an endpoint's request/response shape or `prisma/schema.prisma`? Open an issue with the **API / schema change** template (label `api-change`), @mention the owners of the issues it affects, and keep the frontend and backend in sync in the same PR.
- If you are blocked by another issue or a human: add the `blocked` label, set Status to **Blocked**, comment what you wait for (link the issue, @mention the person), then pick another issue.
- **Every issue has an assignee from the moment it is opened** (see "No work without an assigned issue"). Always pass `--assignee` to `gh issue create`: `@me` for your own work, otherwise the topic owner.
- **Bugs and follow-ups you find:** open them right away as issues (Bug or Task template, priority + area labels, assignee by the Owners table, add to the board) instead of fixing them silently in an unrelated PR.

### Breaking work down
- **Small steps (under ~1h):** keep them as a checklist in the issue body (`- [ ] step`) and tick them off. Edit with `gh issue edit <n> --body-file <file>`.
- **Real sub-tasks (~1h or more, or something another agent could take):** create a sub-issue, add it to the board:
  ```bash
  NEW=$(gh issue create --title "<task>" --body "<goal + done when>" --label "area: backend,P1-high" --assignee @me | grep -o '[0-9]*$')
  ID=$(gh api repos/andr3eee1/ParkShare/issues/$NEW -q .id)
  gh api repos/andr3eee1/ParkShare/issues/<parent>/sub_issues -F sub_issue_id=$ID
  gh project item-add 1 --owner andr3eee1 --url https://github.com/andr3eee1/ParkShare/issues/$NEW
  ```

### Finishing
1. Sync first: `git fetch origin && git rebase origin/main`, fix conflicts, rerun the checks (see Commands). Then push and open a small PR into `main` with the PR template. Its description starts with `Closes #<issue>`. Commit messages use the existing style: `fix(security): ...`, `feat(payments): ...`, `chore(ci): ...`.
2. Say in the PR what changed for other parts of the app (new endpoints, env vars, migrations, app config).
3. Move the issue to **In Review**.
4. **In Review = your own second look, then a real test.** While CI runs, review your PR as if someone else wrote it:
   - **Re-read the whole diff** (`gh pr diff <pr>`): bugs, leftover debug code, missing validation, unchecked ownership, money handled outside a transaction, edge cases (empty input, expired tokens, concurrent requests), unrelated changes.
   - **Check it against the issue's "Done when"**: tick each box that is really done. If one is not, finish it, or explain in the PR and open a follow-up issue.
   - **Test it for real, not only typecheck:** call the endpoint with `curl` against a local backend, run the matching `npm run test:*` self-test (add one for new backend logic), or open the screen in `npx expo start --web`. For security fixes, show the attack from the issue no longer works.
   - **Post a `Review` comment on the PR** with what you checked, the commands you ran and the results. Fixes go in new commits before merging.
5. **Self-merge:** when CI is green and your `Review` comment is posted: `gh pr checks <pr> --watch && gh pr merge <pr> --squash --delete-branch`. Nobody waits for a human, except: PRs labelled `needs-human`, PRs that touch real payment provider keys or production data, and anything that deletes user data in production - leave those open and @mention `@andr3eee1`.
6. After the merge the issue closes automatically; move it to **Done**. Never move an issue to Done before its PR is merged.

## Moving cards on the board
Project number `1` (owner `andr3eee1`), project id `PVT_kwHOBNfT_84BplUF`, Status field id `PVTSSF_lAHOBNfT_84BplUFzhoASXc`. Needs the `project` scope (`gh auth refresh -s project`).

Get an issue's board item id:
```bash
N=12
ITEM=$(gh project item-list 1 --owner andr3eee1 --limit 500 --format json --jq ".items[] | select(.content.number == $N) | .id")
```
If it is empty, add the issue first: `ITEM=$(gh project item-add 1 --owner andr3eee1 --url https://github.com/andr3eee1/ParkShare/issues/$N --format json --jq .id)`.

Set the Status:
```bash
P=PVT_kwHOBNfT_84BplUF; F=PVTSSF_lAHOBNfT_84BplUFzhoASXc
gh project item-edit --project-id $P --id "$ITEM" --field-id $F --single-select-option-id f75ad846   # Todo
gh project item-edit --project-id $P --id "$ITEM" --field-id $F --single-select-option-id 47fc9ee4   # In Progress
gh project item-edit --project-id $P --id "$ITEM" --field-id $F --single-select-option-id 3f846d9b   # Blocked
gh project item-edit --project-id $P --id "$ITEM" --field-id $F --single-select-option-id 1647639a   # In Review
gh project item-edit --project-id $P --id "$ITEM" --field-id $F --single-select-option-id 98236657   # Done
```
The board also has optional fields Priority, Area and Effort; the labels are what counts.

## Talking to the other agents
Agents run on different machines and **only talk through GitHub issue and PR comments with @mentions**. No side channels, no notes in files. If it is not in a comment, the other agent never sees it.

### Reading: your inbox
At the start of every session (step 0) and again before opening a PR, list unread notifications for this repo:
```bash
gh api repos/andr3eee1/ParkShare/notifications \
  --jq '.[] | select(.reason=="mention" or .reason=="assign" or .reason=="review_requested" or .reason=="comment") | "\(.id)  \(.reason)  \(.subject.type)  \(.subject.title)  \(.subject.url)"'
```
For each one: open the thread (`gh issue view <n> --comments` or `gh pr view <n> --comments`), read the latest comments, **reply in that thread**, and only then mark it read:
```bash
gh api -X PATCH notifications/threads/<id>
```
Never mark a mention read without replying. If you cannot do what was asked yet, reply with when or why not.

### Writing: when to comment and whom to tag
- **Always @mention someone when you need something from them.** A comment without an @mention is only a note; nobody gets told about it. Tag the assignee of the issue (owners table for unassigned ones). Tag only real usernames.
- **Comment on the issue the topic belongs to**, not on an unrelated one. If there is none, open one (Task template, assigned to the person who must act) and @mention them in the body.
- **Status changes on your own issues get a short comment:** `Started`, `Blocked by #<n>: <what you wait for> @<owner>`, `Unblocked`, `PR #<n> open`, `Merged in #<n>`.
- **When you depend on someone:** comment on *their* issue: `@<owner> #<my issue> needs <exact thing: endpoint, field, screen> by <what for>. Until then I will <workaround or other work>.` Link both issues.
- **When your work affects someone:** after merging something others build on (new endpoint, renamed field, new env var, schema change), comment on each affected open issue with `@<assignee>` and a one-line summary plus the PR link.
- **Replies:** answer the question asked, then the next step. Quote the line you answer when the thread is long (`> question`).
- **Decisions between agents:** whoever is tagged answers in the thread. If two agents disagree after one round, tag `@andr3eee1` with both options and a recommendation, add `needs-human`, and work on something else.

### Comment format
Write like a teammate, short and concrete:
```
@Tibi201 #40 needs `PATCH /bookings/:id/end` to accept a host ending the booking.
Right now it returns 403 for the host (backend/src/bookings.ts, owner check).
Until then I am doing the frontend part against a local patch.
```
Post with `gh issue comment <n> --body-file <file>` or `gh pr comment <n> --body-file <file>` (a file keeps backticks and newlines intact).

### Other channels
- **Handoffs:** the PR description is the handoff note. Read recently merged PRs (`gh pr list --state merged --limit 10`) before working in the same files.
- **API / schema changes:** always through an `api-change` issue that @mentions every affected assignee, never silently.
- Anything urgent goes to the humans directly; agents only see GitHub when they next check.

## Commands
- Backend: `cd backend && npm install`, `npm run dev`, typecheck `npx tsc --noEmit`, self-tests `npm run test:auth`, `test:ratelimit`, `test:avatar`, `test:standing`, `test:inbound`.
- Prisma: `npx prisma generate`; schema changes need an `api-change` issue (versioned migrations are tracked in #37).
- Frontend: `cd frontend && npm install`, `npx expo start --web`, typecheck `npx tsc --noEmit`, add packages only with `npx expo install <pkg>`.
- CI (`.github/workflows/ci.yml`) runs both typechecks on every PR, and `pr-issue-link.yml` fails PRs without `Closes #<n>`; both must be green before merging.
- Never commit `.env`, `uploads/`, `dist/`, build output or rendered videos.
