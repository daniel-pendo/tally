# Tally

Tally is an expense tracker that generates Pendo/Novus test data, bootstrapped from
[anirudha-pendo/expense-tracker-data-gen](https://github.com/anirudha-pendo/expense-tracker-data-gen).

| Path | What it is |
|---|---|
| `app/` | The canonical React + Vite app |
| `bot/` | Playwright usage bot that drives the app ([bot/README.md](bot/README.md)) |
| `docs/reference/` | Notes carried over from the reference app |

Design: [docs/superpowers/specs/2026-12-22-expensify-novus-test-data-design.md](docs/superpowers/specs/2026-12-22-expensify-novus-test-data-design.md)

## Run it

Node 22 (`.nvmrc`), npm.

```bash
cd app && npm ci && npm run dev          # http://localhost:5173
cd bot && npm ci && npm run selftest && npm run typecheck
```
