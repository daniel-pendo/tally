# dev-bot

Turns a backlog into daily code changes: a Linear ticket, a canonical PR to `app/`, one
folder-scoped PR per env, staged reviews and merges. It also ports Novus's merged PRs back to
`app/`. It keeps no state: progress is read from GitHub, Linear and git on every run.

Setup and operations: [`docs/runbooks/dev-bot.md`](../docs/runbooks/dev-bot.md).

## Files

| File | What it does |
|---|---|
| `daily.ts` | Picks 1 feature + 3 fixes, runs the agent, opens stacked canonical PRs. Workflow *Dev Bot Daily*. |
| `tick.ts` | Reviews, fixups, env sync PRs, merges, ticket transitions. Workflow *Dev Bot Tick*, every 15 min. |
| `portback.ts` | Carries a merged `novus/*` PR from `apps/<env>/` to `app/`. Workflow *Port Back*. |
| `config.ts` | Models, limits, delay ranges, labels, logins |
| `backlog/issues.json` | What gets built, in order |
| `backlog/generate.ts` | Regenerates that file. Workflow *Dev Bot Backlog*. |
| `backlog/schema.ts` | Issue validation and picking |
| `lib/agent.ts` | The model's edit loop (list, read, edit, write, delete, check, done) and its write rules |
| `lib/fireworks.ts` | Chat-completions client |
| `lib/linear.ts` | Ticket adapter |
| `lib/github.ts` | PRs, reviews, checks, merges |
| `lib/git.ts` | git CLI wrapper |
| `lib/replicate.ts` | What `apps/<env>/` should hold, via `scripts/materialize.mjs` |
| `lib/schedule.ts` | Which review step is due, from hash-derived delays |
| `lib/comments.ts` | Canned review comments |

## Tests

```bash
npm ci
npm run typecheck
npm test
```

Tests use fake GitHub, Linear and Fireworks; they never call the real services.

## Dry runs

`--dry-run`, or `DEV_BOT_DRY_RUN=true` (the workflows' `dry_run` input).

| Command | Needs | Does |
|---|---|---|
| `npx tsx daily.ts --dry-run` | `LINEAR_API_KEY` | prints the four issues it would pick; no model call |
| `npx tsx tick.ts --dry-run` | `LINEAR_API_KEY`, `BOT_AUTHOR_TOKEN` | prints the actions that are due; reads the checked-out `main`, so update it first |

`portback.ts --pr <n>` and `backlog/generate.ts --out <file> [--count n]` have no dry run. Run a
non-dry command only in a clean, throwaway checkout: it switches branches, discards changes and pushes.

## Env sync PRs: two commits

| Commit | Content | When |
|---|---|---|
| `chore(<env>): sync app/ from canonical #N` | `apps/<env>/` as it was before the canonical review fixup | when the PR opens |
| `fix(<env>): address review feedback` | `apps/<env>/` from current `main` | after review-a requests changes |

So each env's PR shows changes requested, a fix, then approval, with no model call. With no
canonical fixup to replay, the PR is one commit and gets no request-changes step.

## Ticket lifecycle

| State | Set by | When |
|---|---|---|
| In Progress | daily | the issue is picked |
| In Review | daily | its canonical PR is open |
| Done | tick | that PR is merged and every env folder on `main` matches `app/` |
| Canceled | daily or tick | the agent failed, the run died before the PR, or the PR was closed (red checks, rebase conflict) |
| archived | daily | Done or Canceled for more than 7 days |
