const env = (name: string, fallback: string): string => process.env[name]?.trim() || fallback;

export const REPO = "daniel-pendo/tally";
export const FIREWORKS_BASE_URL = "https://api.fireworks.ai/inference/v1";
export const LINEAR_API_URL = "https://api.linear.app/graphql";
export const LINEAR_TEAM_KEY = "TAL";
// Confirm at setup (runbook): `gh api user -H "Authorization: token $BOT_AUTHOR_TOKEN" --jq .login`
export const AUTHOR_LOGIN = env("DEV_BOT_AUTHOR_LOGIN", "dev-a");
export const AUTHOR_NAME = env("DEV_BOT_AUTHOR_NAME", "dev-a");
export const AUTHOR_EMAIL = env("DEV_BOT_AUTHOR_EMAIL", "daniel.nadar+tally-dev-a@pendo.io");
export const REVIEWER_LOGINS = ["review-a"]; // review-b appended by the caller when BOT_REVIEWER_B_TOKEN is set
export const LABELS = {
  bot: "dev-bot", feature: "feature", fix: "fix", canonical: "canonical",
  portback: "port-back", backlog: "backlog",
} as const;
export const MODELS = {
  feature: env("DEV_BOT_MODEL_FEATURE", "accounts/fireworks/models/glm-5p3"),
  fix: env("DEV_BOT_MODEL_FIX", "accounts/fireworks/models/glm-5p3-flash"),
} as const;
export const EFFORT = { feature: "medium", fix: "low" } as const;
export const LIMITS = {
  featureTurns: 40, fixTurns: 20, fixupTurns: 12, issueMinutes: 10,
  fixupAttempts: 2, orphanHours: 2, maxTokens: 16384, readChars: 40_000, outputChars: 4_000,
} as const;
export const DELAYS = {
  comment: [15, 90], requestChanges: [30, 120], approve: [15, 60],
  replication: [15, 60], merge: [0, 15],
} as const satisfies Record<string, [number, number]>;
export const DONE_RETENTION_DAYS = 7;
// ISO timestamp of go-live. Novus PRs merged before it were ported to app/ by hand and have no
// port-back PR; empty means every merged Novus PR is checked.
export const PORTBACK_SINCE = env("DEV_BOT_PORTBACK_SINCE", "");
