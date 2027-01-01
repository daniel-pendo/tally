# Usage bot: returning sign-ups cohort

**Goal:** make new-user retention real in the data the bot produces. People who
sign up through the real UI come back over the following days and weeks as the
same Pendo visitor, carrying the workspace state they left behind.

**Why now:** today the `NEW_VISITOR_RATE` (15%) new-visitor sessions are
one-offs. Each run invents an identity, signs up, walks, and is never seen
again — new-signup D1/D7/D30 retention is 0 by construction, so Novus's
retention and adoption charts for new users have nothing to show. The 40 fixed
personas do return, but they are not sign-ups.

**Non-goals:** no backend or BaaS. Tally stays local-first (IndexedDB) and the
app is unchanged by this work; retention features reach it through the normal
dev-bot backlog. The 40 fixed personas and 12 accounts are unchanged.

## How it works today

- **Returning personas** have fixed UUIDs (`PERSONAS`), are seeded into
  IndexedDB by `bot/seed.ts` (`seedPersona`) at the start of each session, and
  Pendo's visitor id is the app user's `id`.
- **New visitors** take `NEW_VISITOR_RATE` of the requested slots in
  `buildPlan`, with an identity drawn from the run's PRNG. `signUpNewVisitor`
  drives the real sign-up and workspace-setup forms; the app mints the user and
  workspace ids (`crypto.randomUUID()`). The session ends and the browser
  context is discarded.
- Every session runs in its own `browser.newContext()` on an ephemeral GitHub
  runner, so nothing survives between sessions unless the bot saves it.

## Design

### 1. Deterministic sign-up slots

A new visitor's identity is derived from `(UTC date, UTC hour, region, slot
index within that region's new-visitor slots)` instead of the run PRNG:

- `signupId = signup-YYYYMMDD-HH-<region>-<n>`, e.g. `signup-20261229-14-EU-0`
- identity from `buildNewVisitorIdentity(makeRng("signup:" + signupId))`

A re-run in the same hour produces the same identity, so it is a retry, not a
second person. A slot whose sign-up already completed (its meta file exists)
is skipped.

### 2. Per-sign-up state

The only thing stored is what the app itself wrote. State lives in
`bot/state/signups/` (gitignored; `BOT_STATE_DIR` overrides; resolved against
`bot/` like `FAILURE_DIR`):

| File | Content |
|---|---|
| `<signupId>.meta.json` | `{ signupId, region, archetype, signupAt, displayName, username, email, visitorId, accountId, workspaceName, lastSessionDate }` |
| `<signupId>.state.json` | Playwright `context.storageState({ indexedDB: true })` — cookies, localStorage (the app session) and the app's IndexedDB |

Written when `signUpNewVisitor` completes (sign-up + workspace creation): after
the dashboard renders, the bot reads the Pendo ids (`readPendoState`), records
the workspace name it typed, sets `lastSessionDate` to today, and writes both
files. The day-0 walk then runs, and the session end overwrites the state
file with what the walk did (the same "save at the end" path returning
sessions use), so a transaction added on day 0 is there on day 1. An abandoned
or failed sign-up (before workspace creation) writes nothing, so it never
returns.

Written back at the end of every returning-sign-up session (`lastSessionDate`
= today, fresh storageState) whenever the app loaded, so actions compound: a
transaction added on day 3 is there on day 7. A session that failed before
reaching the app leaves the files untouched.

**Receipts are off for cohort sessions.** The app stores a receipt as a
`Blob` (`Attachment.blob`), and Playwright 1.62's `storageState({ indexedDB:
true })` returns Blobs as empty objects on restore — a returning user would
come back with corrupt attachments. Cohort sessions (day 0 and returns) use a
receipt rate of 0 and never run the attach-receipt action, so their
IndexedDB holds no Blob and the round-trip is lossless. Seeded personas keep
attaching receipts as before.

In Actions, `usage-bot.yml` restores `bot/state` with `actions/cache/restore`
(key `bot-state-${{ github.run_id }}`, `restore-keys: bot-state-`) before the
run and saves it with `actions/cache/save` (same key, `if: always()`) after.
The existing `concurrency: usage-bot` group serializes runs, so there is one
writer. Cache loss means the cohort restarts from that day's sign-ups.

### 3. Return schedule

For a sign-up of age `d` UTC days (`1 <= d <= COHORT_RETENTION_DAYS`, 45):

`p(d) = COHORT_RETURN_RATE_DAY1 * COHORT_RETURN_DECAY^(d - 1)` — `0.5 * 0.93^(d-1)`

| day | 1 | 2 | 3 | 7 | 14 | 30 | 45 |
|---|---|---|---|---|---|---|---|
| p | 0.50 | 0.47 | 0.43 | 0.33 | 0.19 | 0.06 | 0.02 |

A sign-up is due today when `hashUnit(signupId + ":" + today) < p(d)`,
`lastSessionDate != today`, and its state file exists. The decision is
deterministic per (sign-up, date) and depends on no clock beyond the date.

### Volume to expect

The curve sums to about 6.9 due days per sign-up over its 45-day life. At
today's throttled cadence (~4–5 runs a day, ~30–60 planned sessions, 15% new)
that is ~4–6 sign-ups a day and, once the cohort fills, ~25–40 returning-sign-up
sessions a day on top of the traffic curve — roughly doubling daily sessions
from today's ~30. With an hourly cron the per-region cap (12 sign-ups/day)
binds and due returns are trimmed to 8 per run. Runs currently take 1–5
minutes against a 20-minute timeout, so the extra sessions fit.

### 4. Planning

`buildPlan` receives the cohort read from `bot/state/signups/` (the caller
reads the files; `buildPlan` stays pure):

- **New-visitor slots** are capped per region at
  `COHORT_SIGNUPS_PER_DAY_PER_REGION = 4` per UTC day (12 total), counted as
  today's existing meta files in that region plus slots scheduled so far this
  run. The per-region cap keeps an hourly cron from spending the whole day's
  cap in the early UTC hours and leaving US without sign-ups. Slots over the
  cap fall through to the returning draw. No catch-up for hours with no run:
  sign-ups are proportional to the traffic the runs actually produce.
- **Due sign-ups get their own slots**, on top of the traffic curve, capped at
  `COHORT_MAX_RETURNS_PER_RUN = 8` per run — they do not compete with the
  fixed personas, so observed return rates match the `p(d)` table (up to the
  per-run cap) and the 40 personas keep their current activity. Due sign-ups
  are taken youngest first, so D1/D2 returns are not starved by older ones
  when more than 8 are due. A sign-up runs at most once per day and never
  twice in one run. When `BOT_SESSIONS` is set it stays a ceiling: returns
  only fill room left under it.
- The returning pool for the traffic-curve slots is unchanged: the existing
  `showingUp` personas only.
- `PlannedSession` gains `kind: "returning-signup"` and the sign-up's meta.

A sign-up's archetype is drawn at sign-up time from the same mix as
`PERSONAS` (`power 10%`, `regular 30%`, `casual 25%`, `explorer 20%`,
`churning 15%`), stored in meta.

### 5. Returning-sign-up session

For `kind: "returning-signup"`, `runOneSession`:

1. `browser.newContext({ viewport, userAgent, storageState })` from the saved
   state file, then goto `APP_URL`.
2. Dashboard renders: check Pendo against `{ visitorId, accountId }` from meta
   via the existing `comparePendoIds` — the same visitor as at sign-up.
3. Sign-in page renders (they signed out in an earlier session): drive the
   real sign-in form with `email`/`password`, wait for the dashboard, then the
   Pendo check. This exercises sign-in, which no seeded persona does.
4. Walk `ACTIONS` with the stored archetype's session length.
5. Before the context closes: write the new storageState and update meta
   (`lastSessionDate`).

At run start, prune meta + state files whose sign-up date is older than
`COHORT_RETENTION_DAYS + 1`.

### 6. Retention features (point 2)

No bot change beyond the above. The dev-bot backlog already carries retention
features (recurring templates, budget rollover, under-budget streak, goal
reminders, summary cards), and each feature PR updates `bot/` and
`docs/ui-map.md` so the bot drives them. The cohort makes those features show
up in returning users' sessions, not only day-0 ones.

## Files

| File | Change |
|---|---|
| `bot/config.ts` | cohort constants (`COHORT_STATE_DIR`, `COHORT_SIGNUPS_PER_DAY_PER_REGION`, `COHORT_MAX_RETURNS_PER_RUN`, `COHORT_RETENTION_DAYS`, `COHORT_RETURN_RATE_DAY1`, `COHORT_RETURN_DECAY`, `COHORT_ARCHETYPE_WEIGHTS`, `COHORT_RECEIPT_RATE = 0`) |
| `bot/cohort.ts` | new: slot id and identity, meta/state read-write-prune, return schedule |
| `bot/run.ts` | plan changes, returning-sign-up session, save state after sign-up, dry-run and summary lines |
| `bot/selftest.ts` | tests below |
| `.github/workflows/usage-bot.yml` | restore and save the state cache |
| `.gitignore` | `bot/state` |
| `bot/README.md` | cohort and state section |

## Edge cases

- **Same-hour re-run:** existing `signupId` meta -> slot skipped, no double
  sign-up.
- **Abandoned sign-up (before workspace creation):** no meta/state -> never
  returns.
- **Failed returning session:** state not overwritten, `lastSessionDate`
  unchanged -> due again tomorrow.
- **Day-0 walk fails after workspace creation:** meta + state written at
  sign-up still stand, so the sign-up is enrolled and returns; the state is
  the post-workspace state.
- **Blob receipts:** cohort sessions never attach one (`COHORT_RECEIPT_RATE =
  0`), because `storageState({ indexedDB: true })` restores Blobs as `{}`.
- **Signed-out cohort user:** signs in through the UI (step 5.3).
- **Cache loss / fresh clone:** empty state dir -> no due sign-ups; today's
  sign-ups restart the cohort.
- **`BOT_DRY_RUN`:** prints cohort sign-ups/returns, writes nothing.
- **`BOT_SESSIONS` override:** still a ceiling; cohort competes in the
  returning draw.
- **Pendo id mismatch on return:** reported as a data-quality warning through
  the existing `checkPendo` path (mismatch, not failure).

## Testing (`bot/selftest.ts`)

- Slot id stable across runs in the same hour; differs by hour, region and
  slot; identity deterministic.
- Return curve values at days 1/7/30; not due at day 0, after 45 days, or with
  `lastSessionDate` today; deterministic per (sign-up, date).
- Daily cap: at most 12 sign-ups a day; over-cap slots fall through to the
  returning draw; an existing `signupId` is skipped.
- Plan includes due sign-ups as `returning-signup` and never twice in a run.
- Meta/state roundtrip and pruning.

## Trade-offs

- **BaaS (Supabase / Firestore / Appwrite):** rejected. Pendo reads visitor ids
  and events, not storage; a backend adds secrets, network and a hosted DB to
  the bot's critical path for no change in the analytics.
- **Purely stateless re-seed** (override `crypto.randomUUID` at sign-up, rebuild
  state from a cohort seed builder): no cache at all, but it depends on the
  app's UUID call order (brittle), returns abandoners, and loses what the user
  actually did. The cache holds only what the app itself wrote.
- **Re-seed from a roster instead of storageState:** smaller state (no
  IndexedDB), but every returning session would carry synthetic data instead
  of the real accumulated workspace.
- **Committed roster vs Actions cache:** committing state to the repo would
  pollute history; the Actions cache is the right ephemeral store.
