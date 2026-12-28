# Tally dev-bot: ticket-driven PR stream per Novus env — design

Date: 2026-12-28
Status: draft — awaiting approval

## Intent

A second bot, `dev-bot/`, that produces the dev-workflow half of Novus's data for every
configured env. Each day it picks 1 feature + 3 fixes from a ~1,000-issue backlog,
implements each as a real, tested change to `app/`, files a Linear ticket, opens a canonical
PR, and — after merge — replicates the change into every `apps/<env>/` as one folder-scoped
PR per env, reviewed and merged on a staged schedule by human-type GitHub accounts.

## Why

Novus analyzes the PRs, reviews and commits inside each env's folder scope; the usage bot
feeds product usage only. The 2026-12-22 spec fixed the folder-scoped model and the
machine-user review constraint; this design fills in the git half with one AI spend and N
scripted PR streams.

## Goals

- 1 feature + 3 fixes per day, each a real change to `app/` that passes CI.
- One Linear ticket per issue (workspace `tally-by-dan`, team `Tally`), driven by the bot.
- Canonical PRs touch only `app/` → no Novus app reviews them.
- One PR per env per canonical change, diff confined to `apps/<env>/`.
- Staged human-type review cycles on env PRs: comment, request-changes → fixup commit →
  approve → merge; a second reviewer is enabled by setting one more secret.
- Novus's own merged PRs to `apps/<env>/` are ported back to `app/`.
- One AI spend: implementation happens once in `app/`; replication and choreography are
  scripted with no model calls.

## Non-goals

- Per-env AI runs, UI redesigns, new npm dependencies in `app/`, backend work beyond
  `app/api/`, the prod env.
- Backfilling history: events start from the day the bot is switched on (Novus has no
  webhook backfill).

## Anti-goals

- Never hand-edit `apps/*/`; only `node scripts/materialize.mjs` output is committed.
- Never land a change that breaks `bot/selftest.ts` or renames visible text / accessible
  roles the usage bot selects on.
- No state files in the repo: all progress is derived from GitHub, Linear and git.

## Constraints

- Public repo, free Actions minutes, ubuntu-latest, Node 22.
- Fireworks OpenAI-compatible API at `https://api.fireworks.ai/inference/v1`; key in the
  existing `FIREWORKS_API_KEY` secret (Nexus-exported, shared with `/api/chat`; rotating it
  refreshes both).
- Models and thinking level per task type are constants in `dev-bot/config.ts`: features
  GLM 5.3 with medium thinking, fixes GLM 5.3 Flash / DeepSeek Flash with low thinking.
  Exact model ids and the reasoning parameter are verified against the live endpoint before
  first run.
- GitHub identities: `dev-a` authors (commits, branches, PRs, fixup pushes), `review-a`
  reviews and merges; `review-b` joins automatically when `BOT_REVIEWER_B_TOKEN` is set.
  All are user-type accounts — Novus drops Bot-type review data. Secrets:
  `BOT_AUTHOR_TOKEN`, `BOT_REVIEWER_A_TOKEN`, `BOT_REVIEWER_B_TOKEN` (optional),
  `LINEAR_API_KEY`, `FIREWORKS_API_KEY`. Logins and commit identity are config constants.
- Linear free plan holds 250 live issues: the backlog is a repo file, the ticket is created
  when the issue is picked and archived when Done.
- App checks: `cd app && npm test && npm run build`. Scripts: `node --test
  scripts/*.test.mjs`. Bot: `cd bot && npm run typecheck && npm run selftest`.
- `main` is branch-protected: 1 approving review + required CI checks, no direct pushes.

## Approaches considered (picked with the user, 2026-12-28)

| Fork | Options | Picked |
|---|---|---|
| Code writer | **A** in-repo agent loop on Fireworks · B off-the-shelf coding CLI in the runner · C one-shot patch with test retries | **A** — small text-protocol loop, bounded, unit-testable with a fake model, no new runtime deps |
| Request-changes cycle | A canonical PR only · **B** env PRs carry the cycle by replaying the canonical fixup commit · C comments/approvals only | **B** — the PRs Novus sees show changes-requested → fixup → approve, at zero extra AI cost |
| Ticket store | Linear team in Pendo's workspace · GitHub Issues · **Linear free workspace** | **Linear `tally-by-dan`**, backlog file in repo, ticket created on pick, archived on done |
| Reviewers | 3 machine users · **2 now, third optional** | **dev-a + review-a now**; `review-b` via secret, no code change |

## Architecture

### Files

```
dev-bot/
  config.ts             model ids, effort, limits, delay ranges, labels, team key, logins
  backlog/issues.json   ~1000 issues — the source of truth for what gets built
  backlog/generate.ts   one-shot Fireworks generator → issues.json (run once, committed)
  lib/fireworks.ts      chat-completions client (plain fetch, no SDK)
  lib/agent.ts          the edit loop (read / write / delete / check / done)
  lib/linear.ts         ticket adapter (GraphQL: create, state, comment, archive, count)
  lib/github.ts         REST helpers (PRs, reviews, comments, labels, checks, merges)
  lib/git.ts            branch / commit / push / rebase via the git CLI
  lib/replicate.ts      folder snapshots via materialize(rootDir)
  lib/schedule.ts       hash-derived delays and due-action computation
  lib/comments.ts       canned review-comment pools
  daily.ts              pick + implement + open canonical PRs
  tick.ts               choreography, replication, merges, ticket transitions
  portback.ts           merged Novus PR → app/ PR
  *.test.ts             node:test against fake model / fake GitHub / fake Linear
```

Workflows: `.github/workflows/ci.yml`, `dev-bot-daily.yml`, `dev-bot-tick.yml`,
`port-back.yml`.

### Backlog

- ~1,000 issues: 250 features, 750 fixes. Fields: `id` (`feat-0001`, `fix-0001`), `type`,
  `area` (transactions, budgets, insights, goals, settings, assistant, quick-add,
  workspace, auth, dashboard), `title`, `body` (problem, acceptance notes, size S/M/L).
- Generation prompt constrains every issue to be usage-bot-safe: additive UI only, never
  rename existing visible text or accessible roles, no new dependencies, stay inside
  `app/`.
- Cursor without state: count Linear issues labelled `dev-bot` (archived included) per
  type label → that count is the next index in the ordered backlog.

### Daily run (`daily.ts`, once a day)

1. Ensure Linear labels `dev-bot`, `feature`, `fix` and state `In Review` exist.
2. Pick the next 1 feature and 3 fixes by cursor.
3. For each issue in order: create the ticket (In Progress); cut branch
   `dev-bot/<id>-<slug>` from the previous issue's branch (stacked; first from `main`);
   run the agent loop; run the checks; commit as dev-a (`feat(area): …` / `fix(area): …`);
   push; open a PR as dev-a with base = previous branch, labels `dev-bot` + `canonical`,
   body carrying `TAL-<n>` and a test plan; move the ticket to In Review and comment the
   PR link.
4. An issue that fails (turn cap, unfixable checks, timeout) → ticket Canceled, branch
   deleted, continue with the next.

### Agent loop (`lib/agent.ts`)

- One turn = one chat-completions call with the system prompt (Tally conventions from
  `CLAUDE.md`, constraints, the protocol), the issue text, and the results of the previous
  turn's op.
- The model replies with one JSON object:
  `{"op":"list"}` · `{"op":"read","path"}` · `{"op":"write","path","content"}` ·
  `{"op":"delete","path"}` · `{"op":"check"}` · `{"op":"done","summary"}`.
- Writes are confined to `app/`; `app/package.json`, `app/package-lock.json` and anything
  under `apps/` are rejected with an error result the model sees.
- `check` runs `npm test` then `npm run build` in `app/` and returns the tail of the
  output. `done` runs the checks once; failures come back as the next turn's result. The
  loop ends on a green `done`, or at the turn cap (feature 30, fix 20) or a wall-clock cap.
- A fixup turn reuses the loop seeded with the review comment; its commit subject is fixed
  to `fix: address review feedback` so the commit can be found later without state.

### Schedule (`lib/schedule.ts`) — stateless and hash-derived

- `delay(seed, step)` = fixed minutes derived from `sha256(seed + ":" + step)`: comment
  15–90 min, request-changes 30–120 min, approve 15–60 min, replication 15–60 min after a
  canonical merge, review-b interleaved.
- A step is due at (timestamp of the previous completed step, read from the GitHub API) +
  its delay; the anchor for step 1 is the PR's `created_at`.
- Roughly half the issues (hash of the issue id) get a request-changes cycle; the canned
  comment asks for something a small fixup can satisfy (add a test, extract a helper,
  guard an empty state).
- Comment bodies come from pools in `lib/comments.ts`, picked by hash.
- Idempotent by construction: an action is done iff the API shows its review, comment or
  commit; nothing is stored between ticks.

### Canonical PR review and merge (`tick.ts`)

- Same review script as env PRs: comment, optional request-changes → the agent makes a
  fixup commit (bounded to 2 attempts; if both fail, the PR is approved without a fixup),
  approvals from the configured reviewers, merge when required checks are green and the PR
  is the oldest open canonical PR (stack order).
- After a canonical merge: rebase the remaining stacked branches onto `main`, force-push as
  dev-a, retarget their PR bases to `main`. A rebase conflict closes that PR and cancels
  its ticket.
- Merge method: merge commit; branch deleted after merge.

### Replication (`lib/replicate.ts` + `tick.ts`)

- Per env, in `envs.json` order: if the env has an open dev-bot env PR, wait. Otherwise
  find the oldest merged canonical PR with no env PR yet (env PRs carry `Canonical: #N` in
  the body and label `env:<env>`), wait its replication delay, then:
  - Branch `dev-bot/env-<env>-<N>` from `main`.
  - Commit A: `apps/<env>/` generated by `materialize(root)` on a temp root holding
    `envs.json` and `app/` at the canonical PR's **pre-fixup** commit (the parent of the
    `fix: address review feedback` commit; or the merge commit when there is none).
    Message `chore(<env>): sync app/ from canonical #N`.
  - If the canonical PR has a fixup commit, commit B is **not** in the branch yet: the tick
    pushes it after review-a's request-changes, generated from the merge commit, message
    `fix(<env>): address review feedback`.
  - PR as dev-a: base `main`, labels `dev-bot` + `env:<env>`, body `Refs TAL-<n>`,
    `Canonical: #N`, `Fixup: <sha|none>`.
- Env PR review script: comment (review-a) → request-changes when commit B is pending →
  tick pushes commit B → approve (review-a, then review-b if configured) → merge when
  required checks are green (review-a token).
- When an env PR merges: if every configured env has a merged env PR for canonical #N, the
  ticket moves to Done and is archived, with a comment listing the env PR links.

### Port-back (`port-back.yml` → `portback.ts`)

- Trigger: `pull_request: closed` + merged + head branch starts with `novus/`, excluding
  `novus/install-*` (install wiring is dropped by design; the key lives in `envs.json`).
- Take `git diff merge^1..merge --relative=apps/<env>`; apply hunks for paths that exist in
  `app/`; keep `src/lib/analytics.ts`'s `"__PENDO_AGENT_ID__"` placeholder; skip paths that
  are not part of `app/` (build-tracking scripts and the like).
- Run materialize; assert `apps/<env>/` matches the merged state; open a `port-back/<pr>`
  PR as dev-a, labels `dev-bot` + `port-back`. The tick approves it (no comments) and
  merges on green.

### CI (`ci.yml`)

- On `pull_request` and push to `main`: jobs `app` (npm ci, test, build, lint), `scripts`
  (node --test scripts/*.test.mjs), `bot` (npm ci, typecheck, selftest), `dev-bot`
  (npm ci, typecheck, test).
- Branch protection via `gh api` (runbook): require 1 approving review and the four checks.
- PRs opened with a PAT trigger `pull_request` workflows normally (unlike GITHUB_TOKEN
  PRs), so dev-a's PRs get CI.

### Concurrency, cadence, failure

- All dev-bot workflows share concurrency group `dev-bot` (`cancel-in-progress: false`).
- Tick every 15 minutes (`*/15 * * * *`); daily at `37 13 * * *`; both also
  `workflow_dispatch` with a `dry_run` input that prints what would happen.
- Every action is idempotent; a failed action is logged and retried by the next tick;
  per-issue turn and time caps bound the AI spend.

### Linear integration in Novus (per env, optional)

- The bot talks to Linear directly with `LINEAR_API_KEY`; connecting `tally-by-dan` in each
  Novus env (Settings → Integrations → Linear, actor `app` when offered) lets Novus read
  the same tickets (Signals, ticket enrichment). dev is connected; ionchef is blocked until
  the Novus Linear OAuth app registers ionchef's callback URL
  (`<ionchef frontend origin>/admin/integrations`) — Novus-side config, not blocking the
  dev-bot.
- Issues Novus creates in the team are ignored by the bot: the cursor counts only issues
  labelled `dev-bot`.

## Cost

| Item | Rough cost |
|---|---|
| Fireworks | 1 feature (medium effort) + 3 fixes (low) + occasional fixups ≈ $1–2/day ≈ $30–60/month |
| Actions | free on the public repo |

## Open items a builder must verify

1. Fireworks model ids for GLM 5.3 / GLM 5.3 Flash / DeepSeek Flash and the reasoning
   parameter — models endpoint plus one smoke call with the repo's key.
2. Linear GraphQL: archive mutation, `includeArchived` on team issues, creating labels and
   the `In Review` state on the free workspace.
3. Branch protection via `gh api`; required check names match workflow job names.
4. PAT-created PRs trigger CI and the same token can force-push stacked branches.
5. `materialize(rootDir)` on a temp root reproduces `apps/<env>/` byte-identically to the
   committed folder.

## What's left to the builder

- System prompt and protocol wording; review-comment pools; delay ranges.
- Backlog generation prompt and validation.
- Workflow YAML and the `dev-bot` runbook.
