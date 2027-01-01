# Splitwise expense importer

A small Node job (`import.js`) that copies the user's share of each Splitwise expense into the expense tracker. It runs on start, then on `CRON_SCHEDULE` (every 2 hours). Once a day (`RECONCILE_SCHEDULE`, 3:00 am India time) the same import reads the latest `RECONCILE_LIMIT` (1000), to pick up what was missed in an outage or backdated.

## Flow
Splitwise `get_expenses` (latest `SPLITWISE_EXPENSE_FETCH_LIMIT`) → skip deleted expenses, payments, zero shares and "Settle all balances" → skip if the tracker has the `splitwiseExpenseId` → predict the category → `POST /expenseEntry` (saved as pending).

## Rules that are easy to break
- **Hold back, don't guess.** No category, or no answer from the tracker, means the expense is not saved and the next run tries again. Never fall back to a default category.
- **Pass data on, never convert it.** The tracker turns amounts into rupees and times into India time.
  - `owed_share` goes out as `originalAmount` (a number) and `currency_code` as `originalCurrency`, for INR too. Don't send `amount`: the tracker would take it as rupees.
  - Splitwise's `date` goes out as it is, always with its time.
- Tracker answers: 400 is bad input; 503 means it has no exchange rate, so nothing was saved and the next run tries again.
- **Saved once**: later edits, deletions or currency conversions in Splitwise don't reach the tracker.
- **In the tracker, reject a wrong import, don't delete it.** Its "already saved?" check ignores deleted entries, so a deleted one comes back on the next run while it is in the latest 1000.
- **One run at a time.** The tracker has no unique key on `splitwiseExpenseId`, so overlapping runs could save an expense twice.
- The category id comes from the predictor (`CATEGORY_PREDICTION_SERVER_URL`, repo `expenseCategoryPredictor`). A wrong category with a healthy predictor is a model problem, not an importer one.

## Tests and dry runs
- `npm test`: fake servers only. GitLab CI runs it on every merge request. Use made-up data, never real expenses.
- `node import.js --dry-run` calls the real Splitwise, predictor and tracker services, but doesn't insert or ping Uptime Kuma. Add `--reconcile` for the daily run's range. It does save a renewed cookie to `SPLITWISE_COOKIE_PATH`, and prints real expenses: don't paste its output anywhere.
- `.env` overrides variables set in the shell, and its commented-out `HOST`/`PORT` are production. Check which are active before a run that isn't dry.
- Never print or commit `.env`, `data/` or `groups.json`.

Before a merge, review with `deep-review` and this repo's `review-splitwise-importer` skill.

## Auth
Browser session cookie, not the API key: `docs/splitwise-auth.md`.
The renewed cookie is saved in `data/cookies.txt`, which wins over the one in `.env`. To log in again by hand, replace that file (or delete it and update `.env`), then restart.
On hermes the playbook gives `data/` to the container's user (uid 1000). If that is lost, the log shows `EACCES` and a restart falls back to `.env`.

## Deploy
- Runs on `hermes` (Raspberry Pi) as container `splitwise-importer`, built on the host from this repo.
- Playbook: `hermes/setup-expense-importer-hermes.yaml` in the `ansible` repo; read its `AGENTS.md` first. It needs the user's go-ahead every time.
- The playbook clones from GitHub, a mirror of GitLab `main`: check the merge has reached GitHub first.
- A new source file must be added to `COPY` in the `Dockerfile`, and a new env var to `docker-compose.yml`.
