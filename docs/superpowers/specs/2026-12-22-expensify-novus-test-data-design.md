# Expensify: multi-env Novus test-data generator — design

Date: 2026-12-22
Status: approved 2026-12-22

## Intent

Give every configured Novus environment a continuous, realistic stream of both halves of the
data Novus analyzes:

1. **Usage data** — visitors clicking through a real expense-tracker app, reported to that
   env's Pendo subscription.
2. **Dev-workflow data** — commits, PRs, reviews, merges and CI on the app's own repo.

Built from `anirudha-pendo/expense-tracker-data-gen` (React SPA + IndexedDB + Playwright usage
bot + Vercel `/api/chat` assistant). First envs: **dev** and **scrum/ionchef**.

## Why

Novus testing needs populated subscriptions, but each Novus env is paired with its own Pendo
universe (`pendo-novus-dev` → `app.pendo-dev.pendo-dev.com`, `pendo-ionchef` →
`app.pendo-ionchef.pendo-dev.com`, …), so data must be generated per env. Doing it naively
means one app copy and one bot run per env. This design gets one repo, one deployment, one
bot run, and one AI-coding spend to feed all envs.

## Goals

- One repo, one Vercel deployment, N env folders; adding an env = add a folder + connect it.
- Clean Novus onboarding in every env (no overwrite warnings, no install PRs).
- Each env's Novus sees only its own PR stream and reviews (folder-scoped).
- One usage-bot run floods all configured envs (fan-out router).
- Realistic git activity: ~1 feature + 3 fixes/day, with review/merge choreography.
- AI work runs on Nexus/Fireworks open-weight models; thinking level by task type.
- App's assistant (`/api/chat`) also served by a Fireworks model.

## Non-goals

- Prod env (prod would be another `apps/prod/` folder; unconnected for now — its Pendo is
  the real production pendo.io, an explicit later decision).
- Per-env variation in usage data (fan-out sends identical events everywhere).
- Mobile/desktop platforms.

## Anti-goals

- Never click "confirm overwrite" anywhere in Novus onboarding; the folder-scoped setup
  makes it unnecessary.
- The `apps/all/` folder is never an app's scope and never on-boarded — it holds every env's
  key, so onboarding against it would trip the overwrite guard.
- The dev-bot never lands UI changes that break the usage bot's text-based selectors without
  the selftest catching them first (the reference repo's CLAUDE.md documents this
  silent-failure mode).

## Constraints (verified in the Novus repo and UI)

- Each Novus env has its own GitHub App (`novus-by-pendo-dev`, `novus-by-pendo-ionchef`, …);
  all install on the `daniel-pendo` personal account, scoped to the one repo.
- Novus supports per-app folder scope (`rootDirectories`, monorepo support INT-607). PR
  review and merge-analysis filter each app to its tracked folders and skip the rest
  (`pr-review.service.ts:302`, `:607` — "no changes under tracked folder(s), skipping").
  **User confirmed in the Novus UI that the PR list also shows only the scoped folder's PRs.**
- Novus's install step overwrites an existing Pendo key only when every key the repo
  hardcodes equals the target key (`allKeysMatchTarget`, self-overwrite no-op) or the user
  explicitly confirms. The setup scan runs in a sandbox sparse-checked-out to the app's
  scoped folder only (`claude-code-runner.ts:1578`), so each env's scan sees exactly one key
  — its own → clean no-op (`keyAlreadyCurrent`, no PR).
- The key extractor recognises only literal keys in standard snippet positions
  (`agent/static/<KEY>/pendo.js`, the IIFE trailing argument) — env folders must keep the
  standard snippet form.
- `@pendo/web-sdk` `initialize({ publicAppId, env, dataHost, contentHost })` called once per
  env starts one agent per call and "both send every event" (documented in Novus's
  `pendo_websdk_module.ejs`). Package is on public npm (no JFrog token needed).
- Novus drops reviews/comments from `type === "Bot"` users → review choreography needs
  user-type GitHub accounts ("machine users").
- Novus consumes git events live via webhooks; there is no backfill. The dev-bot must run
  after each env's repo connection is established.
- Pendo install keys are public client identifiers (they ship in page HTML); committing them
  is normal.
- GitHub Actions minutes are metered by the repo owner → repo lives under the paid
  **daniel-pendo** personal account. Repo is **public**, so Actions minutes are unlimited
  on the Free plan (no schedule trimming needed).
- The Pendo app (and so its key) exists at Novus sign-in, before repo connect — env folders
  can be seeded with their key before onboarding.

## Approaches considered

| Approach | Verdict |
|---|---|
| One deployment, runtime `?env=`/path-selected key map | Rejected: every env after the first on-boards with an "overwrite skipped" state. |
| One repo, one branch per env, single key each | Superseded by folders — same clean onboarding, but branch sync was extra machinery. |
| One repo per env | Superseded: solved cross-env PR visibility but cost N repos, N Vercel projects, cross-repo replication. Folder scope solves it in one repo. |
| **One repo, one folder per env, folder-scoped Novus apps** | **Picked.** Matches Novus's monorepo model; per-env PR streams confirmed in UI; clean onboarding; one repo. |
| **Fan-out via multi-agent `@pendo/web-sdk`** | **Picked** for the bot's deployment only (`apps/all/`): one bot run floods all envs. |
| Fabricated/backdated git history | Rejected: GitHub can't backdate PRs; a live drip is the realistic option anyway. |
| Per-env AI dev-bot runs | Rejected: implement once in canonical, replicate the patch per env folder — 1× AI spend, N× scripted PRs. |

## Architecture

### Repo layout (`daniel-pendo/expensify`, public, default branch `main`)

```
app/                 canonical app source; instrumentation is a template (no env key)
apps/
  dev/               generated from app/ + envs.json — standard snippet, dev key
  scrum-ionchef/     generated — standard snippet, ionchef key
  all/               generated — npm @pendo/web-sdk, one initialize() per configured env
bot/                 usage bot (from the reference repo); drives ONLY the apps/all deployment
dev-bot/             AI dev bot, replication script, review/merge choreography
scripts/             materialize: app/ + envs.json → apps/<env>/
envs.json            env registry: name, apiKey, cdnHost, dataHost, region
docs/
```

- `apps/*/` are committed but **generated** — `scripts/materialize` writes them from `app/`
  + `envs.json`. Nobody hand-edits them; drift is impossible because they're regenerated.
- Adding an env: add an entry to `envs.json`, run materialize (adds `apps/<env>/`), push,
  create/pick the Pendo app in that env's Novus, connect the repo with the app scoped to
  `apps/<env>/`, install that env's GitHub App on the org.
- `main` hosts everything; prod later is just `apps/prod/`.

### Vercel

- **One project**, Root Directory = `apps/all`. (Env folders are never deployed — they get
  no visitors by design.)
- **Deployment Protection off** so the usage bot, Pendo agents and browsers reach the URL.
- Env var: `FIREWORKS_API_KEY` (via `nexus key export`) for `/api/chat`; no Anthropic key.

### Usage bot (evolves the reference `bot/`)

- Same follow-the-sun schedule in GitHub Actions; `APP_URL` = the `apps/all` deployment.
  One run → every configured env receives every event.
- App change: explicit `identify`/`updateOptions`/`track`/`trackAgent` calls dispatch to all
  agents (auto-captured events duplicate on their own; explicit calls otherwise hit only
  `window.pendo`, the last agent to resolve).
- Bot change: readiness/beacon check expects N ready agents and counts beacons per env host,
  warning per env that is quiet.
- Decision on record: each env's usage data comes from the `apps/all` host, not a per-env
  deployment (aggregate usage/funnels/retention are unaffected; host-keyed features such as
  staging-domain suggestions would see the `all` host). Fallback if this ever matters:
  per-env bot runs against env deployments.

### Dev bot (new, `dev-bot/`)

- **Backlog:** ~1,000 LLM-generated GitHub issues, expense-tracker-flavoured, tagged
  `feature` or `fix` with acceptance notes and size; generated once at setup.
- **Daily run (scheduled Action, Nexus/Fireworks):**
  - Picks 1 feature + 3 fixes. Features: GLM 5.3, medium thinking. Fixes: GLM 5.3 Flash /
    DeepSeek Flash, low thinking (model per task type is a config constant).
  - Implements each on a working branch off `main` **touching only `app/`** (outside every
    app's scope → no Novus app reviews the canonical PR); CI gate = typecheck + build + bot
    selftest.
  - Features are constrained to be usage-bot-safe (additive, UI-stable) by the issue text;
    the selftest is the enforcement net.
- **Replication + choreography (scripted, no AI):** after the canonical PR merges, the
  script regenerates each `apps/<env>/` folder and opens **one PR per env**, whose diff is
  confined to that folder → only that env's Novus reviews it. Reviews are staged across the
  day with randomized delays by machine-user accounts: canned review comments, occasional
  request-changes → fixup commit → approval → auto-merge after CI.
- **Rule for Novus's own PRs:** track-events / selector-remediation PRs that an env's Novus
  opens against `apps/<env>/` merge there and are ported back to canonical `app/`
  (cherry-pick; key-free). Canonical stays the single source of truth; replication flows
  outward.

### Machine users

3 personal GitHub accounts added as collaborators (Write) on `daniel-pendo/expensify` —
free on the Free plan, unlike the $21/seat org (a public repo still needs collaborator
write access to push branches and open PRs): `expensify-author`, `expensify-reviewer-a`,
`expensify-reviewer-b`.
Each with a fine-grained PAT scoped to the repo (Contents RW, PRs RW, Issues RW, Metadata R)
stored as Actions secrets `BOT_AUTHOR_TOKEN`, `BOT_REVIEWER_A_TOKEN`, `BOT_REVIEWER_B_TOKEN`.
Commits/PRs authored as these accounts (Novus drops Bot-type review data). 2FA per org
policy; PAT expiry tracked manually.

### Novus onboarding per env (manual, once)

1. Sign in to that env's Novus; create/pick the subscription and Pendo app → note its
   apiKey + hosts.
2. Add it to `envs.json`, materialize `apps/<env>/`, push.
3. Connect the repo in Novus, app scoped to `apps/<env>/`; install that env's GitHub App on
   the `daniel-pendo` account.
4. Setup scan finds the SDK already installed with exactly this env's key → self-overwrite
   no-op, no install PR. The track-events PR (key-free) may still appear; merging it is safe
   (rule above).
5. Confirm data flowing (usage bot already live against `apps/all`).

## Cost knobs

| Item | Rough cost |
|---|---|
| Usage bot Actions | 8 runs/day (~240/month × ~6 min ≈ 1,450 min) — free: public repo has unlimited Actions minutes |
| Dev-bot AI | 1 feature + 3 fixes/day ≈ $1–2/day ≈ $30–60/month on Fireworks |
| Dev-bot Actions | minutes-budgeted; fits alongside the usage bot |
| Assistant chat | cents (Flash models, run caps already in the bot config) |
| Vercel | hobby/free tier likely sufficient |
| Machine-user seats | $0 (collaborators on a personal private repo) |

## Open items a builder must verify (in order)

1. **Spike (gating):** npm `@pendo/web-sdk` multi-`initialize()` with explicit
   `dataHost`/`contentHost`/`env` against dev + ionchef — beacons observed in both Pendo
   subscriptions. If the SDK rejects scrum-universe hosts, fall back to per-env bot runs
   (APP_URL per env deployment) — everything else stands.
2. The `env` region key value for scrum universes (snippet path derives it from the CDN
   host; npm path takes it as config).
3. Vercel deployment accessibility with protection settings.
4. Nexus key rotation: stored key expires (current one Dec 25); CI secret + Vercel env var
   need a refresh routine (`nexus login` + `nexus key export`).
5. Assistant on Fireworks: OpenAI-compatible provider (`@ai-sdk/openai-compatible`) vs an
   Anthropic-compatible endpoint; `modelUsed` in `trackAgent` events should reflect the real
   model id.

## What's left to the builder

- Exact multi-agent module shape in the analytics dispatch layer and the generated
  `apps/all/` instrumentation template.
- Materialize script and env template layout.
- Review-comment text pools and delay distributions (realism tuning).
- Backlog generation prompt and issue format.
- Workflow YAML for the dev-bot, replication and choreography.
