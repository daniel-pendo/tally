# Expensify multi-env scaffold + fan-out Implementation Plan (Plan 1 of 2 (rebrand included))

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One repo with generated per-env app folders for clean Novus onboarding, plus a multi-agent fan-out deployment so one usage-bot run feeds every env's Pendo.

**Architecture:** Canonical app in `app/` with placeholder Pendo snippet; `scripts/materialize.mjs` writes `apps/<env>/` from `envs.json` + `app/`. A gating spike proves npm `@pendo/web-sdk` multi-`initialize()` fans events out; then `apps/all/` becomes the single Vercel deployment and the usage bot's only target. Plan 2 covers the dev-bot.

**Tech Stack:** React 19 + Vite + TS (reference app), Playwright usage bot (tsx), Node 22 `node:test`, Vitest (new, app dispatch tests), `@pendo/web-sdk` (public npm), Vercel, Fireworks via Nexus (`@ai-sdk/openai-compatible`).

**Spec:** `docs/superpowers/specs/2026-12-22-expensify-novus-test-data-design.md`

## Global Constraints

- Repo: `daniel-pendo/expensify`, **public**, default branch `main`. Never commit a Fireworks/Anthropic/GitHub token; only Pendo install keys (public identifiers) go in `envs.json`.
- Env folders must keep the **standard snippet form** (`https://<cdnHost>/agent/static/<apiKey>/pendo.js` + the `})('<apiKey>')` IIFE) — Novus's key extractor only recognises those literal positions.
- `apps/all/` is never a Novus app scope; env folders never get a second env's key.
- Node 22 (`.nvmrc`), npm. Reference app's bot contract: `bot/selftest.ts` + `bot/tsconfig.json` must keep passing after every task that touches `app/`.
- Commits signed, conventional messages, one commit per task step as listed.

## Review Focus

- **Wrong/leaked key in a generated folder** (e.g. placeholder left, or dev's key copied into `scrum-ionchef`) → that env onboards with the wrong key or overwrite-warns. Test: materialize test asserts each folder contains exactly its own key, no other env's key, no `__PENDO_` placeholder.
- **Stale generated files** after `app/` changes (deleted file still in `apps/<env>`) → Novus scans drift. Test: materialize test deletes a file in the fixture `app/` and asserts it is gone from `apps/<env>` after re-materialize.
- **Explicit Pendo calls hitting only one agent** in fan-out (`window.pendo` is last-agent-wins) → other envs miss track/identify events. Test: router unit test asserts every method fans out to all agents, and one failing agent doesn't stop the rest.
- **Bot false-green when one env gets no beacons** → silent env starvation. Test: `formatBeaconLine`/per-host check test with 1 of 2 hosts quiet expects a data-quality warning.
- **Rebrand changing visible copy the bot selects on** → bot actions fail silently. Test: brand test confines the change to brand strings (Task 2), and `bot/selftest` + `typecheck` stay green.
- **Bot selftest/typecheck breaking from the `app/` move** → CI red before anything ships. Test: Task 1 verification runs `npm run selftest` and `npm run typecheck` in `bot/`.

---

### Task 1: Bootstrap the repo from the reference app

**Files:**
- Create: `app/` (reference root app files), `bot/` (reference `bot/`), `.gitignore`, `README.md`, `CLAUDE.md`, `.nvmrc` (`22`)
- Modify: `bot/tsconfig.json`, `bot/selftest.ts`, `bot/actions.ts` (import paths `../src` → `../app/src`)

**Interfaces:**
- Produces: canonical app at `app/` (reference source unchanged); bot at `bot/` importing app contracts from `../app/src/...`; repo root git history.

- [ ] **Step 1: Copy the reference repo content into place**

Copy from a fresh clone of `anirudha-pendo/expense-tracker-data-gen` (do not copy `.git`, `.github`, `.claude`, `.agents`, `bot/`, `docs/` into `app/`):
- into `app/`: `src/ api/ public/ index.html package.json package-lock.json vite.config.ts tsconfig*.json eslint.config.js components.json vercel.json`
- into `bot/`: the reference `bot/` directory
- into `docs/reference/`: reference `CLAUDE.md`, `docs/superpowers/ui-map.md` (keep our `docs/superpowers/specs|plans` where they are)
- root: `.gitignore` (node_modules, dist, .vercel, bot/failures), `README.md` (short: what this repo is, points to the spec), `CLAUDE.md` (adapted from reference: paths now `app/`, `bot/`), `.nvmrc` = `22`

- [ ] **Step 2: Fix bot imports for the `app/` move**

In `bot/tsconfig.json` map `"@/*": ["../app/src/*"]` and update its `include` paths (`../app/src/types/index.ts`, `../app/src/global.d.ts`). In `bot/selftest.ts` and `bot/actions.ts` change `../src/...` imports to `../app/src/...`. Grep `bot/` for `\.\./src` to confirm none remain.

- [ ] **Step 3: Verify baseline**

Run:
```bash
cd app && npm ci && npm run build
cd ../bot && npm ci && npm run selftest && npm run typecheck
```
Expected: app builds; selftest prints its pass summary and exits 0; typecheck exits 0.

- [ ] **Step 4: Create the GitHub repo and push**

```bash
git init -b main && git add -A && git commit -m "Bootstrap expensify from expense-tracker-data-gen"
gh repo create daniel-pendo/expensify --public --source=. --remote=origin --push
```
Expected: `gh repo view daniel-pendo/expensify` shows the repo public with `main` pushed.

---

### Task 2: Rebrand the app as Tally

**Files:**
- Modify: `app/src/index.css` (font import, design tokens light+dark, radius scale), `app/index.html` (`<title>Tally</title>`), `app/public/favicon.svg`, `app/src/shared/components/app-sidebar.tsx` (use `BrandMark`, fallback name `"Tally"`), `app/src/features/assistant/contract/prompt.ts` (Tally Assistant / Tally, bump `ASSISTANT_PROMPT_VERSION` to `"2026-12-22.1"`), `app/src/features/settings/components/data-export-import.tsx` (export filename `tally-export-<date>.json`), `app/package.json` (drop `@fontsource-variable/geist` + `geist-mono`, add `@fontsource-variable/instrument-sans`)
- Create: `app/src/shared/components/brand-mark.tsx`, `scripts/brand.test.mjs`
- Test: `scripts/brand.test.mjs` (`node:test`); `bot/selftest.ts` only if it asserts on the assistant prompt text/version

**Interfaces:**
- `app/src/shared/components/brand-mark.tsx`: `export function BrandMark({ className }: { className?: string }): JSX.Element` — inline SVG tally mark (four upright strokes + one diagonal strike, `stroke="currentColor"`, `aria-hidden="true"`), sized by `className`.
- Design tokens (exact values, light / dark): background `#F6F7FA` / `#0E1014`; card `#FFFFFF` / `#161920`; foreground `#12141A` / `#ECEEF3`; primary `#2F4BFF` / `#6E82FF`; primary-foreground `#FFFFFF` / `#0E1014`; muted-foreground `#6A7080` / `#9AA1B2`; border `#E2E5EC` / `#262A34`; chart-2 (positive) `#1F8A5B`; destructive `#D2452D`. Radii: `--radius: 10px`, sm 6px, md 8px, lg 10px, xl 14px, 2xl 18px, 3xl 24px, 4xl 28px. Font: `--font-sans: 'Instrument Sans Variable', ui-sans-serif, system-ui, sans-serif`; amounts use `font-variant-numeric: tabular-nums` via the existing utility usage. Keep every existing shadcn token name — only values change.

- [ ] **Step 1: Write the failing brand test** (`scripts/brand.test.mjs`): scans `app/src/**/*.{ts,tsx}` and `app/index.html`; asserts no `Expense Tracker` (case-sensitive) and no `Ledger Assistant`/`inside Ledger` remain; asserts `index.html` `<title>` is `Tally`; asserts `favicon.svg` contains `Tally` in a `<title>`; asserts `app/src/index.css` imports `instrument-sans` and does not import `geist`.
- [ ] **Step 2: Run to verify it fails** — `node --test scripts/brand.test.mjs` → FAIL.
- [ ] **Step 3: Apply the token + font changes** in `app/src/index.css` per the Interfaces values (both `:root` and `.dark` blocks), keeping all existing variable names; `npm install` after the `package.json` font swap.
- [ ] **Step 4: Implement `BrandMark` and swap the brand surfaces** — sidebar header icon + `"Tally"` fallback; new `favicon.svg` (same mark on a rounded square, with `<title>Tally</title>`); title; prompt text + version bump; export filename.
- [ ] **Step 5: Verify** — `node --test scripts/brand.test.mjs` PASS; `cd app && npm run build` PASS; `cd bot && npm run selftest && npm run typecheck` PASS (update the selftest expectation if it pins the prompt text/version).
- [ ] **Step 6: Commit** — `git add app scripts && git commit -m "Rebrand app as Tally"`

### Task 3: Env registry + materialize script (env folders)

**Files:**
- Create: `envs.json`, `scripts/materialize.mjs`, `scripts/materialize.test.mjs`
- Modify: `app/index.html` (snippet apiKey and CDN host become placeholders), `.gitignore` (add `apps/`? **No** — generated folders are committed)

**Interfaces:**
- `envs.json` shape: `{ "envs": { "<name>": { "apiKey": string, "cdnHost": string, "region": string, "dataHost": string, "contentHost": string } } }`. `dev` is pre-filled with `apiKey: "5b81f2bb-e7bb-4070-8618-ac0dc1d8c185"`, `cdnHost: "cdn.pendo-dev.pendo-dev.com"`, `region: "io"`, empty hosts. `scrum-ionchef` entry is added by the user with the key from the ionchef Pendo app (`cdnHost: "cdn.pendo-ionchef.pendo-dev.com"`); until then materialize **skips envs whose apiKey starts with `<`** and prints a notice.
- `scripts/materialize.mjs` exports `materialize(rootDir: string): string[]` (returns env names written) and `validateEnv(name: string, env: EnvEntry): void` (throws on placeholder/empty apiKey/cdnHost). CLI runs `materialize(process.cwd())`.
- For each valid env: `rm -rf apps/<name>` then copy `app/` (exclude `node_modules`, `dist`) and replace `__PENDO_API_KEY__` → `apiKey`, `__PENDO_CDN_HOST__` → `cdnHost` in `index.html`. Throws if any `__PENDO_` remains anywhere in the copied tree.

- [ ] **Step 1: Write the failing tests** (`scripts/materialize.test.mjs`, `node:test` + `node:fs` tmp dir fixture with a tiny `app/index.html` containing both placeholders and `envs.json` with `dev` + `scrum-ionchef`)

Tests (names + assertions):
- `writes one folder per env with its own key and no placeholder` — after `materialize(tmp)`, `apps/dev/index.html` contains dev key and not ionchef key; `apps/scrum-ionchef/index.html` contains ionchef key and not dev key; neither contains `__PENDO_`.
- `skips envs with placeholder keys` — an env with `"<set-me>"` is not written and is absent from the return value.
- `removes stale files on regenerate` — create `app/old.ts`, materialize, delete `app/old.ts`, materialize again → `apps/dev/old.ts` absent.
- `validateEnv rejects missing cdnHost` — throws.

- [ ] **Step 2: Run tests to verify they fail** — `node --test scripts/materialize.test.mjs` → FAIL (module not found).

- [ ] **Step 3: Implement `scripts/materialize.mjs`** as specified above, and replace the hardcoded values in `app/index.html` with `__PENDO_API_KEY__` / `__PENDO_CDN_HOST__`.

- [ ] **Step 4: Run tests to verify they pass** — `node --test scripts/materialize.test.mjs` → PASS. Then run `node scripts/materialize.mjs` against the real repo: `apps/dev/` is written, `scrum-ionchef` skipped until its key is filled.

- [ ] **Step 5: Verify the generated dev folder is a real app** — `cd apps/dev && npm ci && npm run build` → build passes; `index.html` in `dist/` contains the dev key and `cdn.pendo-dev.pendo-dev.com`.

- [ ] **Step 6: Commit** — `git add envs.json scripts app/index.html apps/dev && git commit -m "Add env registry and materialize script"`

---

### Task 4: Gating spike — fan-out via `@pendo/web-sdk` multi-initialize

**Files:**
- Create (throwaway, kept as evidence): `scripts/spike-fanout.mjs`; `docs/spikes/2026-12-22-fanout.md` (results)

**Interfaces:**
- Consumes: `envs.json` (dev + scrum-ionchef keys, both filled by the user before this task), `@pendo/web-sdk` from public npm.
- Produces: decision (fan-out works / fallback per-env bot runs) + the working `initialize()` option shape per env (`publicAppId`, `env`, `dataHost`, `contentHost`) recorded in the spike doc; these exact values go into `envs.json` (`region`, `dataHost`, `contentHost`) in Task 5.

- [ ] **Step 1: Build a minimal spike page** — temp copy of `apps/dev` as `apps/all`; remove the snippet from `index.html`; `npm i @pendo/web-sdk`; in `src/main.tsx` replace the global `pendo.initialize` call with: for each env in `envs.json`, `initialize({ publicAppId, env, dataHost, contentHost, visitor: { id: "spike-visitor-1" } })` (import from `@pendo/web-sdk`; confirm option names against the installed package's types and the Novus prompt partial `api/src/prompts/partials/pendo_websdk_module.ejs`). Keep a reference to each resolved agent.
- [ ] **Step 2: Verify beacons reach both envs** — `scripts/spike-fanout.mjs` starts `vite preview` on the built spike, opens it with Playwright (from `bot/node_modules`), waits 15 s, records every request whose pathname includes `/data/ptm.gif`, groups by hostname, prints `host: count`. Expected: one row per env's data host, each count > 0. Cross-check in both Pendo apps' live/raw event views (or Novus dev/ionchef UI) that visitor `spike-visitor-1` appears.
- [ ] **Step 3: Record the result** — write `docs/spikes/2026-12-22-fanout.md`: per-env `initialize()` options that produced beacons, dataHost/contentHost/region values, beacon counts, and PASS/FAIL. If FAIL: note the failure and the fallback decision (per-env bot runs; skip Task 5's `all` variant and point the bot at env deployments instead), then stop and report to the user.
- [ ] **Step 4: Commit** — spike doc + script (spike app copy not committed: `rm -rf apps/all`).

---

### Task 5: Fan-out router + `apps/all` generation

**Files:**
- Create: `app/src/lib/pendo-router.ts`, `app/src/lib/pendo-router.test.ts`, `app/vitest.config.ts`
- Modify: `app/package.json` (add `vitest` devDependency, `"test": "vitest run"`, `@pendo/web-sdk` dependency), `app/src/main.tsx` (use router when `__PENDO_FANOUT__` generated config present), `scripts/materialize.mjs` (+ `apps/all` variant), `scripts/materialize.test.mjs`

**Interfaces:**
- `app/src/lib/pendo-router.ts`:
  - `export interface PendoAgent { identify(o: PendoOptions): void; updateOptions(o: PendoOptions): void; clearSession(): void; track(name: string, props?: Record<string, unknown>): void; trackAgent(type: string, props: Record<string, unknown>, eventProps?: Record<string, unknown>): void; pageLoad(): void }`
  - `export function createPendoRouter(agents: PendoAgent[]): PendoSDK` — every method calls the same method on **every** agent in order; a throwing agent is caught and logged (`console.warn`) so the rest still receive the call; `initialize` is not forwarded (agents are already initialized at boot).
  - `export function registerGlobalPendo(router: PendoSDK): void` — assigns `globalThis.pendo = router`.
- Materialize `all` variant: `apps/all/` = `app/` with `index.html` snippet removed, `src/lib/pendo-envs.generated.ts` written as `export const PENDO_ENVS = [{ apiKey, env, dataHost, contentHost }, ...]` from `envs.json`, and `main.tsx` boot path that `await`s one `initialize()` per env (from `@pendo/web-sdk`), wraps resolved agents in `createPendoRouter`, calls `registerGlobalPendo`. Generated `apps/all` imports `@pendo/web-sdk` (in its `package.json`).

- [ ] **Step 1: Write failing router tests** (`pendo-router.test.ts`, vitest): `fans identify/updateOptions/track/trackAgent/clearSession/pageLoad to every agent` (two spy agents, each method called once on both); `a failing agent does not stop the others` (first agent throws on track; second still called); `registerGlobalPendo exposes the router on globalThis.pendo`.
- [ ] **Step 2: Run tests to verify they fail** — `cd app && npx vitest run src/lib/pendo-router.test.ts` → FAIL (module missing).
- [ ] **Step 3: Implement `pendo-router.ts`** per interface; wire `main.tsx`: if `window.__PENDO_FANOUT__` config module exists (generated only in `apps/all`; use a try/catch dynamic import or a generated flag file present only in `apps/all`), boot the fan-out path; otherwise keep the existing snippet `pendo.initialize({ visitor: { id: '' } })` path untouched.
- [ ] **Step 4: Run tests to verify they pass** — `cd app && npm test` → PASS; `npm run build` → PASS.
- [ ] **Step 5: Extend materialize for `apps/all` with a failing test first** — test: `materialize writes apps/all with PENDO_ENVS for every env and no snippet` (assert generated file lists both envs' keys, `index.html` has no `pendo.js`). Run (fail), implement, run (pass): `node --test scripts/materialize.test.mjs`.
- [ ] **Step 6: Verify generated all folder builds** — `node scripts/materialize.mjs && cd apps/all && npm ci && npm run build` → PASS.
- [ ] **Step 7: Commit** — `git add app scripts apps && git commit -m "Add multi-agent Pendo router and all-envs fan-out variant"`

---

### Task 6: Usage bot expects N agents and checks every env's beacons

**Files:**
- Modify: `bot/run.ts` (`PendoReading`, `readPendoState`, beacon counting, `formatBeaconLine`, `formatPendoBlock`), `bot/config.ts` (`PENDO_EXPECTED_HOSTS`), `bot/selftest.ts` (tests for the new pure functions)

**Interfaces:**
- `bot/config.ts`: `export const PENDO_EXPECTED_HOSTS: string[] = (process.env.BOT_PENDO_HOSTS || "pendo-dev.pendo-dev.com,pendo-ionchef.pendo-dev.com").split(",").map(s => s.trim()).filter(Boolean)`.
- `bot/run.ts`:
  - `PendoReading` `ready` variant gains `agents: number` (number of ready agents; readiness = every configured agent's `isReady()` true within `PENDO_READY_TIMEOUT_MS`, or the router exposing all ready).
  - `SessionPendo.beacons` becomes `beaconsByHost: Record<string, number>`.
  - `export function missingBeaconHosts(beaconsByHost: Record<string, number>, expected: string[]): string[]` — hosts in `expected` with no beacon (match by hostname containing the expected substring).
  - `formatBeaconLine` warns when `missingBeaconHosts(...).length > 0` and actions ran: `pendo: 0 beacons from <host> (data-quality warning: ...)`.

- [ ] **Step 1: Write failing selftest cases** (add to `bot/selftest.ts` in its existing assertion style): `missingBeaconHosts` returns the quiet host when only one of two got beacons; `formatBeaconLine` warns with the host name when one env is quiet; `isPendoBeacon` still matches a beacon to the ionchef host.
- [ ] **Step 2: Run to verify they fail** — `cd bot && npm run selftest` → FAIL on the new assertions.
- [ ] **Step 3: Implement** the config constant, per-host counting, readiness across agents, and formatting; update existing call sites in `bot/run.ts` (`readPendoState`, session summary).
- [ ] **Step 4: Run to verify pass** — `cd bot && npm run selftest && npm run typecheck` → PASS.
- [ ] **Step 5: Commit** — `git add bot && git commit -m "Usage bot: expect multiple Pendo agents and check beacons per env"`

---

### Task 7: Vercel deployment + Fireworks-backed assistant

**Files:**
- Modify: `app/api/chat.ts`, `app/api/_lib/guards.ts` (`resolveApiKey` reads `FIREWORKS_API_KEY`), `app/src/features/assistant/contract/model.ts` (`ASSISTANT_MODEL_ID` → Fireworks model id), `app/package.json` (swap `@ai-sdk/anthropic` for `@ai-sdk/openai-compatible` if the spike in Step 1 shows it's needed)
- Create: `docs/runbooks/vercel-setup.md`

**Interfaces:**
- `resolveApiKey(env: Record<string, string | undefined>): string | null` reads `FIREWORKS_API_KEY`.
- `api/chat.ts` builds its provider with Fireworks base URL `https://api.fireworks.ai/inference/v1` and `ASSISTANT_MODEL_ID`; error classification and tool contract unchanged.

- [ ] **Step 1: Verify the Fireworks endpoint + model id** — `nexus key export` → `curl -s https://api.fireworks.ai/inference/v1/chat/completions -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" -d '{"model":"<glm-5p3-flash id from nexus model list>","messages":[{"role":"user","content":"hi"}],"max_tokens":5}'` → a valid completion; record the exact model id string in the runbook.
- [ ] **Step 2: Implement the provider swap** and update `ASSISTANT_MODEL_ID`; run `cd app && npm run build` → PASS. Update `bot/selftest.ts` only if it asserts on the model id/env name; run `cd bot && npm run selftest && npm run typecheck` → PASS.
- [ ] **Step 3: User creates the Vercel project** (runbook: Root Directory `apps/all`, Deployment Protection off, env var `FIREWORKS_API_KEY`); agent then verifies: `curl -sI https://<deployment>/` → 200 without auth, and one assistant turn in the deployed app returns a streamed reply.
- [ ] **Step 4: Commit** — `git add app docs/runbooks && git commit -m "Serve assistant from Fireworks; add Vercel setup runbook"`

---

### Task 8: Usage-bot workflow at repo root + per-env onboarding runbook

**Files:**
- Create: `.github/workflows/usage-bot.yml` (from reference, `working-directory: bot`, unchanged schedule, `APP_URL` repo variable, `BOT_PENDO_HOSTS` repo variable optional), `docs/runbooks/novus-onboarding.md`
- Modify: `CLAUDE.md` (paths, bot-sync note about `app/` + generated `apps/`)

**Interfaces:**
- Runbook covers, per env: fill `envs.json` → `node scripts/materialize.mjs` → commit → connect repo in that env's Novus with app scope `apps/<env>/` → install that env's GitHub App on `daniel-pendo` → confirm self-overwrite no-op → verify data via the bot summary.

- [ ] **Step 1: Write the workflow + runbook**; set `gh variable set APP_URL --repo daniel-pendo/expensify --body "https://<apps/all deployment>"`.
- [ ] **Step 2: Verify a manual run** — `gh workflow run usage-bot.yml --repo daniel-pendo/expensify -f sessions=1` → run succeeds and the summary shows beacons from every expected host (or documents the missing env until it's connected).
- [ ] **Step 3: Commit** — `git add .github docs CLAUDE.md && git commit -m "Add usage-bot workflow and Novus onboarding runbook"`

---

## Self-review notes

- Spec coverage: folder-scoped onboarding (Tasks 1, 3, 8), rebrand to Tally (Task 2), fan-out spike + router (Tasks 4–5), bot per-env beacon check (Task 6), Vercel + Fireworks assistant (Task 7), usage-bot workflow (Task 8). Dev-bot (backlog, AI workflow, replication, review choreography, Novus-PR sync rule, machine-user secrets) is **Plan 2** and is intentionally absent here.
- Known unknowns from the spec that are tasks, not gaps: spike gating (Task 4), scrum region/host values (Task 4 → Task 5), Nexus key rotation (runbook note in Task 7), Fireworks provider (Task 7 Step 1).
