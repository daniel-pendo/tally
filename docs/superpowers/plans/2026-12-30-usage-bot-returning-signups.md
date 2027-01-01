# Usage Bot: Returning Sign-ups Cohort — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** New sign-ups made through the real UI return over the following 45 days as the same Pendo visitor, carrying the workspace state the app wrote.

**Architecture:** Deterministic sign-up slots (`signup-YYYYMMDD-HH-<region>-<n>`) replace the run PRNG for new visitors. After a real sign-up the bot saves the context's `storageState({ indexedDB: true })` plus a meta JSON under `bot/state/signups/`; the GitHub Actions cache carries that directory between runs. Each day a sign-up is due by a deterministic hash against `p = 0.5 * 0.93^(day-1)`; it gets its own planned slot, restores the saved state (or signs in through the UI when the session was signed out), walks the app, and overwrites the state. Cohort sessions never attach receipts.

**Tech Stack:** TypeScript, Playwright, GitHub Actions cache.

**Spec:** `docs/superpowers/specs/2026-12-29-usage-bot-returning-signups-design.md`

## Global Constraints

- No backend, no new dependencies; the app under `app/` is unchanged.
- `buildPlan` stays pure: the caller reads the cohort from disk and passes it in.
- `bot/selftest.ts` is the only test runner (`cd bot && npm run selftest`); `npm run typecheck` must pass.
- Cohort sessions (`new-visitor` and `returning-signup`) use `COHORT_RECEIPT_RATE = 0` and never attach a receipt; seeded personas keep `TRANSACTION_RECEIPT_RATE`.
- State lives in `bot/state/signups/` (gitignored; `BOT_STATE_DIR` overrides, resolved against `bot/` like `FAILURE_DIR`).
- Slot id format: `signup-YYYYMMDD-HH-<region>-<n>`, UTC, `n` 0-based within that region's new-visitor slots.
- Curve: `p(d) = 0.5 * 0.93^(d-1)` for `1 <= d <= 45`; due when `hashUnit(signupId + ":" + today) < p(d)` and `lastSessionDate != today`.
- Caps: 4 sign-ups per region per UTC day, 8 returning sign-ups per run.

## Review Focus

- A re-run in the same hour must not sign up the same slot twice and must not run a due return twice.
- A failed returning session must leave the saved state and `lastSessionDate` untouched.
- A day-0 walk that fails after workspace creation must still leave the sign-up enrolled.
- `BOT_DRY_RUN` must not create or prune any file.
- Existing 40 personas and 12 accounts must plan and run exactly as before.

---

### Task 1: Cohort module (`bot/cohort.ts`) and config constants

**Files:** Modify `bot/config.ts`; Create `bot/cohort.ts`; Modify `bot/selftest.ts`.

**Interfaces:**
- `config.ts`: `COHORT_STATE_DIR = "state/signups"`, `COHORT_SIGNUPS_PER_DAY_PER_REGION = 4`, `COHORT_MAX_RETURNS_PER_RUN = 8`, `COHORT_RETENTION_DAYS = 45`, `COHORT_RETURN_RATE_DAY1 = 0.5`, `COHORT_RETURN_DECAY = 0.93`, `COHORT_RECEIPT_RATE = 0`, `COHORT_ARCHETYPE_WEIGHTS: Record<Archetype, number>` (`power 10, regular 30, casual 25, explorer 20, churning 15`).
- `cohort.ts`: `SignupMeta`, `SavedStorageState`, `signupSlotId(now, region, n)`, `hashUnit(seed)`, `returnProbability(day)`, `ageDays(meta, now)`, `todayOf(now)`, `signupPersona(signupId, region)` (deterministic identity + archetype), `readCohort(stateDir)`, `writeSignup(stateDir, meta, state)`, `saveReturn(stateDir, meta, state)`, `pruneCohort(stateDir, now)`, `dueSignups(entries, now)`, `statePath(stateDir, signupId)`.

- [x] Implement config constants and `bot/cohort.ts`.
- [x] Selftest: slot id stable/differs; curve values at day 1/7/30; not due day 0, after 45, or `lastSessionDate` today; deterministic per (signup, date); meta/state roundtrip; pruning.

### Task 2: Plan changes in `buildPlan`

**Files:** Modify `bot/run.ts`, `bot/selftest.ts`.

**Interfaces:**
- `SessionKind = "returning" | "new-visitor" | "returning-signup"`.
- `PlannedSession.signup?: SignupMeta`.
- `buildPlan(now, totalOverride = null, cohort: SignupEntry[] = [])`.

- [x] New-visitor slots use `signupSlotId(now, region, n)`, capped per region at `COHORT_SIGNUPS_PER_DAY_PER_REGION` counting today's existing metas + scheduled slots; over-cap slots fall through to the returning draw; an existing `signupId` slot is skipped.
- [x] Due sign-ups appended as `returning-signup` slots, capped at `COHORT_MAX_RETURNS_PER_RUN`, never twice in a run.
- [x] Selftest: cap of 12/day, over-cap fall-through, existing slot skipped, due sign-ups planned once.

### Task 3: Session execution — day-0 save, returning session, receipts off

**Files:** Modify `bot/run.ts`, `bot/actions.ts`, `bot/selftest.ts`.

**Interfaces:**
- `SessionCtx.receiptRate?: number`; `addTransaction` uses `ctx.receiptRate ?? TRANSACTION_RECEIPT_RATE`.
- `checkPendo(read, expected: PendoIds | null, log)`; callers pass `{ visitorId: seed.user.id, accountId: seed.workspace.id }` or meta ids or `null`.
- `runOneSession(..., stateDir: string)`; `runPool(..., stateDir)`.
- `signUpNewVisitor` returns the workspace name typed.
- Returning-sign-up session: `newContext({ viewport, userAgent, storageState })`, goto `APP_URL`, dashboard or sign-in form (`#email`, `#password`, button "Sign in"), Pendo check vs meta, walk `ACTIONS` with archetype session length, save state in `finally` when the app loaded.
- Day-0: after `signUpNewVisitor` + dashboard, read Pendo ids, write meta + state; `finally` overwrites state after the walk.
- `main`: read cohort from `stateDir` (resolved against `bot/`), prune before the run when not dry-run, print cohort counts in plan and summary.

- [x] Implement and run `npm run typecheck && npm run selftest`.

### Task 4: Workflow cache, gitignore, README

**Files:** Modify `.github/workflows/usage-bot.yml`, `.gitignore`, `bot/README.md`.

- [x] `mkdir -p bot/state`, `actions/cache/restore` before the run (`key: bot-state-${{ github.run_id }}`, `restore-keys: bot-state-`), `actions/cache/save` with `if: always()` after.
- [x] `.gitignore`: `bot/state`.
- [x] README: cohort and state section.
