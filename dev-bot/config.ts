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
// GLM 5.3 Flash for both: the same $0.15/$0.50 per M as the fix model, ~9x cheaper than GLM 5.3
// ($1.40/$4.40). Point DEV_BOT_MODEL_FEATURE at a bigger model if features start failing checks.
export const MODELS = {
  feature: env("DEV_BOT_MODEL_FEATURE", "accounts/fireworks/models/glm-5p3-flash"),
  fix: env("DEV_BOT_MODEL_FIX", "accounts/fireworks/models/glm-5p3-flash"),
} as const;
export const EFFORT = { feature: "medium", fix: "low" } as const;
// USD per million tokens, standard tier, from https://fireworks.ai/pricing (2026-12-30).
// A model missing here still logs its token counts; costUsd is then null.
export const PRICES: Record<string, { input: number; output: number; cachedInput: number }> = {
  "accounts/fireworks/models/glm-5p3": { input: 1.40, output: 4.40, cachedInput: 0.26 },
  "accounts/fireworks/models/glm-5p3-flash": { input: 0.15, output: 0.50, cachedInput: 0.03 },
};
export const LIMITS = {
  featureTurns: 60, fixTurns: 50, fixupTurns: 12, issueMinutes: 10,
  // Consecutive replies that are not a valid op before the run gives up instead of burning turns.
  maxInvalidReplies: 3,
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
