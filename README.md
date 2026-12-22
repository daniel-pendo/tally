# Tally

Tally is an expense tracker that generates Pendo/Novus test data, bootstrapped from
[anirudha-pendo/expense-tracker-data-gen](https://github.com/anirudha-pendo/expense-tracker-data-gen).

| Path | What it is |
|---|---|
| `app/` | The canonical React + Vite app |
| `apps/<env>/`, `apps/all/` | Generated from `app/` + `envs.json`; never hand-edited |
| `bot/` | Playwright usage bot that drives the app ([bot/README.md](bot/README.md)) |
| `docs/reference/` | Notes carried over from the reference app |
| `docs/runbooks/` | [Vercel setup](docs/runbooks/vercel-setup.md), [Novus onboarding](docs/runbooks/novus-onboarding.md) |

Design: [docs/superpowers/specs/2026-12-22-expensify-novus-test-data-design.md](docs/superpowers/specs/2026-12-22-expensify-novus-test-data-design.md)

## Run it

Node 22 (`.nvmrc`), npm.

```bash
node scripts/materialize.mjs
(cd apps/dev && npm ci && npm run dev)     # http://localhost:5173, reports to dev Pendo
(cd bot && npm ci && npm run selftest && npm run typecheck)
```

`app/` holds Pendo placeholders, so running it directly loads no Pendo.
