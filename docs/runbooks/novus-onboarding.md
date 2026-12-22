# Novus onboarding, per env

**TL;DR:** finish the one-time setup, then for each env: register its key, connect the repo with
the app scoped to `apps/<env>/`, and check that the bot reports beacons for its host.

Two rules:

- Never connect `apps/all/` to a Novus env. It holds every env's key.
- Never click "confirm overwrite" in Novus. A correctly scoped env never needs it.

## One-time setup

**The `dev` key in `envs.json` (`5b81f2bb-e7bb-4070-8618-ac0dc1d8c185`) is the reference app's,
not yours.** Unless you mean to share that app, replace it with your own dev Pendo app key, and set
the `dev` `agentId` from that same app ([Register the key](#1-register-the-key), then
[generate and push](#2-generate-commit-push)) before you set `APP_URL` or connect `dev`.

1. Check the Fireworks key and create the Vercel project: [vercel-setup.md](vercel-setup.md).
   `FIREWORKS_API_KEY` goes in Vercel only. The usage bot workflow needs no token.
2. Point the bot at the deployment:

   ```sh
   gh variable set APP_URL --repo daniel-pendo/tally --body "https://<apps/all deployment>"
   # Only while dev is the sole configured env:
   gh variable set BOT_PENDO_HOSTS --repo daniel-pendo/tally --body "pendo-dev.pendo-dev.com"
   ```

   Scheduled runs are skipped until `APP_URL` is set.
3. Run it once: `gh workflow run usage-bot.yml --repo daniel-pendo/tally -f sessions=1`.

## Per env

| Env | Folder | GitHub App | Beacon host |
|---|---|---|---|
| `dev` | `apps/dev/` | `novus-by-pendo-dev` | `pendo-dev.pendo-dev.com` |
| `scrum-ionchef` | `apps/scrum-ionchef/` | `novus-by-pendo-ionchef` | `pendo-ionchef.pendo-dev.com` |

### 1. Register the key

Sign in to that env's Novus and create or pick the subscription and Pendo app. The app key exists
at sign-in, before any repo is connected.

Fill the env's entry in `envs.json`: `apiKey`, `cdnHost`, `region`, and `dataHost` / `contentHost`
if the env needs them (empty means the default). Pendo install keys are public; commit no other
kind of key. `dev` is filled in with the reference app's key, so replace it too.

In that env's Pendo app, create or copy the agent id and put it in the env's `agentId` in
`envs.json`. Pendo drops the assistant's events when the id belongs to another app. An empty
`agentId` sends the reference app's id, from `app/src/lib/analytics.ts`.

### 2. Generate, commit, push

```sh
node scripts/materialize.mjs
node --test scripts/materialize.test.mjs
git add envs.json apps
git commit -m "Add <env> env"
git push
```

The push redeploys `apps/all`, which now sends to the new env too. Then update the bot's expected
hosts, comma-separated. List only the envs that have a real key in `envs.json`; this is the
`dev`-only value:

```sh
gh variable set BOT_PENDO_HOSTS --repo daniel-pendo/tally \
  --body "pendo-dev.pendo-dev.com"
```

Once `scrum-ionchef` is configured too, append `,pendo-ionchef.pendo-dev.com`.

### 3. Connect in Novus

1. In that env's Novus, connect `daniel-pendo/tally` with the app scoped to `apps/<env>/`.
2. Install that env's GitHub App on the `daniel-pendo` account, limited to this repo.

### 4. Confirm the self-overwrite no-op

The setup scan sees only `apps/<env>/`, so it finds the SDK already installed with this env's own
key.

| Novus shows | Do |
|---|---|
| No install PR | Nothing. This is the expected result. |
| An install PR or an overwrite prompt | Stop, do not confirm. Check the app scope, and that `apps/<env>/index.html` holds this env's key. |
| A track-events PR | It is key-free and safe to merge. Then port it back, below. |

### 5. Confirm data

Run the bot (`gh workflow run usage-bot.yml --repo daniel-pendo/tally -f sessions=1`) and read the
summary at the end of the "Run usage bot" log:

```
pendo by host     <host> <count>, <host> <count>
```

Every configured env's host must appear with a count above 0. A missing host also logs a
data-quality warning. The run still passes, so a green check alone proves nothing.

## Porting a Novus PR back to `app/`

Do this **before the next `node scripts/materialize.mjs`**, which deletes and rewrites every
`apps/<env>/` and would silently drop the merged change.

Merge Novus PRs with **merge** or **squash**, not rebase-and-merge: the diff below takes
`<merge-sha>^1`, which after a rebase merge covers only the PR's last commit.

```sh
git pull
git diff <merge-sha>^1 <merge-sha> --relative=apps/<env> | git apply --3way --directory=app
node scripts/materialize.mjs
(cd bot && npm run selftest && npm run typecheck)
git add app apps
git commit -m "Port <env> Novus PR back to app"
git push
```

If the PR touched the Pendo snippet in `index.html`, stop: `app/` keeps placeholders there.
