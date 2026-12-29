# Novus onboarding, per env

**TL;DR:** finish the one-time setup, then for each env: connect the repo with the app scoped to
`apps/<env>/`, let Novus install its snippet on the first connect (or skip that PR by putting the
key in `envs.json` first), port the key into `envs.json`, and check that the bot reports beacons
for its host.

Two rules:

- Never connect `apps/all/` to a Novus env. It holds every env's key.
- The pre-flight "Existing Novus installation detected" dialog is expected on every connect: that
  check scans the whole repository, not the app's folder, so it finds the Pendo calls in `app/`
  and in every other env folder. Clicking **Replace & continue** there is safe — it only confirms.
  The install step itself is scoped to `apps/<env>/`, and that is where a wrong scope would show.

## One-time setup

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
| `scrum-mango` | `apps/scrum-mango/` | `novus-by-pendo-mango` | `pendo-mango.pendo-dev.com` |

`envs.json` ships with every env's `apiKey` as `<set-me>`, and an unset env is generated as a
keyless `apps/<env>/` — the folder exists, with no Pendo snippet. So the first connect is a normal
Novus install.

### 1. Connect in Novus

1. In that env's Novus, connect `daniel-pendo/tally` with the app scoped to `apps/<env>/`.
2. Install that env's GitHub App on the `daniel-pendo` account, limited to this repo.

Expect the pre-flight "Existing Novus installation detected" dialog — the whole-repo check sees
Pendo code in `app/` and the other env folders. Click **Replace & continue**. The setup scan itself
sees only `apps/<env>/` and finds no install, so Novus opens an install PR that adds the snippet
with that env's key to `apps/<env>/index.html`. Check the PR touches only `apps/<env>/`, then merge
it with **merge** or **squash**, not rebase-and-merge (see
[Porting](#porting-a-novus-pr-back-to-app)).

If you already have the env's key and agent id (both exist in the env's Pendo app at sign-in),
skip that PR: fill `envs.json` and run [§2](#2-port-the-key-into-envsjson) **before** connecting.
The scan then finds the env's own key and Novus shows "Novus is already installed" with no PR.

### 2. Port the key into `envs.json`

From the merged install PR's `apps/<env>/index.html` copy `apiKey` and `cdnHost`; from the env's
Pendo app copy its `agentId`. Fill the env's entry in `envs.json`: `apiKey`, `cdnHost`, `region`,
`dataHost` / `contentHost` if the env needs them (empty means the default), and `agentId`. Pendo
install keys are public; commit no other kind of key. An empty `agentId` sends none, and Pendo
drops the assistant's agent events.

```sh
node scripts/materialize.mjs
node --test scripts/materialize.test.mjs
git add envs.json apps
git commit -m "Register <env> key"
git push
```

`app/index.html` carries the same snippet Novus installs, byte for byte, so regenerating leaves the
merged `apps/<env>/index.html` unchanged. The push redeploys `apps/all`, which now sends to the new
env too. Then update the bot's expected hosts, comma-separated. List only the envs that have a real
key in `envs.json`; this is the `dev`-only value:

```sh
gh variable set BOT_PENDO_HOSTS --repo daniel-pendo/tally \
  --body "pendo-dev.pendo-dev.com"
```

Append each further configured env's host, comma-separated — today that is
`,pendo-ionchef.pendo-dev.com` and, once `scrum-mango` has its key,
`,pendo-mango.pendo-dev.com`. The default in `bot/config.ts`
(`PENDO_EXPECTED_HOSTS`) carries the same list for local runs.

### 3. Confirm the self-overwrite no-op

From here on the setup scan sees only `apps/<env>/`, and it finds the SDK already installed with
this env's own key.

| Novus shows | Do |
|---|---|
| The pre-flight overwrite dialog | Expected on every connect; click Replace & continue. |
| No install PR | Nothing. This is the expected result on any re-run. |
| An install PR editing `apps/<env>/index.html` when it already holds this env's key | Stop and do not merge. Check the app scope. |
| An install PR editing anything outside `apps/<env>/` | Stop and do not merge. The app scope is wrong. |
| A track-events PR | It is key-free and safe to merge. Then port it back, below. |

### 4. Confirm data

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

If the PR touched the Pendo snippet in `index.html`, do not port it: `app/` keeps placeholders
there. Copy its key and host into `envs.json` instead (§2).
