# Dev-bot: setup and operations

**TL;DR:** set five secrets, protect `main`, check the model ids, generate the backlog, set
`DEV_BOT_PORTBACK_SINCE`, then let the crons run. Run every `gh` command as the repo owner.

**Before merging the dev-bot to `main`:** set the secrets (section 1) and the go-live variable:

```bash
gh variable set DEV_BOT_PORTBACK_SINCE --body "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
```

**Immediately after merging** (pick a time well away from 13:37 UTC, when the daily cron fires),
turn both crons off until go-live. GitHub does not know these workflows until they are on `main`,
so this cannot be done earlier.

```bash
gh workflow disable dev-bot-daily.yml
gh workflow disable dev-bot-tick.yml
```

A disabled workflow cannot be run by hand either, so enable it for each dry run.

## 1. Secrets and identities

| Secret | What it is |
|---|---|
| `BOT_AUTHOR_TOKEN` | dev-a's PAT: commits, branches, PRs, fixup pushes |
| `BOT_REVIEWER_A_TOKEN` | review-a's PAT: reviews and merges |
| `BOT_REVIEWER_B_TOKEN` | optional second reviewer; setting it is enough to enable it |
| `LINEAR_API_KEY` | API key of the `tally-by-dan` workspace (team key `TAL`) |
| `FIREWORKS_API_KEY` | model calls; already set, shared with `/api/chat` |

```bash
gh secret set BOT_AUTHOR_TOKEN   # prompts for the value; repeat for each
```

The accounts must be user accounts (Novus drops reviews by Bot accounts) with write access to the
repo, or review-a's approval does not count. Their PATs are classic ones with `repo` and `workflow`
(a fine-grained PAT cannot reach a repo another user owns).

Confirm each login:

```bash
gh api user -H "Authorization: token $BOT_AUTHOR_TOKEN" --jq .login       # expect dev-a
gh api user -H "Authorization: token $BOT_REVIEWER_A_TOKEN" --jq .login   # expect review-a
```

If they differ, edit `AUTHOR_LOGIN`, `AUTHOR_EMAIL` and `REVIEWER_LOGINS` in `dev-bot/config.ts`
(`AUTHOR_NAME` too, to change the commit author).

## 2. Branch protection

The check names are the job names in `.github/workflows/ci.yml`. Merge `ci.yml` to `main` first, or
every PR waits on checks that never run.

```bash
gh api -X PUT repos/daniel-pendo/tally/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": false, "contexts": ["app", "scripts", "bot", "dev-bot"] },
  "enforce_admins": false,
  "required_pull_request_reviews": { "required_approving_review_count": 1 },
  "restrictions": null
}
JSON
```

Then delete head branches on merge (the tick does not delete them):

```bash
gh api -X PATCH repos/daniel-pendo/tally -F delete_branch_on_merge=true
```

## 3. Verify models

A dry run does **not** call Fireworks. Check both model ids with one call each, using the same key
as the secret:

```bash
for model in glm-5p3-flash:medium glm-5p3-flash:low; do
  curl -sS -o /dev/null -w "${model%:*} %{http_code}\n" https://api.fireworks.ai/inference/v1/chat/completions \
    -H "Authorization: Bearer $FIREWORKS_API_KEY" -H "Content-Type: application/json" \
    -d "{\"model\":\"accounts/fireworks/models/${model%:*}\",\"reasoning_effort\":\"${model#*:}\",\"max_tokens\":1,\"messages\":[{\"role\":\"user\",\"content\":\"hi\"}]}"
done
```

On a 404, point the repo variable at a model that exists:

```bash
gh variable set DEV_BOT_MODEL_FEATURE --body accounts/fireworks/models/<id>
gh variable set DEV_BOT_MODEL_FIX --body accounts/fireworks/models/<id>
```

Both jobs default to **GLM 5.3 Flash** (`$0.15/$0.50` per million tokens; GLM 5.3 is `$1.40/$4.40`).
If features start failing checks, set `DEV_BOT_MODEL_FEATURE` to a stronger model.

### Cost

Every Fireworks reply carries `usage`; the agent sums it per issue and the run logs it:

```json
{"event":"usage","id":"fix-0004","turns":7,"promptTokens":120000,"completionTokens":8000,"costUsd":0.022}
```

Daily adds a `usage` total to its report (`promptTokens`, `completionTokens`, `costUsd`); tick logs
one `usage` line per fixup. Rates live in `PRICES` in `dev-bot/config.ts` — update them if the
model changes or Fireworks reprices. A model with no entry still logs tokens, with `costUsd: null`.

Then run *Dev Bot Daily* dry, which checks the Linear key and prints the four issues it would pick:

```bash
gh workflow enable dev-bot-daily.yml
gh workflow run dev-bot-daily.yml -f dry_run=true
gh workflow disable dev-bot-daily.yml
```

## 4. Linear cap check

The free plan holds 250 live issues. The bot archives Done **and Canceled** issues after 7 days
(every issue in the team, not only its own), and counts archived tickets to find its place in the
backlog. Confirm both assumptions on a test issue **without** the
`dev-bot` label:

1. **Archived issues must not count.** Create it, note the workspace's issue count on the billing
   page, archive it, and check that the count drops.
2. **The PR line must survive.** Give it the description `test`, a blank line, then `PR: #1`, and
   read it back:

   ```bash
   curl -sS https://api.linear.app/graphql -H "Authorization: $LINEAR_API_KEY" -H "Content-Type: application/json" \
     -d '{"query":"{ issue(id: \"TAL-<n>\") { description } }"}'
   ```

   `PR: #1` must come back intact at the start of a line. The daily run cancels an `In Progress`
   ticket older than 2 hours that has no such line.

If archived issues do count, the fallback is a committed cursor file
(`dev-bot/backlog/cursor.json`) and deleting tickets instead of archiving them. That is a code
change that has not been written; do not go live past about 200 tickets without it.

## 5. Generate the backlog

```bash
gh workflow run dev-bot-backlog.yml            # -f count=1000 is the default
```

Review and merge the PR it opens. The tick ignores it, so approve it or merge it as admin.

- The generator overwrites `dev-bot/backlog/issues.json`, seed issues included. **Run it only
  before the first daily run**: the daily run finds its place by counting tickets.
- Repeated titles are dropped, so the file can hold a few fewer issues than `count`.
- A batch of 25 that gets truncated fails to parse. Reduce `BATCH` in
  `dev-bot/backlog/generate.ts`.
- A batch that fails twice aborts the run with nothing written. Run it again.

## 6. Go live

The go-live time must be set **before the first tick**. Merged Novus PRs older than it are ignored;
without it, the Novus PRs that were ported by hand hold both envs forever.

**Skip this command if the variable is already set** (check with `gh variable list`). Moving the
cutoff forward would stop a port-back that failed in between from holding env syncs.

```bash
gh variable set DEV_BOT_PORTBACK_SINCE --body "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
```

Run one tick dry, read its log, then enable the daily cron:

```bash
gh workflow enable dev-bot-tick.yml
gh workflow run dev-bot-tick.yml -f dry_run=true
gh workflow enable dev-bot-daily.yml    # only after the dry run's log looks right
```

Enabling the tick also turns its 15-minute cron on, so a real tick can run before you have read the
log. To stop it, disable `dev-bot-tick.yml` again.

The first canonical PRs appear after the next daily run (13:37 UTC).

## 7. Troubleshooting

| Symptom | Cause and fix |
|---|---|
| An env gets no sync PR | Look for `sync-blocked` in the tick run's log; nothing else reports it. It names the Novus PR waiting for its port-back. |
| `sync-blocked`, and `port-back/<n>` is open | Merge it, or close it to drop the Novus change. A `port-back-blocked` line in the same log says why the tick could not merge it, such as a conflict with `main`. |
| `sync-blocked`, and there is no `port-back/<n>` | The *Port Back* run failed. If it was not a conflict, re-run it. On a conflict, port the change to `app/` by hand on a branch named `port-back/<n>`, run `node scripts/materialize.mjs`, and open a PR labelled `dev-bot` and `port-back`. A PR without the `port-back` label, or from a fork, does not release the env. |
| A run fails with `working tree is not clean` | Something changed a tracked file before the bot started. Run `git status` in that checkout. |

**What the agent cannot change:** `bot/selftest.ts`, `package.json` and lock files, `tsconfig*.json`,
`*.config.*` scripts, `app/index.html`, `app/.npmrc` and `app/vercel.json`. It also cannot delete a test
file. A backlog issue that needs one of these fails and its ticket is Canceled: make that change by hand.

**Accepted risk:** the checks run model-written code with no tokens in its environment, but as the
same OS user as the bot, so it could read the parent's `/proc/<pid>/environ`.

**Known block:** connecting Linear inside Novus on ionchef fails until the Novus Linear OAuth app
registers ionchef's callback URL. The dev-bot does not depend on it.
