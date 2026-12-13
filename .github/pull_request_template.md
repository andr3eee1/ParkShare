Closes #

## What changed

## What other parts of the app need to know
<!-- New endpoints, env vars, schema/migration steps, app config, store-facing changes. -->

## Checks
- [ ] Linked to an assigned issue (`Closes #` above) and only touches what that issue needs
- [ ] No API/schema change, or an `api-change` issue is open and linked
- [ ] `npx tsc --noEmit` passes in `backend/` and `frontend/`, relevant `npm run test:*` pass
- [ ] No secrets, `.env`, uploads or build output committed
- [ ] Assignees of affected issues @mentioned in their issues (new endpoints, fields, env vars, schema)
- [ ] `Review` comment posted: diff re-read, "Done when" ticked, tested for real (see CLAUDE.md, Finishing step 4)
