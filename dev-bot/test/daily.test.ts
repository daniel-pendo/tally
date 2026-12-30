import assert from "node:assert/strict";
import { test } from "node:test";
import { runDaily, branchName, commitMessage, childEnv, makeRun, makeChat, type DailyDeps } from "../daily.ts";
import { validateBacklog } from "../backlog/schema.ts";
import type { LinearIssue } from "../lib/linear.ts";
import type { PrInfo } from "../lib/github.ts";
import type { AgentOptions } from "../lib/agent.ts";

const issues = validateBacklog([
  { id: "feat-0001", type: "feature", area: "insights", title: "Add sparkline card", body: "b", size: "M" },
  { id: "feat-0002", type: "feature", area: "goals", title: "Add goal streak", body: "b", size: "S" },
  { id: "fix-0001", type: "fix", area: "budgets", title: "Fix rounding", body: "b", size: "S" },
  { id: "fix-0002", type: "fix", area: "budgets", title: "Fix empty state", body: "b", size: "S" },
  { id: "fix-0003", type: "fix", area: "budgets", title: "Fix date sort", body: "b", size: "S" },
  { id: "fix-0004", type: "fix", area: "budgets", title: "Fix currency label", body: "b", size: "S" },
]);

const NOW = new Date("2026-12-28T12:00:00Z");
const ago = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000).toISOString();

interface FakeOptions {
  calls: string[];
  picked: { feature: number; fix: number };
  orphans?: boolean;
  staleDone?: boolean;
  failFirst?: boolean;
  agentThrows?: boolean;
  createIssueFails?: boolean;
  changes?: string[];
  dirty?: string[];
  remoteBranches?: string[];
  commentFails?: boolean;
  prFailsAfterCreate?: boolean;
  setStateFails?: boolean;
  descriptions?: Map<string, string>;
  agentOptions?: AgentOptions[];
}

function ticket(n: number, over: Partial<LinearIssue>): LinearIssue {
  return {
    id: `id-${n}`, identifier: `TAL-${n}`, title: "t", state: "Done", labels: ["dev-bot"],
    description: "d", createdAt: ago(1), completedAt: ago(1), canceledAt: null, ...over,
  };
}

function fakeDeps(o: FakeOptions): DailyDeps {
  const { calls } = o;
  const existing: LinearIssue[] = [];
  let n = 1;
  for (let i = 0; i < o.picked.feature; i++) existing.push(ticket(n++, { labels: ["Dev-Bot", "Feature"] }));
  for (let i = 0; i < o.picked.fix; i++) existing.push(ticket(n++, { labels: ["dev-bot", "fix"] }));
  if (o.orphans) {
    const orphan = { state: "In Progress", completedAt: null, createdAt: ago(3) };
    existing.push(ticket(90, orphan));
    existing.push(ticket(91, { ...orphan, createdAt: ago(1) }));
    existing.push(ticket(92, { ...orphan, description: "b\nPR: #4" }));
    existing.push(ticket(93, { ...orphan, labels: [] }));
  }
  if (o.staleDone) existing.push(ticket(80, { completedAt: ago(24 * 10) }));

  let nextTicket = 100;
  let nextPr = 1;
  let agentCalls = 0;
  let dirty = o.dirty ?? [];
  const prs: PrInfo[] = [];
  const unused = () => Promise.reject(new Error("unused"));

  return {
    linear: {
      teamId: async () => "team",
      issues: async () => existing,
      ensureLabel: async (name) => { calls.push(`ticket:label:${name}`); return `label-${name}`; },
      ensureState: async (name) => { calls.push(`ticket:state-ensure:${name}`); return `state-${name}`; },
      createIssue: async (input) => {
        if (o.createIssueFails) throw new Error("Linear down");
        calls.push(`ticket:create:${input.title}`);
        return ticket(nextTicket++, { state: "In Progress", description: input.description });
      },
      setState: async (id, state) => {
        if (o.setStateFails && state === "In Review") throw new Error("setState failed");
        calls.push(`ticket:set:${id}:${state}`);
      },
      updateDescription: async (id, description) => {
        calls.push(`ticket:describe:${id}`);
        o.descriptions?.set(id, description);
      },
      comment: async (id, body) => {
        if (o.commentFails && body.startsWith("PR:")) throw new Error("comment failed");
        calls.push(`ticket:comment:${id}:${body}`);
      },
      archive: async (id) => { calls.push(`ticket:archive:${id}`); },
    },
    github: {
      listPrs: async () => prs.filter((pr) => pr.state === "open"),
      getPr: unused,
      createPr: async (input) => {
        const pr: PrInfo = {
          number: nextPr++, title: input.title, body: input.body, head: input.head, base: input.base,
          state: "open", merged: false, createdAt: NOW, labels: input.labels ?? [], user: "dev-a", mergeCommitSha: null,
          mergeable: null, headRepo: "daniel-pendo/tally",
        };
        prs.push(pr);
        calls.push(`pr:base:${input.base}`, `pr:head:${input.head}`, `pr:body:${input.body}`);
        if (o.prFailsAfterCreate && pr.number === 1) throw new Error("label failed");
        return pr;
      },
      reviews: unused, comments: unused, commits: unused, files: unused,
      postReview: unused, postComment: unused, merge: unused,
      closePr: async (number) => { calls.push(`pr:close:${number}`); },
      updateBase: unused,
      ensureLabel: async (name) => { calls.push(`label:${name}`); },
      checksGreen: unused,
      failedChecks: unused,
    },
    git: {
      fetch: unused,
      checkout: async (ref) => { calls.push(`branch:checkout:${ref}`); },
      checkoutNewBranch: async (name, from) => { calls.push(`branch:new:${name}:${from}`); },
      changedFiles: async () => [...dirty],
      restore: async (paths) => { calls.push(`branch:restore:${paths.join(",")}`); dirty = dirty.filter((p) => !paths.includes(p)); },
      discard: async () => { calls.push("branch:discard"); dirty = []; },
      commitAll: unused, commitEmpty: unused,
      commitPaths: async (_message, paths) => { calls.push(`branch:commit:${paths.join(",")}`); },
      push: async (branch) => { calls.push(`branch:push:${branch}`); },
      rebaseOnto: unused, dropCommit: unused, log: unused, mergeFast: unused, diffNameOnly: unused, show: unused,
      revParse: async (ref) => {
        if ((o.remoteBranches ?? []).some((b) => ref === `refs/remotes/origin/${b}`)) return "abc";
        throw new Error("unknown ref");
      },
    },
    agent: async (opts) => {
      agentCalls++;
      o.agentOptions?.push(opts);
      dirty = o.changes ?? ["app/src/App.tsx"];
      if (o.agentThrows && agentCalls === 1) throw new Error("Fireworks 500: boom");
      if (o.failFirst && agentCalls === 1) return { ok: false, reason: "turn-cap", turns: 20, detail: "no" };
      return { ok: true, summary: "did it, thanks @someone", turns: 1 };
    },
    materialize: async () => { calls.push("materialize"); dirty = [...dirty, "apps/all/index.html", "apps/dev/index.html"]; },
    issues,
    root: "/repo",
    now: () => NOW,
    log: () => {},
  };
}

const only = (calls: string[], prefix: string) => calls.filter((c) => c.startsWith(prefix));

test("branchName and commitMessage", () => {
  assert.equal(branchName(issues[0]), "dev-bot/feat-0001-add-sparkline-card");
  assert.match(commitMessage(issues[0], "TAL-9"), /^feat\(insights\): Add sparkline card\n\nBacklog: feat-0001\nTicket: TAL-9/);
  assert.match(commitMessage(issues[0], "TAL-9"), /Co-Authored-By: Claude Code <noreply@anthropic\.com>/);
  const long = branchName({ ...issues[0], title: `${"a".repeat(39)} tail` });
  assert.equal(long, `dev-bot/feat-0001-${"a".repeat(39)}`);
});

test("daily picks next 1 feature + 3 fixes, stacks branches and opens canonical PRs", async () => {
  const calls: string[] = [];
  const deps = fakeDeps({ calls, picked: { feature: 1, fix: 1 } });
  const report = await runDaily(deps, { dryRun: false });
  assert.deepEqual(report.picked, ["feat-0002", "fix-0002", "fix-0003", "fix-0004"]);
  assert.equal(report.opened.length, 4);
  // PRs are stacked: each base is the previous issue's branch, the first is main
  assert.deepEqual(only(calls, "pr:base:"), [
    "pr:base:main",
    "pr:base:dev-bot/feat-0002-add-goal-streak",
    "pr:base:dev-bot/fix-0002-fix-empty-state",
    "pr:base:dev-bot/fix-0003-fix-date-sort",
  ]);
  assert.match(only(calls, "pr:body:")[0], /Refs TAL-100/);
  assert.match(only(calls, "pr:body:")[0], /🤖 Generated with \[Claude Code\]/);
  assert.doesNotMatch(only(calls, "pr:body:")[0], /@someone/);
  assert.ok(calls.includes("ticket:set:id-100:In Review"));
  assert.ok(calls.includes("ticket:comment:id-100:PR: #1"));
});

test("only a feature requires bot coverage", async () => {
  const agentOptions: AgentOptions[] = [];
  await runDaily(fakeDeps({ calls: [], picked: { feature: 0, fix: 0 }, agentOptions }), { dryRun: false });
  assert.deepEqual(agentOptions.map((opts) => [opts.issue.id, opts.requireBotCoverage]), [
    ["feat-0001", true], ["fix-0001", false], ["fix-0002", false], ["fix-0003", false],
  ]);
});

test("commits only allowed agent changes and apps/all", async () => {
  const calls: string[] = [];
  const changes = ["app/src/App.tsx", "bot/actions.ts", "app/package.json", "scripts/materialize.mjs", "apps/dev/x"];
  await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, changes }), { dryRun: false });
  const first = calls.slice(0, calls.findIndex((c) => c.startsWith("pr:")));
  const restore = first.indexOf("branch:restore:app/package.json,scripts/materialize.mjs,apps/dev/x");
  assert.ok(restore >= 0 && restore < first.indexOf("materialize"), "restored before materialize runs");
  assert.deepEqual(only(first, "branch:commit:"), ["branch:commit:app/src/App.tsx,bot/actions.ts,apps/all"]);
});

test("an agent that changes nothing fails the issue without opening a PR", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, changes: [] }), { dryRun: false });
  assert.equal(report.failed.length, 4);
  assert.equal(only(calls, "pr:").length, 0);
  assert.equal(only(calls, "materialize").length, 0);
});

test("dryRun picks but writes nothing", async () => {
  const calls: string[] = [];
  const deps = fakeDeps({ calls, picked: { feature: 0, fix: 0 }, orphans: true, staleDone: true, dirty: ["app/src/a.ts"] });
  const report = await runDaily(deps, { dryRun: true });
  assert.equal(report.picked.length, 4);
  assert.deepEqual(calls, []);
});

test("refuses to run on a dirty working tree", async () => {
  const calls: string[] = [];
  const deps = fakeDeps({ calls, picked: { feature: 0, fix: 0 }, dirty: ["app/src/a.ts"] });
  await assert.rejects(runDaily(deps, { dryRun: false }), /not clean/);
  assert.deepEqual(calls, []);
});

test("cancels orphans older than 2h and archives Done issues older than 7 days", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, orphans: true, staleDone: true }), { dryRun: false });
  assert.deepEqual(report.canceled, ["TAL-90"]);
  assert.equal(report.archived, 1);
  assert.ok(calls.includes("ticket:set:id-90:Canceled"));
  // TAL-92 is just as old, but its description records a PR.
  assert.ok(!calls.includes("ticket:set:id-92:Canceled"));
  assert.ok(calls.includes("ticket:archive:id-80"));
});

test("records the PR in each ticket description, even when the state change fails", async () => {
  for (const setStateFails of [false, true]) {
    const descriptions = new Map<string, string>();
    await runDaily(fakeDeps({ calls: [], picked: { feature: 0, fix: 0 }, descriptions, setStateFails }), { dryRun: false });
    assert.equal(descriptions.size, 4);
    assert.equal(descriptions.get("id-100"), "b\n\nBacklog: feat-0001\nPR: #1");
    assert.equal(descriptions.get("id-103"), "b\n\nBacklog: fix-0003\nPR: #4");
  }
});

test("a failed agent cancels the ticket and continues with the next issue", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, failFirst: true }), { dryRun: false });
  assert.equal(report.failed.length, 1);
  assert.equal(report.opened.length, 3);
  assert.ok(calls.includes("ticket:set:id-100:Canceled"));
  assert.ok(calls.includes("ticket:comment:id-100:Canceled: turn-cap: no"));
  assert.ok(calls.indexOf("branch:discard") < calls.indexOf("branch:checkout:main"));
  assert.equal(only(calls, "pr:base:")[0], "pr:base:main");
});

test("a thrown chat error fails only that issue", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, agentThrows: true }), { dryRun: false });
  assert.deepEqual(report.failed, [{ id: "feat-0001", reason: "Fireworks 500: boom" }]);
  assert.equal(report.opened.length, 3);
});

test("a PR left open by a failed createPr is closed", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, prFailsAfterCreate: true }), { dryRun: false });
  assert.equal(report.failed.length, 1);
  assert.deepEqual(only(calls, "pr:close:"), ["pr:close:1"]);
});

test("a Linear error after the PR exists keeps the PR and the stack", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, commentFails: true }), { dryRun: false });
  assert.equal(report.opened.length, 4);
  assert.equal(report.failed.length, 0);
  assert.equal(calls.filter((c) => c.endsWith(":Canceled")).length, 0);
});

test("stops when a ticket cannot be created, so the backlog keeps no gaps", async () => {
  const calls: string[] = [];
  const report = await runDaily(fakeDeps({ calls, picked: { feature: 0, fix: 0 }, createIssueFails: true }), { dryRun: false });
  assert.deepEqual(report.failed, [{ id: "feat-0001", reason: "Linear down" }]);
  assert.equal(only(calls, "branch:new:").length, 0);
});

test("a branch left over on origin gets a suffixed name", async () => {
  const calls: string[] = [];
  const deps = fakeDeps({ calls, picked: { feature: 0, fix: 0 }, remoteBranches: ["dev-bot/feat-0001-add-sparkline-card"] });
  await runDaily(deps, { dryRun: false });
  const head = `dev-bot/feat-0001-add-sparkline-card-${NOW.getTime()}`;
  assert.equal(only(calls, "pr:head:")[0], `pr:head:${head}`);
  assert.equal(only(calls, "pr:base:")[1], `pr:base:${head}`);
});

test("childEnv keeps PATH, HOME and npm settings but no secrets", () => {
  assert.deepEqual(
    childEnv({
      PATH: "/bin", HOME: "/h", npm_config_cache: "/c", "npm_config_//registry/:_authToken": "s",
      FIREWORKS_API_KEY: "s", LINEAR_API_KEY: "s", BOT_AUTHOR_TOKEN: "s", GITHUB_TOKEN: "s", NPM_TOKEN: "s",
    }),
    { PATH: "/bin", HOME: "/h", npm_config_cache: "/c" },
  );
});

test("makeRun expands globs, hides secrets and times out the whole process tree", async () => {
  const run = makeRun(500, { PATH: process.env.PATH, HOME: "/h", LINEAR_API_KEY: "secret" });
  const ok = await run('echo te*; echo "key=$LINEAR_API_KEY"', import.meta.dirname.replace(/test$/, ""));
  assert.equal(ok.code, 0);
  assert.match(ok.output, /test\nkey=\n/);
  assert.equal((await run("exit 3", "/")).code, 3);
  const started = Date.now();
  const slow = await run("sleep 20 & sleep 20", "/");
  assert.notEqual(slow.code, 0);
  assert.match(slow.output, /timed out/);
  assert.ok(Date.now() - started < 5_000);
});

test("makeChat aborts a hung request with an error", async () => {
  const hung: typeof fetch = (_url, init) =>
    new Promise((_resolve, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason)));
  // AbortSignal.timeout does not keep the event loop alive on its own.
  const keepAlive = setTimeout(() => {}, 2_000);
  await assert.rejects(makeChat("k", "fix", 20, hung)([]), /timeout/i);
  clearTimeout(keepAlive);
});

test("daily sums agent usage into the report and logs it per issue", async () => {
  const calls: string[] = [];
  const deps = fakeDeps({ calls, picked: { feature: 0, fix: 0 } });
  const events: Array<[string, Record<string, unknown>]> = [];
  const original = deps.agent;
  deps.agent = async (opts) => ({
    ...(await original(opts)), turns: 3, usage: { promptTokens: 100, completionTokens: 10, costUsd: 0.01 },
  });
  deps.log = (event, fields) => events.push([event, fields]);
  const report = await runDaily(deps, { dryRun: false });
  assert.equal(report.opened.length, 4);
  assert.deepEqual(report.usage, { promptTokens: 400, completionTokens: 40, costUsd: 0.04 });
  const usage = events.filter(([event]) => event === "usage");
  assert.equal(usage.length, 4);
  assert.equal(usage[0]![1].id, "feat-0001");
});

test("makeChat asks for a JSON object and prices the reply's usage", async () => {
  let body: Record<string, unknown> = {};
  const chat = makeChat("k", "fix", 1000, (async (_url: string | URL | Request, init?: RequestInit) => {
    body = JSON.parse(String(init?.body));
    return new Response(JSON.stringify({
      choices: [{ message: { content: '{"op":"list"}' }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1000, completion_tokens: 100 },
    }), { status: 200 });
  }) as typeof fetch);
  const reply = await chat([{ role: "user", content: "hi" }]);
  assert.deepEqual(body.response_format, { type: "json_object" });
  assert.equal(reply.content, '{"op":"list"}');
  // glm-5p3-flash standard: 1000 * 0.15 + 100 * 0.50, per million.
  assert.equal(reply.usage?.promptTokens, 1000);
  assert.ok(Math.abs((reply.usage?.costUsd ?? 0) - (1000 * 0.15 + 100 * 0.50) / 1e6) < 1e-12);
});
