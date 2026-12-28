// One-shot backlog generator: tsx backlog/generate.ts --out backlog/issues.json [--count 1000]
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { EFFORT, LIMITS, MODELS } from "../config.ts";
import { chat } from "../lib/fireworks.ts";
import { validateBacklog, type BacklogIssue } from "./schema.ts";

const BATCH = 25;
const AREAS = [
  "transactions", "budgets", "insights", "goals", "settings",
  "assistant", "quick-add", "workspace", "auth", "dashboard",
];
const COVERAGE = "Usage-bot coverage:";

function prompt(features: number, fixes: number, taken: string[]): string {
  return `You write the backlog for Tally, a React expense tracker that keeps its data in the browser (IndexedDB, no server).

Write exactly ${features} feature issues and ${fixes} fix issues. Each must be small enough for one pull request.

Reply with a JSON array and nothing else. Each element:
{"id": "feat-0001" or "fix-0001" (unique in this reply, prefix matching type), "type": "feature" or "fix", "area": one of ${AREAS.join(", ")}, "title": string, "body": string holding the problem and the acceptance notes, "size": "S", "M" or "L"}

Spread the issues across the areas. Constraints on every issue:
- UI changes are additive only.
- Never rename or remove existing visible text or accessible roles: a Playwright usage bot finds elements by them.
- No new dependencies and no package.json changes.
- App code changes stay under app/src/. The only other files an issue may touch are bot/ and docs/ui-map.md.
- A fix that changes a selector or visible text must say to update the bot's selectors to match.
- Every feature body ends with a line starting "${COVERAGE}" saying which action or step to add to bot/ so it drives the new UI, and to record it in docs/ui-map.md.
${taken.length ? `\nTitles already taken, do not repeat them:\n${taken.join("\n")}` : ""}`;
}

async function generateBatch(apiKey: string, features: number, fixes: number, taken: string[]): Promise<BacklogIssue[]> {
  const reply = await chat(apiKey, {
    model: MODELS.feature,
    effort: EFFORT.feature,
    maxTokens: LIMITS.maxTokens,
    messages: [{ role: "user", content: prompt(features, fixes, taken) }],
  });
  // Models wrap JSON in fences or prose; keep the outermost array.
  const batch = validateBacklog(JSON.parse(reply.slice(reply.indexOf("["), reply.lastIndexOf("]") + 1)));
  const uncovered = batch.find((i) => i.type === "feature" && !i.body.includes(COVERAGE));
  if (uncovered) throw new Error(`backlog issue ${uncovered.id}: body has no "${COVERAGE}" note`);
  return batch;
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { out: { type: "string" }, count: { type: "string", default: "1000" } } });
  const count = Number(values.count);
  if (!values.out || !Number.isInteger(count) || count < 1) {
    throw new Error("usage: tsx backlog/generate.ts --out <file> [--count 1000]");
  }
  const apiKey = process.env.FIREWORKS_API_KEY;
  if (!apiKey) throw new Error("FIREWORKS_API_KEY is not set");

  const titles = new Set<string>();
  const issues: BacklogIssue[] = [];
  const next = { feature: 0, fix: 0 };
  for (let done = 0; done < count; done += BATCH) {
    const size = Math.min(BATCH, count - done);
    // A quarter features, rounded over the running total so the 1:3 ratio holds across batches.
    const features = Math.round((done + size) / 4) - Math.round(done / 4);
    const run = () => generateBatch(apiKey, features, size - features, issues.slice(-200).map((i) => i.title));
    const batch = await run().catch((error: unknown) => {
      console.warn(`batch at ${done} failed, retrying once: ${error}`);
      return run();
    });
    for (const issue of batch) {
      const key = issue.title.trim().toLowerCase();
      if (titles.has(key)) continue;
      titles.add(key);
      const prefix = issue.type === "feature" ? "feat" : "fix";
      const number = String(++next[issue.type]).padStart(4, "0");
      issues.push({ ...issue, id: `${prefix}-${number}` });
    }
    console.log(`${Math.min(done + BATCH, count)}/${count} requested, ${issues.length} kept`);
  }

  writeFileSync(values.out, `${JSON.stringify(validateBacklog(issues), null, 2)}\n`);
  console.log(`wrote ${next.feature} features and ${next.fix} fixes to ${values.out}`);
}

await main();
