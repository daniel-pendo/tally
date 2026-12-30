// One pass of the choreography. Nothing is stored between ticks: what is left to do is
// read from GitHub, Linear and main every time.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { childEnv, makeChat, makeRun, requireEnv } from "./daily.ts";
import {
  AUTHOR_EMAIL, AUTHOR_NAME, DELAYS, LABELS, LIMITS, PORTBACK_SINCE, REPO, REVIEWER_LOGINS,
} from "./config.ts";
import { isAllowedWrite, runAgent, type AgentOptions, type AgentResult } from "./lib/agent.ts";
import { APPROVE_POOL, COMMENT_POOL, pick, REQUEST_CHANGES_POOL } from "./lib/comments.ts";
import type { Env } from "./lib/fireworks.ts";
import { makeGit, type Git } from "./lib/git.ts";
import { isPortbackOf, makeGithub, type GithubClient, type PrInfo } from "./lib/github.ts";
import { makeLinear, type LinearClient, type LinearIssue } from "./lib/linear.ts";
import { isSynced, materializeFolder, materializeReverted, readFolder, writeFolder, type FileMap } from "./lib/replicate.ts";
import { delayMinutes, planReview, type PlannedAction, type PrSnapshot } from "./lib/schedule.ts";

export const CANONICAL_FIXUP_MESSAGE = "fix: address review feedback";
export const fixupMessage = (env: string): string => `fix(${env}): address review feedback`;
// The record of a check fixup that left no commit, so those attempts are bounded too.
const FAILED_FIX_COMMENT = "Automated fix attempt did not produce a change.";
const ATTRIBUTION = "Co-Authored-By: Claude Code <noreply@anthropic.com>";
const FOOTER = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const REASON_CHARS = 500;

export interface Reviewer { login: string; github: GithubClient; }
export interface TickDeps {
  linear: LinearClient;
  /** The author's client: branch pushes, PR create/update, comments, labels. */
  github: GithubClient;
  /** The first one also merges. */
  reviewers: Reviewer[];
  git: Git;
  agent: (opts: AgentOptions) => Promise<AgentResult>;
  /** apps/<env> generated from the checked-out app/; null when the fixup cannot be reverted. */
  materialize: (env: string, opts?: { reverseFixupSha?: string }) => Promise<FileMap | null>;
  readFolder: (env: string) => Promise<FileMap>;
  root: string; now: () => Date; envs: string[];
  /** ISO timestamp; merged Novus PRs older than this need no port-back PR. */
  portbackSince?: string;
  log: (event: string, fields: Record<string, unknown>) => void;
}
export interface TickReport { actions: string[]; errors: string[]; }

export function parsePrRefs(body: string): { canonical: number[]; fixup: string | null; ticket: string | null } {
  const list = /Canonical: #(\d+(?:, #\d+)*)/.exec(body)?.[1];
  const fixup = /Fixup: ([0-9a-f]{7,40}|none)/.exec(body)?.[1];
  return {
    canonical: list ? list.split(", #").map(Number) : [],
    fixup: fixup && fixup !== "none" ? fixup : null,
    ticket: /Refs (TAL-\d+)/.exec(body)?.[1] ?? null,
  };
}

export function reviewersFor(env: Env): Array<{ login: string; token: string }> {
  const list = [{ login: REVIEWER_LOGINS[0]!, token: env.BOT_REVIEWER_A_TOKEN?.trim() ?? "" }];
  const second = env.BOT_REVIEWER_B_TOKEN?.trim();
  if (second) list.push({ login: "review-b", token: second });
  return list;
}

const subject = (message: string): string => message.split("\n")[0]!;
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error)).slice(0, REASON_CHARS);
const byNumber = (a: PrInfo, b: PrInfo) => a.number - b.number;
const envOf = (pr: PrInfo): string | undefined => pr.labels.find((label) => label.startsWith("env:"))?.slice(4);
const unmergeable = (error: unknown) => /not mergeable|merge conflict/i.test(message(error));
/** Every canonical commit names its ticket, which survives the rebases that change its sha. */
const ticketOf = (commit: { message: string }): string | undefined => /^Ticket: (TAL-\d+)$/m.exec(commit.message)?.[1];
const EVENTS = { comment: "COMMENT", "request-changes": "REQUEST_CHANGES", approve: "APPROVE" } as const;
const POOLS = { comment: COMMENT_POOL, "request-changes": REQUEST_CHANGES_POOL, approve: APPROVE_POOL } as const;

export async function runTick(deps: TickDeps, { dryRun }: { dryRun: boolean }): Promise<TickReport> {
  const { github, git, linear, log, root, envs } = deps;
  const [merger] = deps.reviewers as [Reviewer, ...Reviewer[]];
  const logins = deps.reviewers.map((reviewer) => reviewer.login);
  const report: TickReport = { actions: [], errors: [] };
  const since = deps.portbackSince ? Date.parse(deps.portbackSince) : 0;
  // A typo would otherwise ignore every Novus PR, and syncs would undo their changes.
  if (Number.isNaN(since)) throw new Error(`DEV_BOT_PORTBACK_SINCE is not a timestamp: ${deps.portbackSince}`);
  // Canonical PRs closed during this tick, and the tickets of all that never merged.
  const closed = new Set<number>();
  const dropped = new Set<string>();

  async function act(action: string, fields: Record<string, unknown>, write: () => Promise<unknown>): Promise<void> {
    log("action", { action, dryRun, ...fields });
    if (!dryRun) await write();
    report.actions.push(action);
  }

  /** One failing PR or env must not stop the rest of the tick. */
  async function guard(what: string, step: () => Promise<unknown>): Promise<void> {
    try {
      await step();
    } catch (error) {
      report.errors.push(`${what}: ${message(error)}`);
      log("error", { what, reason: message(error) });
    }
  }

  // materialize and readFolder read the working tree, so it has to be the current main.
  async function refreshMain(): Promise<void> {
    if (dryRun) return;
    await git.fetch();
    await git.checkout("main");
    await git.mergeFast("origin/main");
  }

  async function onBranch<T>(branch: string, work: () => Promise<T>): Promise<T> {
    try {
      await git.checkout(branch);
      return await work();
    } finally {
      await git.discard();
      await git.checkout("main");
    }
  }

  async function snapshotOf(pr: PrInfo) {
    const [reviews, comments, commits] = await Promise.all(
      [github.reviews(pr.number), github.comments(pr.number), github.commits(pr.number)] as const,
    );
    const head = commits.at(-1)?.sha;
    const snapshot: PrSnapshot = {
      number: pr.number, createdAt: pr.createdAt, reviews, comments, commits,
      checksGreen: head ? await github.checksGreen(head) : false, hasPendingFixup: false,
    };
    return { snapshot, head };
  }

  /** GitHub runs no checks on a conflicted PR, so waiting for green would hold it forever. */
  const conflicted = async (pr: PrInfo): Promise<boolean> => (await github.getPr(pr.number)).mergeable === false;

  const approvedByAll = (snapshot: PrSnapshot): boolean =>
    logins.every((login) => snapshot.reviews.some((r) => r.login === login && r.state === "APPROVED"));

  async function review(pr: PrInfo, seed: string, action: PlannedAction): Promise<void> {
    const kind = action.kind as keyof typeof EVENTS;
    const reviewer = deps.reviewers.find((r) => r.login === action.reviewer) ?? merger;
    const body = pick(POOLS[kind], seed, `${kind}:${reviewer.login}`);
    await act(kind, { pr: pr.number, reviewer: reviewer.login }, () => reviewer.github.postReview(pr.number, EVENTS[kind], body));
  }

  async function ticketFor(identifier: string | null): Promise<LinearIssue | undefined> {
    if (!identifier) return undefined;
    return (await linear.issues(false)).find((issue) => issue.identifier === identifier);
  }

  /** Closes a canonical PR for good. Its descendants still carry its commit until they are restacked. */
  async function closeCanonical(pr: PrInfo, reason: string): Promise<void> {
    await act("close", { pr: pr.number, reason }, () => github.closePr(pr.number));
    closed.add(pr.number);
    const identifier = parsePrRefs(pr.body).ticket;
    if (identifier) dropped.add(identifier);
    // A Linear failure here must not leave the descendants unrestacked.
    await guard(`cancel ${identifier}`, async () => {
      const ticket = await ticketFor(identifier);
      if (!ticket) return;
      await act("ticket-canceled", { ticket: ticket.identifier }, async () => {
        await linear.setState(ticket.id, "Canceled");
        await linear.comment(ticket.id, `Canceled: PR #${pr.number} closed, ${reason}`);
      });
    });
  }

  const carriesDropped = (commit: { message: string }) => dropped.has(ticketOf(commit) ?? "");

  /** Moves a canonical branch onto main without any closed PR's commits; a conflict closes it too. */
  async function restackOne(pr: PrInfo): Promise<void> {
    let conflict = false;
    await act(`rebase:${pr.head}`, { pr: pr.number }, () => onBranch(pr.head, async () => {
      const stale = (await git.log(`main..${pr.head}`)).filter(carriesDropped);
      try {
        // Newest first, so the shas still to be dropped stay valid.
        for (const commit of stale.reverse()) await git.dropCommit(pr.head, commit.sha);
        await git.rebaseOnto(pr.head, "main");
      } catch (error) {
        conflict = true;
        throw error;
      }
      // Before the push, which is what triggers CI: it then runs against the new base.
      if (pr.base !== "main") await github.updateBase(pr.number, "main");
      await git.push(pr.head, { force: true });
    })).catch((error) => {
      if (!conflict) throw error;
    });
    if (conflict) await closeCanonical(pr, "it no longer rebases onto main");
  }

  /** In stack order, so a PR closed on the way is dropped from the ones above it. */
  async function restack(prs: PrInfo[]): Promise<void> {
    for (const pr of prs) {
      if (!closed.has(pr.number)) await guard(`restack #${pr.number}`, () => restackOne(pr));
    }
  }

  /** False when the agent produced nothing to commit; git push errors are thrown. */
  async function fixup(pr: PrInfo, comment: string): Promise<boolean> {
    return onBranch(pr.head, async () => {
      try {
        const id = /Backlog: (\S+)/.exec(pr.body)?.[1] ?? `pr-${pr.number}`;
        const result = await deps.agent({
          issue: { id, title: pr.title, body: pr.body }, mode: "fixup", reviewComment: comment,
          maxTurns: LIMITS.fixupTurns, maxMinutes: LIMITS.issueMinutes,
        });
        if (result.usage) log("usage", { pr: pr.number, mode: "fixup", turns: result.turns, ...result.usage });
        if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
        const changed = await git.changedFiles();
        const allowed = changed.filter(isAllowedWrite);
        if (!allowed.length) throw new Error("the agent changed nothing");
        // Restored first, so a tampered materialize script never takes effect.
        await git.restore(changed.filter((path) => !isAllowedWrite(path)));
        const all = await deps.materialize("all");
        if (!all) throw new Error("apps/all could not be generated");
        await writeFolder(join(root, "apps", "all"), all);
        const ticket = parsePrRefs(pr.body).ticket;
        const commit = [CANONICAL_FIXUP_MESSAGE, ...(ticket ? [`Ticket: ${ticket}`] : []), ATTRIBUTION].join("\n\n");
        await git.commitPaths(commit, [...allowed, "apps/all"]);
      } catch (error) {
        log("fixup-failed", { pr: pr.number, reason: message(error) });
        return false;
      }
      await git.push(pr.head);
      return true;
    });
  }

  async function canonicalPr(pr: PrInfo, others: PrInfo[], oldest: boolean): Promise<void> {
    // A conflict closes this PR, and then the ones stacked on it have to lose its commit.
    const restackThis = async () => {
      await restackOne(pr);
      if (closed.has(pr.number)) await restack(others);
    };
    if (await conflicted(pr)) return restackThis();

    const { snapshot, head } = await snapshotOf(pr);
    const seed = /Backlog: (\S+)/.exec(pr.body)?.[1] ?? String(pr.number);
    const next = planReview(seed, logins, snapshot, deps.now());
    const fixups = snapshot.commits.filter((c) => subject(c.message) === CANONICAL_FIXUP_MESSAGE).length;
    const approve = () => review(pr, seed, { kind: "approve", reviewer: merger.login });

    if (next?.kind === "fixup") {
      // One attempt: without a commit nothing would ever stop a retry, so approve instead.
      if (fixups >= LIMITS.fixupAttempts) return approve();
      const request = snapshot.reviews.filter((r) => r.login === merger.login && r.state === "CHANGES_REQUESTED").at(-1);
      if (dryRun || (await fixup(pr, request?.body ?? ""))) return act("fixup", { pr: pr.number }, async () => {});
      return approve();
    }
    if (next && next.kind !== "merge") return review(pr, seed, next);
    if (!oldest) return;

    if (next) {
      // Merging now would land in another branch, or bring a closed PR's change into main.
      if (pr.base !== "main" || snapshot.commits.some(carriesDropped)) return restackThis();
      try {
        await act("merge", { pr: pr.number }, () => merger.github.merge(pr.number));
      } catch (error) {
        if (!unmergeable(error)) throw error;
        return restackThis();
      }
      await refreshMain();
      return restack(others);
    }

    const failed = approvedByAll(snapshot) && head ? await github.failedChecks(head) : [];
    if (!failed.length) return;
    const attempts = fixups + snapshot.comments.filter((c) => c.body === FAILED_FIX_COMMENT).length;
    if (attempts >= LIMITS.fixupAttempts) {
      await closeCanonical(pr, "its required checks kept failing");
      return restack(others);
    }
    if (dryRun || (await fixup(pr, `The required CI checks failed:\n${failed.join("\n")}`))) {
      return act("fixup", { pr: pr.number }, async () => {});
    }
    await act("fixup-failed", { pr: pr.number }, () => github.postComment(pr.number, FAILED_FIX_COMMENT));
  }

  /**
   * The merged Novus PR whose change to apps/<env> has no finished port-back, if any: a sync now
   * would remove it. A port-back PR that was merged, or closed on purpose, releases the env.
   */
  async function awaitingPortback(env: string, finished: PrInfo[]): Promise<number | undefined> {
    // The paths port-back carries over; a PR touching only others never gets a port-back PR.
    const portable = new RegExp(`^apps/${env}/(src|api|public)/`);
    const waiting = finished.filter((pr) => pr.merged && pr.base === "main" && pr.head.startsWith("novus/")
      && !pr.head.startsWith("novus/install-") && !finished.some((other) => isPortbackOf(other, pr.number))
      && (pr.mergedAt ?? pr.createdAt).getTime() >= since);
    for (const pr of waiting) {
      if ((await github.files(pr.number)).some((file) => portable.test(file.path))) return pr.number;
    }
    return undefined;
  }

  async function openSync(env: string): Promise<void> {
    const next = await deps.materialize(env);
    if (!next) throw new Error(`apps/${env} could not be generated`);
    const current = await deps.readFolder(env);
    if (isSynced(current, next)) return;

    const label = `env:${env}`;
    const finished = (await github.listPrs({ state: "closed" })).sort(byNumber);
    const novus = await awaitingPortback(env, finished);
    if (novus !== undefined) {
      log("sync-blocked", { env, novus, reason: "waiting for its port-back" });
      return;
    }

    const merged = finished.filter((pr) => pr.merged);
    const ours = (kind: string) => merged.filter((pr) => pr.labels.includes(LABELS.bot) && pr.labels.includes(kind));
    const carried = Math.max(0, ...ours(label).flatMap((pr) => parsePrRefs(pr.body).canonical));
    const unsynced = ours(LABELS.canonical).filter((pr) => pr.number > carried);
    const newest = unsynced.at(-1);
    // Drift with no canonical change (a port-back, say) waits from the latest merge that was not a sync.
    const cause = newest ?? merged.filter((pr) => !envOf(pr))
      .sort((a, b) => (a.mergedAt?.getTime() ?? 0) - (b.mergedAt?.getTime() ?? 0)).at(-1);
    if (cause?.mergedAt) {
      const wait = delayMinutes(`${env}:${cause.number}`, "replication", DELAYS.replication) * 60_000;
      if (deps.now().getTime() < cause.mergedAt.getTime() + wait) return;
    }

    await act(`sync:${env}`, { env, canonical: newest?.number }, async () => {
      const fixupSha = newest
        ? (await github.commits(newest.number)).filter((c) => subject(c.message).startsWith(CANONICAL_FIXUP_MESSAGE)).at(-1)?.sha
        : undefined;
      const before = fixupSha ? await deps.materialize(env, { reverseFixupSha: fixupSha }) : null;
      // An empty commit fails, and a pre-fixup folder equal to the fixed one leaves commit B empty.
      const staged = before && !isSynced(before, next) && !isSynced(before, current) ? before : null;

      const source = newest ? `canonical #${newest.number}` : "main";
      const title = `chore(${env}): sync app/ from ${source}`;
      const ticket = newest ? parsePrRefs(newest.body).ticket : null;
      const body = [
        `Sync apps/${env}/ from ${newest ? "the merged change in app/" : "app/ on main"}.`,
        "",
        ...(ticket ? [`Refs ${ticket}`] : []),
        ...(unsynced.length ? [`Canonical: ${unsynced.map((pr) => `#${pr.number}`).join(", ")}`] : []),
        `Fixup: ${staged ? fixupSha : "none"}`,
        "",
        FOOTER,
      ].join("\n");

      let branch = `dev-bot/env-${env}-${newest?.number ?? "main"}-${deps.now().getTime()}`;
      try {
        await git.checkoutNewBranch(branch, "main");
      } catch {
        branch += "-2";
        await git.checkoutNewBranch(branch, "main");
      }
      try {
        await writeFolder(join(root, "apps", env), staged ?? next);
        await git.commitPaths(`${title}\n\n${ATTRIBUTION}`, [`apps/${env}`]);
        await git.push(branch);
        await github.ensureLabel(LABELS.bot);
        await github.ensureLabel(label);
        try {
          await github.createPr({ head: branch, base: "main", title, body, labels: [LABELS.bot, label] });
        } catch (error) {
          // createPr can fail after the PR exists (adding labels), leaving one nothing would find.
          const stray = (await github.listPrs({ state: "open" })).filter((pr) => pr.head === branch);
          for (const pr of stray) await github.closePr(pr.number);
          throw error;
        }
      } finally {
        await git.discard();
        await git.checkout("main");
      }
    });
  }

  async function envPr(pr: PrInfo, env: string): Promise<void> {
    const close = (reason: string) => act("close", { pr: pr.number, reason }, () => github.closePr(pr.number));
    // The next tick opens a fresh sync PR.
    if (await conflicted(pr)) return close("it conflicts with main");

    const { snapshot, head } = await snapshotOf(pr);
    const sha = parsePrRefs(pr.body).fixup;
    snapshot.canFixup = sha !== null;
    snapshot.hasPendingFixup = sha !== null && !snapshot.commits.some((c) => subject(c.message) === fixupMessage(env));
    const seed = `${env}:${pr.number}`;
    const next = planReview(seed, logins, snapshot, deps.now());
    if (!next) {
      // Approved and red would hold the env forever; closed, the next tick opens a fresh sync PR.
      if (approvedByAll(snapshot) && head && (await github.failedChecks(head)).length) await close("its required checks failed");
      return;
    }

    if (next.kind === "push-fixup") {
      // Generated while main is still checked out.
      const fixed = await deps.materialize(env);
      if (!fixed) throw new Error(`apps/${env} could not be generated`);
      try {
        await act("push-fixup", { pr: pr.number }, () => onBranch(pr.head, async () => {
          await writeFolder(join(root, "apps", env), fixed);
          await git.commitPaths(`${fixupMessage(env)}\n\n${ATTRIBUTION}`, [`apps/${env}`]);
          await git.push(pr.head);
        }));
      } catch (error) {
        // The next tick sees the env out of sync and opens a fresh PR.
        await close(message(error));
      }
      return;
    }
    if (next.kind !== "merge") return review(pr, seed, next);
    try {
      await act("merge", { pr: pr.number }, () => merger.github.merge(pr.number));
    } catch (error) {
      if (!unmergeable(error)) throw error;
      return close("it cannot be merged into main");
    }
    await refreshMain();
  }

  async function portbackPr(pr: PrInfo): Promise<void> {
    // Not an error: only a person can resolve it, and until then awaitingPortback holds the env.
    const blocked = (reason: string) => log("port-back-blocked", { pr: pr.number, reason });
    if (await conflicted(pr)) return blocked("it conflicts with main: resolve it by hand");
    const { snapshot } = await snapshotOf(pr);
    if (!snapshot.checksGreen) return;
    if (!snapshot.reviews.some((r) => logins.includes(r.login) && r.state === "APPROVED")) {
      return act("approve", { pr: pr.number }, () => merger.github.postReview(pr.number, "APPROVE", "LGTM"));
    }
    try {
      await act("merge", { pr: pr.number }, () => merger.github.merge(pr.number));
    } catch (error) {
      return blocked(message(error));
    }
    await refreshMain();
  }

  // Run every tick: a change that leaves the env folders alone never gets an env PR.
  async function finishTickets(): Promise<void> {
    const canonical = (await github.listPrs({ state: "closed", labels: [LABELS.bot, LABELS.canonical] }))
      .filter((pr) => pr.merged);
    if (!canonical.length) return;
    const open = (await linear.issues(false)).filter((issue) => issue.state === "In Review"
      && issue.labels.some((label) => label.toLowerCase() === LABELS.bot));
    const merged = open.flatMap((ticket) => {
      const pr = canonical.find((p) => parsePrRefs(p.body).ticket === ticket.identifier);
      return pr ? [{ ticket, pr }] : [];
    });
    if (!merged.length) return;
    for (const env of envs) {
      const next = await deps.materialize(env);
      if (!next || !isSynced(await deps.readFolder(env), next)) return;
    }
    const synced = (await github.listPrs({ state: "closed", labels: [LABELS.bot] }))
      .filter((pr) => pr.merged && envOf(pr)).sort(byNumber);
    for (const { ticket, pr } of merged) {
      const links = synced.filter((p) => parsePrRefs(p.body).canonical.includes(pr.number)).map((p) => `#${p.number}`);
      await guard(`ticket ${ticket.identifier}`, () => act("ticket-done", { ticket: ticket.identifier }, async () => {
        await linear.setState(ticket.id, "Done");
        await linear.comment(ticket.id, `Merged in ${links.join(", ") || `#${pr.number}`}`);
      }));
    }
  }

  // The tick discards uncommitted changes between branches, which must never be someone's work.
  if (!dryRun && (await git.changedFiles()).length) throw new Error("working tree is not clean");
  await refreshMain();
  const openPrs = async (...labels: string[]) =>
    (await github.listPrs({ state: "open", labels: [LABELS.bot, ...labels] })).sort(byNumber);

  const canonical = await openPrs(LABELS.canonical);
  for (const pr of await github.listPrs({ state: "closed", labels: [LABELS.bot, LABELS.canonical] })) {
    const ticket = parsePrRefs(pr.body).ticket;
    if (!pr.merged && ticket) dropped.add(ticket);
  }
  for (const [index, pr] of canonical.entries()) {
    if (closed.has(pr.number)) continue;
    await guard(`canonical #${pr.number}`, () => canonicalPr(pr, canonical.slice(index + 1), index === 0));
  }

  for (const pr of await openPrs(LABELS.portback)) {
    await guard(`port-back #${pr.number}`, () => portbackPr(pr));
  }

  const waiting = new Set((await openPrs()).map(envOf));
  for (const env of envs) {
    if (!waiting.has(env)) await guard(`sync ${env}`, () => openSync(env));
  }

  for (const pr of await openPrs()) {
    const env = envOf(pr);
    if (env && envs.includes(env)) await guard(`env #${pr.number}`, () => envPr(pr, env));
  }

  await guard("tickets", finishTickets);
  return report;
}

/** The login behind a token: a wrong name would make the tick repeat that account's reviews. */
async function loginOf(token: string): Promise<string> {
  const res = await fetch("https://api.github.com/user", {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json" },
  });
  if (!res.ok) throw new Error(`GitHub ${res.status} GET /user for a reviewer token`);
  return ((await res.json()) as { login: string }).login;
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run") || process.env.DEV_BOT_DRY_RUN === "true";
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const token = requireEnv("BOT_AUTHOR_TOKEN");
  // A dry run writes nothing, so it can do without the model key and the reviewer tokens.
  const apiKey = dryRun ? "" : requireEnv("FIREWORKS_API_KEY");
  if (!dryRun) requireEnv("BOT_REVIEWER_A_TOKEN");
  const reviewers = await Promise.all(reviewersFor(process.env).map(async (reviewer) => ({
    login: reviewer.token ? await loginOf(reviewer.token) : reviewer.login,
    github: makeGithub(reviewer.token || token),
  })));
  const run = makeRun(COMMAND_TIMEOUT_MS, childEnv(process.env));
  const { envs } = JSON.parse(readFileSync(join(root, "envs.json"), "utf8")) as { envs: Record<string, unknown> };

  const report = await runTick({
    linear: makeLinear(requireEnv("LINEAR_API_KEY")),
    github: makeGithub(token),
    reviewers,
    git: makeGit(root, { name: AUTHOR_NAME, email: AUTHOR_EMAIL }, `https://x-access-token:${token}@github.com/${REPO}.git`),
    agent: (opts) => runAgent({ root, chat: makeChat(apiKey, opts.issue.id.startsWith("feat-") ? "feature" : "fix"), run }, opts),
    materialize: (env, opts) => (opts?.reverseFixupSha
      ? materializeReverted(root, env, opts.reverseFixupSha)
      : materializeFolder(root, join(root, "app"), env)),
    readFolder: (env) => readFolder(join(root, "apps", env)),
    root,
    now: () => new Date(),
    envs: Object.keys(envs),
    portbackSince: PORTBACK_SINCE,
    // stderr, so that stdout holds only the report.
    log: (event, fields) => console.error(JSON.stringify({ event, ...fields })),
  }, { dryRun });

  console.log(JSON.stringify(report));
  if (report.errors.length) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
