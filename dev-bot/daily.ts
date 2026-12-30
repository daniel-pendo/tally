import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AUTHOR_EMAIL, AUTHOR_NAME, DONE_RETENTION_DAYS, EFFORT, LABELS, LIMITS, MODELS, REPO,
} from "./config.ts";
import { pickNext, validateBacklog, type BacklogIssue } from "./backlog/schema.ts";
import {
  CHECK_COMMANDS, isAllowedWrite, runAgent, type AgentChatReply, type AgentOptions, type AgentResult, type AgentUsage,
} from "./lib/agent.ts";
import { chatDetailed, costUsd, type ChatMessage, type Env } from "./lib/fireworks.ts";
import { makeGit, type Git } from "./lib/git.ts";
import { makeGithub, type GithubClient } from "./lib/github.ts";
import { dueForArchive, makeLinear, pickedCounts, type LinearClient, type LinearIssue } from "./lib/linear.ts";

const COMMAND_TIMEOUT_MS = 5 * 60_000;
const CHAT_TIMEOUT_MS = 120_000;
const REASON_CHARS = 500;
// Everything outside apps/all is left to the env sync PRs.
const GENERATED = "apps/all";

export interface DailyDeps {
  linear: LinearClient; github: GithubClient; git: Git;
  agent: (opts: AgentOptions) => Promise<AgentResult>;
  materialize: () => Promise<void>;
  issues: BacklogIssue[];
  root: string; now: () => Date;
  log: (event: string, fields: Record<string, unknown>) => void;
}
export interface DailyReport {
  picked: string[]; opened: number[]; canceled: string[];
  archived: number; failed: Array<{ id: string; reason: string }>;
  /** Tokens and estimated USD across every agent run in this invocation. */
  usage: AgentUsage;
}

export function branchName(issue: BacklogIssue): string {
  const slug = issue.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 40).replace(/-$/, "");
  return `dev-bot/${issue.id}-${slug}`;
}

export function commitMessage(issue: BacklogIssue, ticket: string): string {
  const prefix = issue.type === "feature" ? "feat" : "fix";
  return [
    `${prefix}(${issue.area}): ${issue.title}`,
    "",
    `Backlog: ${issue.id}`,
    `Ticket: ${ticket}`,
    "",
    "Co-Authored-By: Claude Code <noreply@anthropic.com>",
  ].join("\n");
}

function prBody(issue: BacklogIssue, ticket: string, summary: string): string {
  // The repo is public and this text is partly model output: an @name would notify a real account.
  const quiet = (text: string) => text.replace(/@(?=\w)/g, "@\u200b");
  return [
    quiet(issue.body),
    "",
    "## Changes",
    quiet(summary),
    "",
    `Backlog: ${issue.id}`,
    `Refs ${ticket}`,
    "",
    "## Test plan",
    ...CHECK_COMMANDS.map(({ cmd, cwd }) => `- [x] \`${cmd}\` in \`${cwd}\``),
    "",
    "🤖 Generated with [Claude Code](https://claude.com/claude-code)",
  ].join("\n");
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, REASON_CHARS);

/** Runs a housekeeping step that must not stop the day's work when it fails. */
async function attempt(deps: DailyDeps, what: string, step: () => Promise<unknown>): Promise<boolean> {
  try {
    await step();
    return true;
  } catch (error) {
    deps.log("error", { what, reason: message(error) });
    return false;
  }
}

function isOrphan(issue: LinearIssue, now: Date): boolean {
  return issue.state === "In Progress"
    && issue.labels.some((label) => label.toLowerCase() === LABELS.bot)
    && now.getTime() - Date.parse(issue.createdAt) > LIMITS.orphanHours * 3_600_000
    && !/^PR: #/m.test(issue.description);
}

async function ensureSetup({ linear, github }: DailyDeps) {
  const labelIds = {
    bot: await linear.ensureLabel(LABELS.bot),
    feature: await linear.ensureLabel(LABELS.feature),
    fix: await linear.ensureLabel(LABELS.fix),
  };
  const inProgress = await linear.ensureState("In Progress", "started");
  await linear.ensureState("In Review", "started");
  await linear.ensureState("Done", "completed");
  await github.ensureLabel(LABELS.bot);
  await github.ensureLabel(LABELS.canonical);
  return { labelIds, inProgress };
}

async function freeBranchName(git: Git, issue: BacklogIssue, now: Date): Promise<string> {
  const name = branchName(issue);
  for (const ref of [`refs/heads/${name}`, `refs/remotes/origin/${name}`]) {
    if (await git.revParse(ref).then(() => true, () => false)) return `${name}-${now.getTime()}`;
  }
  return name;
}

/** Commits the agent's work on the current branch, plus the regenerated apps/all. */
async function commitChange(deps: DailyDeps, commit: string): Promise<void> {
  const changed = await deps.git.changedFiles();
  const allowed = changed.filter(isAllowedWrite);
  if (!allowed.length) throw new Error("the agent changed nothing");
  // Restored first, so a tampered materialize script or app/index.html never takes effect.
  await deps.git.restore(changed.filter((path) => !isAllowedWrite(path)));
  await deps.materialize();
  await deps.git.commitPaths(commit, [...allowed, GENERATED]);
}

async function closeStrayPr(deps: DailyDeps, branch: string): Promise<void> {
  const open = await deps.github.listPrs({ state: "open" });
  for (const pr of open.filter((p) => p.head === branch)) await deps.github.closePr(pr.number);
}

export async function runDaily(deps: DailyDeps, { dryRun }: { dryRun: boolean }): Promise<DailyReport> {
  const { linear, github, git, log } = deps;
  const report: DailyReport = { picked: [], opened: [], canceled: [], archived: 0, failed: [], usage: { promptTokens: 0, completionTokens: 0, costUsd: 0 } };
  // The run discards uncommitted changes between issues, which must never be someone's work.
  if (!dryRun && (await git.changedFiles()).length) throw new Error("working tree is not clean");

  const existing = await linear.issues(true);
  const setup = dryRun ? undefined : await ensureSetup(deps);

  if (!dryRun) {
    const unarchived = await linear.issues(false);
    for (const orphan of unarchived.filter((issue) => isOrphan(issue, deps.now()))) {
      if (await attempt(deps, `cancel ${orphan.identifier}`, () => linear.setState(orphan.id, "Canceled"))) {
        report.canceled.push(orphan.identifier);
      }
    }
    for (const done of dueForArchive(unarchived, deps.now(), DONE_RETENTION_DAYS)) {
      if (await attempt(deps, `archive ${done.identifier}`, () => linear.archive(done.id))) report.archived++;
    }
  }

  const { feature, fixes } = pickNext(deps.issues, pickedCounts(existing, LABELS));
  const picked = [feature, ...fixes];
  report.picked = picked.map((issue) => issue.id);
  log("picked", { ids: report.picked, dryRun });
  if (!setup) return report;

  let previous = "main";
  const fail = (issue: BacklogIssue, reason: string) => {
    report.failed.push({ id: issue.id, reason });
    log("issue-failed", { id: issue.id, reason });
  };

  for (const issue of picked) {
    const description = `${issue.body}\n\nBacklog: ${issue.id}`;
    let ticket: LinearIssue;
    try {
      ticket = await linear.createIssue({
        title: issue.title,
        description,
        labelIds: [setup.labelIds.bot, setup.labelIds[issue.type]],
        stateId: setup.inProgress,
      });
    } catch (error) {
      // Picking counts tickets, so going on would skip this issue for good.
      fail(issue, message(error));
      break;
    }

    let branch: string | undefined;
    let number: number;
    try {
      const name = await freeBranchName(git, issue, deps.now());
      await git.checkoutNewBranch(name, previous);
      branch = name;
      const result = await deps.agent({
        issue, mode: "implement",
        maxTurns: issue.type === "feature" ? LIMITS.featureTurns : LIMITS.fixTurns,
        maxMinutes: LIMITS.issueMinutes,
        requireBotCoverage: issue.type === "feature",
      });
      if (result.usage) {
        const { usage } = report;
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        usage.costUsd = usage.costUsd === null || result.usage.costUsd === null ? null : usage.costUsd + result.usage.costUsd;
        log("usage", { id: issue.id, turns: result.turns, ...result.usage });
      }
      if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
      const commit = commitMessage(issue, ticket.identifier);
      await commitChange(deps, commit);
      await git.push(branch);
      number = (await github.createPr({
        head: branch, base: previous,
        title: commit.split("\n")[0],
        body: prBody(issue, ticket.identifier, result.summary),
        labels: [LABELS.bot, LABELS.canonical],
      })).number;
    } catch (error) {
      const reason = message(error);
      fail(issue, reason);
      // createPr can fail after the PR exists (adding labels), leaving one nothing would pick up.
      if (branch) await attempt(deps, `close PR for ${branch}`, () => closeStrayPr(deps, branch!));
      await attempt(deps, `cancel ${ticket.identifier}`, async () => {
        await linear.setState(ticket.id, "Canceled");
        await linear.comment(ticket.id, `Canceled: ${reason}`);
      });
      await git.discard();
      await git.checkout("main");
      continue;
    }

    // The PR exists from here on, so a Linear error no longer cancels anything.
    report.opened.push(number);
    previous = branch;
    log("opened", { id: issue.id, pr: number, ticket: ticket.identifier });
    // The orphan check reads this line, so it is written on its own, whatever the state change does.
    await attempt(deps, `PR line ${ticket.identifier}`, () => linear.updateDescription(ticket.id, `${description}\nPR: #${number}`));
    await attempt(deps, `review state ${ticket.identifier}`, () => linear.setState(ticket.id, "In Review"));
    await attempt(deps, `PR comment ${ticket.identifier}`, () => linear.comment(ticket.id, `PR: #${number}`));
    await git.discard();
  }

  return report;
}

/** The environment for commands that execute model-written code: no tokens, no API keys. */
export function childEnv(env: Env): Env {
  const secret = /token|auth|key|secret|password/i;
  return Object.fromEntries(Object.entries(env).filter(
    ([name]) => name === "PATH" || name === "HOME" || (/^npm_/i.test(name) && !secret.test(name)),
  ));
}

export function makeRun(timeoutMs: number, env: Env = process.env) {
  return (command: string, cwd: string): Promise<{ code: number; output: string }> =>
    new Promise((done) => {
      // Its own process group, so a timeout also stops whatever the command spawned.
      const child = spawn("/bin/sh", ["-c", command], {
        cwd, env: childEnv(env), detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      let timedOut = false;
      const collect = (chunk: string) => { output = (output + chunk).slice(-LIMITS.readChars); };
      child.stdout.setEncoding("utf8").on("data", collect);
      child.stderr.setEncoding("utf8").on("data", collect);
      const killGroup = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // The group has already exited.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
      }, timeoutMs);
      const finish = (code: number) => {
        clearTimeout(timer);
        done({ code, output: timedOut ? `${output}\ncommand timed out after ${timeoutMs} ms` : output });
      };
      child.on("error", (error) => { collect(error.message); finish(127); });
      child.on("exit", killGroup);
      child.on("close", (code) => finish(timedOut ? 124 : (code ?? 1)));
    });
}

/** A Fireworks error or a timeout rejects, which fails only the issue being worked on. */
export function makeChat(
  apiKey: string, type: BacklogIssue["type"], timeoutMs = CHAT_TIMEOUT_MS, fetchImpl: typeof fetch = fetch,
) {
  // The signal covers reading the body too.
  const timed: typeof fetch = (url, init) => fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const model = MODELS[type];
  return async (messages: ChatMessage[]): Promise<AgentChatReply> => {
    const reply = await chatDetailed(
      apiKey, { model, effort: EFFORT[type], maxTokens: LIMITS.maxTokens, messages, json: true }, timed,
    );
    const usage = reply.usage;
    return {
      content: reply.content,
      finishReason: reply.finishReason,
      ...(usage && {
        usage: {
          promptTokens: usage.promptTokens,
          completionTokens: usage.completionTokens,
          costUsd: costUsd(model, usage),
        },
      }),
    };
  };
}

export function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run") || process.env.DEV_BOT_DRY_RUN === "true";
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // A dry run only reads Linear, so it needs no other key.
  const token = dryRun ? (process.env.BOT_AUTHOR_TOKEN ?? "") : requireEnv("BOT_AUTHOR_TOKEN");
  const apiKey = dryRun ? "" : requireEnv("FIREWORKS_API_KEY");
  const run = makeRun(COMMAND_TIMEOUT_MS);
  const backlog = JSON.parse(readFileSync(resolve(root, "dev-bot/backlog/issues.json"), "utf8"));

  const report = await runDaily({
    linear: makeLinear(requireEnv("LINEAR_API_KEY")),
    github: makeGithub(token),
    git: makeGit(root, { name: AUTHOR_NAME, email: AUTHOR_EMAIL }, `https://x-access-token:${token}@github.com/${REPO}.git`),
    agent: (opts) => {
      const type = opts.issue.id.startsWith("feat-") ? "feature" : "fix";
      return runAgent({ root, chat: makeChat(apiKey, type), run }, opts);
    },
    materialize: async () => {
      await promisify(execFile)("node", ["scripts/materialize.mjs"], { cwd: root, env: childEnv(process.env) });
    },
    issues: validateBacklog(backlog),
    root,
    now: () => new Date(),
    // stderr, so that stdout holds only the report.
    log: (event, fields) => console.error(JSON.stringify({ event, ...fields })),
  }, { dryRun });

  console.log(JSON.stringify(report));
  if (report.failed.length && !report.opened.length) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
