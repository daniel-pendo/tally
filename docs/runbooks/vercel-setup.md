# Vercel setup

**TL;DR:** check the Fireworks key and model with one curl, create the Vercel project on
`apps/all`, then run the two post-deploy checks.

## 1. Check the key and model

No live call has been made with this model id yet. Run this first, with the key in your shell
(never in a file in this repo, which is public):

```sh
curl -s https://api.fireworks.ai/inference/v1/chat/completions \
  -H "Authorization: Bearer $FIREWORKS_API_KEY" \
  -H "Content-Type: application/json" \
  -d '{"model":"accounts/fireworks/models/glm-5p3-flash","messages":[{"role":"user","content":"hi"}],"reasoning_effort":"low","max_tokens":200}'
```

| Response | Do |
|---|---|
| `choices[0].message.content` has text | Nothing. The default works. |
| Model not found | Retry with `"model":"glm-5p3-flash"` (the id `nexus model list` shows). If that works, set it as `ASSISTANT_MODEL_ID` in Vercel. |
| 401 or 403 | The key is wrong or is not accepted by `api.fireworks.ai`. Make a new one. |
| 400 naming `reasoning_effort` | Change `ASSISTANT_EFFORT` in `app/src/features/assistant/contract/model.ts`, then run `node scripts/materialize.mjs`. |

## 2. Create the Vercel project

Import `daniel-pendo/tally`, then set:

| Setting | Value |
|---|---|
| Root Directory | `apps/all` |
| Framework Preset | Vite |
| Node.js Version | 22.x |
| Deployment Protection (Vercel Authentication) | Off |

Environment variables, for **Production, Preview and Development**:

| Name | Value |
|---|---|
| `FIREWORKS_API_KEY` | your key (required) |
| `ASSISTANT_MODEL_ID` | only to override `accounts/fireworks/models/glm-5p3-flash` |

Redeploy after changing a variable. With `ASSISTANT_MODEL_ID` set, the `prompt` analytics event
still reports the default id; `agent_response` reports the model actually used.

## 3. Check the deployment

```sh
curl -sI https://<deployment>/
```

Expect `200` with no login. A `401` means Deployment Protection is still on.

Then open the app, send the assistant one message, and confirm the reply streams in.

| The assistant says | Cause |
|---|---|
| "The assistant isn't set up yet." | `FIREWORKS_API_KEY` is missing in that environment. |
| "The assistant could not answer. Try again." | Fireworks rejected the call, often a wrong model id. See the function logs for `api/chat`. |
| "The assistant has reached its usage limit." | Spend limit, or a 429 with no `retry-after` header (which can also be a plain rate limit). |
