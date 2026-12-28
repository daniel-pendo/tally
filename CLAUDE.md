# Tally

A React expense tracker under `app/`, plus a Playwright bot under `bot/` that
drives the deployed app to generate realistic Pendo analytics data.

## Paths

| Path | What it is |
|---|---|
| `app/` | The canonical app. Make app changes here. Its Pendo key and host are placeholders. |
| `apps/<env>/`, `apps/all/` | **Generated** from `app/` + `envs.json`. Never hand-edit; run `node scripts/materialize.mjs` and commit the result. |
| `scripts/fanout/` | Source of the `apps/all/`-only Pendo boot |
| `bot/` | Usage bot, run by `.github/workflows/usage-bot.yml` |
| `dev-bot/` | AI dev bot: backlog → canonical PR → env sync PRs → reviews/merge, plus port-back. See `docs/runbooks/dev-bot.md` |
| `docs/runbooks/` | Vercel setup, per-env Novus onboarding and dev-bot operations |

A change merged straight into `apps/<env>/` (a Novus PR) is lost at the next materialize unless it
is ported to `app/` first: see `docs/runbooks/novus-onboarding.md`.

## After changing the app, check the bot

The bot finds elements by their visible text and accessible roles, so **almost
every app change breaks it silently** — the first sign is a failed run hours
later, or a run that passes while quietly exercising less of the app than it
used to.

The compile-time links are deliberate and narrow: `bot/selftest.ts` imports
`../app/src/lib/analytics`, and `bot/actions.ts` imports
`../app/src/features/assistant/contract/errors` for the assistant's exact alert
copy. `bot/tsconfig.json` maps `@/*` to `../app/src/*`, so the bot's TypeScript
program includes those files plus `app/src/types/index.ts` and
`app/src/global.d.ts`. An app type change can therefore fail
`cd bot && npm run typecheck` — that is the intended early warning, not a
surprise. It does not extend to runtime: the selftest calls only the pure
`buildIdentifyOptions` and the bot calls only `errorCopy`. `errors.ts` has zero
imports and must keep it that way, so the bot runs with no `app/node_modules`.

Two things those links bring with them. App source is typechecked there under the
bot's compiler options, which differ from `app/tsconfig.app.json` (no DOM lib, no
`verbatimModuleSyntax`, no `noUnusedLocals`). And `Blob` — from `Attachment` in
`app/src/types/index.ts` — resolves today only because `@types/node` declares it
globally; if a future app type pulls in a real DOM type, add
`"lib": ["ES2022", "DOM"]` to `bot/tsconfig.json`.

So: after any change under `app/src/`, check whether `bot/` has fallen behind,
and update the bot and `docs/ui-map.md` to match. Then run
`node scripts/materialize.mjs`: the bot drives the deployed `apps/all/`, not
`app/`, so a change that is not regenerated never reaches it.

This applies to new features too, not only to changed selectors. A feature the
bot never touches shows up as a dead feature in the analytics.

## Things that are easy to get wrong

- **The Pendo account is the workspace.** There is no account entity and no
  `accounts` store. Every member of one of the bot's 12 `ACCOUNTS` derives a
  workspace row whose `id`, `name`, `currency`, `locale` and `createdAt` are
  identical — those five are exactly the account block, and that agreement is
  the only reason 40 visitors group into 12 accounts. The row is not identical
  beyond them: `userId` is the member's own. `bot/selftest.ts` enforces those
  five fields and nothing wider. The bot's workspace rename is derived from the
  account for the same reason — one member renaming rewrites the shared account
  for all of them. See `docs/ui-map.md` §11.
- **`app/src/lib/analytics.ts` owns the Pendo payload.** Do not hand-roll an
  identify literal at a call site.
- **The bot's only test runner is `bot/selftest.ts`**, `assert`-based, run with
  `cd bot && npm run selftest`.
