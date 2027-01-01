---
name: review-splitwise-importer
description: Splitwise importer's project lens for deep-review — how a change here can write wrong money data, and its contracts with Splitwise, the expense tracker, the predictor and hermes. Use with deep-review on any branch or MR of this repo.
---

# Splitwise importer review lens

Apply on top of `deep-review`. Read `AGENTS.md` first: its rules are the invariants. If the code disagrees with a fact below (checked 2027-01-01), trust the code and flag the stale line.

## How this job can do harm

It runs unattended every 2 hours and writes to the user's real finance data. Nothing corrects an entry after it is saved, so a wrong write stays wrong. For each change ask what one bad run would write, and how many times.

| Harm | How it happens | Look for |
|---|---|---|
| Wrong money | A foreign number saved as rupees; the whole cost instead of the user's share; a payment imported as spending | `amount` sent at all; conversion in this repo; the skip rules in `run()`; `USERID` matching |
| Duplicates | Inserting when the "already saved?" check failed; two runs or two hosts at once. The tracker has no unique key on `splitwiseExpenseId` | any path to `POST /expenseEntry` that doesn't follow a successful `exists: false` |
| Lost expenses | An expense held back until it leaves the latest `RECONCILE_LIMIT`, or a filter that drops it | permanent failures retried forever; whether anyone would notice |
| Surprise backfill | A larger limit (`SPLITWISE_EXPENSE_FETCH_LIMIT`, `RECONCILE_LIMIT`), or a changed skip or exists check, suddenly inserts old expenses | compare what a dry run would insert before and after |
| Silent failure | The Uptime Kuma heartbeat is sent at the end of `run()` even if every expense failed | errors only logged, and a green monitor |
| Losing the login | A malformed renewed cookie is stored and replaces a good one | `updateSessionCookieFromHeaders`, `saveSessionCookie` |
| Leaks | Cookie, API key or real expenses in git, tests, logs, MR text, or sent to another service | new `console.*`, fixtures, outgoing URLs |

## Contracts: open the other side, don't assume

- **Tracker** (`../10ExpenseTracker`, read `origin/main`, not the working tree): `POST /expenseEntry` in `routes/index.js` and `services/expenseService.js`. Check field names, types, status codes, error body (plain text) and response shape against what this repo sends and reads. Unknown fields are ignored there, so a misspelt one is lost silently. Check that the version this change needs is released.
- **Splitwise**: `date` and `created_at` are UTC instants, `owed_share` is a decimal string in `currency_code`, `deleted_at` is set on deleted expenses, which the API still returns. The API is unofficial for us (browser cookie), so avoid extra calls.
- **Predictor** (`../expenseCategoryPredictor`): `GET /get_expense?expenseName=` returns `{categoryId}`, an id from the tracker's types.
- **Other writers**: the Gmail filter and the UI write to the same tracker. A tracker change asked for here affects them too.

## Deploy

- The playbook clones `main` from the GitHub mirror and builds on hermes, a Raspberry Pi. Merging alone deploys nothing.
- The image only has the files named in the `Dockerfile`'s `COPY`. Env vars only arrive if listed in `docker-compose.yml`, and an unset one arrives as an empty string.
- The container starts with a run straight away, so a bad release writes within seconds. Rollback means redeploying the old commit **and** cleaning up what was written (reject entries, don't delete them: deleted ones are imported again), so a release needs a check of the first entries.
- The container runs in UTC as uid 1000.

## Safe checks

- `npm test`. Check that a new test fails without the change.
- Safe end to end: made-up expenses into the tracker's `origin/main` with `DB_DIALECT=sqlite` (in memory).
- Never run `import.js` without `--dry-run` during a review. Even a dry run calls Splitwise and prints real expenses: only report counts.

## Known, not new findings

- Splitwise edits and deletions made after an import, and expenses older than the latest 1000 are not picked up (parked by the user).
- The cookie file can't be written on hermes.
- The predictor leans towards Grocery.
- The time of a backdated expense is when it was typed in. The user wants it sent anyway.
