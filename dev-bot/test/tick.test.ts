import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fixupMessage, parsePrRefs, reviewersFor, runTick, CANONICAL_FIXUP_MESSAGE, type TickDeps } from "../tick.ts";
import { materializeReverted, type FileMap } from "../lib/replicate.ts";
import { wantsRequestChanges, type IssueComment, type Review } from "../lib/schedule.ts";
import type { GithubClient, PrInfo } from "../lib/github.ts";
import type { LinearIssue } from "../lib/linear.ts";
import { REPO } from "../config.ts";
import type { AgentOptions } from "../lib/agent.ts";

const ENVS = ["dev", "scrum-ionchef"];
const START = Date.parse("2026-12-28T12:00:00Z");
const DAY = 86_400_000;
const idWhere = (rc: boolean) =>
  Array.from({ length: 50 }, (_, i) => `fix-${String(i + 1).padStart(4, "0")}`).find((id) => wantsRequestChanges(id) === rc)!;
const RC_ID = idWhere(true);
const PLAIN_ID = idWhere(false);
const FIXUP_SHA = "f1f1f1f1f1";

const files = (text: Record<string, string>): FileMap =>
  Object.fromEntries(Object.entries(text).map(([path, body]) => [path, Buffer.from(body)]));

interface Commit { sha: string; message: string; date: Date }
type CanonicalOver = Partial<PrInfo & Pick<FakePr, "reviews" | "commits">> & { backlog?: string; ticket?: string };
interface FakePr extends PrInfo { reviews: Review[]; comments: IssueComment[]; commits: Commit[]; snapshot?: FileMap }

function readDisk(dir: string): FileMap {
  const out: FileMap = {};
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) out[relative(dir, join(entry.parentPath, entry.name))] = readFileSync(join(entry.parentPath, entry.name));
  }
  return out;
}

function world() {
  const w = {
    now: new Date(START),
    app: files({ "src/a.ts": "v1" }),
    preFixup: files({ "src/a.ts": "before fixup" }) as FileMap | null,
    folders: {} as Record<string, FileMap>,
    prs: [] as FakePr[],
    tickets: [] as LinearIssue[],
    writes: [] as string[],
    ticketComments: [] as string[],
    agentCalls: [] as AgentOptions[],
    changedPaths: {} as Record<number, string[]>,
    commitMessages: [] as string[],
    /** What `git log main..<branch>` returns. */
    history: {} as Record<string, Array<{ sha: string; message: string }>>,
    branches: {} as Record<string, { commits: Commit[]; snapshot?: FileMap }>,
    branch: "main",
    dirty: [] as string[],
    failing: [] as string[],
    checksPending: false,
    agentFails: false,
    conflicts: [] as string[],
    commitFails: false,
    mergeFails: false,
    readOnly: false,
    root: mkdtempSync(join(tmpdir(), "tick-test-")),
    /** The env folder a sync of current main would produce. */
    env: (name: string): FileMap => ({ ...w.app, "env.txt": Buffer.from(name) }),
    sync() { for (const name of ENVS) w.folders[name] = w.env(name); },
    write(call: string) {
      if (w.readOnly) throw new Error(`write in a read-only world: ${call}`);
      w.writes.push(call);
    },
    pr(n: number) { return w.prs.find((pr) => pr.number === n)!; },
    addPr(over: Partial<FakePr>): FakePr {
      const number = over.number ?? w.prs.length + 1;
      const pr: FakePr = {
        number, title: `fix: thing ${number}`, body: "", head: `dev-bot/fix-000${number}-thing`, base: "main",
        state: "open", merged: false, mergedAt: null, createdAt: new Date(START - DAY), labels: ["dev-bot"], user: "dev-a",
        mergeCommitSha: null, mergeable: null, headRepo: REPO, reviews: [], comments: [],
        commits: [{ sha: `aaaaaaa${number}`, message: "fix: thing", date: new Date(START - DAY) }], ...over,
      };
      w.prs.push(pr);
      return pr;
    },
    canonical(over: CanonicalOver = {}): FakePr {
      const { backlog = PLAIN_ID, ticket = "TAL-1", ...rest } = over;
      return w.addPr({ labels: ["dev-bot", "canonical"], body: `text\n\nBacklog: ${backlog}\nRefs ${ticket}`, ...rest });
    },
    merged(over: CanonicalOver = {}): FakePr {
      return w.canonical({ state: "closed", merged: true, mergedAt: new Date(START - DAY), ...over });
    },
    ticket(identifier = "TAL-1", state = "In Review"): LinearIssue {
      const issue = {
        id: `id-${identifier}`, identifier, title: "t", state, labels: ["Dev-Bot"],
        description: "d", createdAt: new Date(START - DAY).toISOString(), completedAt: null, canceledAt: null,
      };
      w.tickets.push(issue);
      return issue;
    },
  };
  w.sync();
  return w;
}
type World = ReturnType<typeof world>;

const review = (state: Review["state"], at = START - DAY / 2, body = "b"): Review =>
  ({ login: "review-a", state, submittedAt: new Date(at), body });

function client(w: World, login: string): GithubClient {
  return {
    listPrs: async ({ state, labels = [] }) =>
      // As on GitHub, a listed PR has no mergeable value; only getPr does.
      w.prs.filter((pr) => pr.state === state && labels.every((l) => pr.labels.includes(l))).map((pr) => ({ ...pr, mergeable: null })),
    getPr: async (n) => ({ ...w.pr(n) }),
    createPr: async (input) => {
      w.write(`create:${input.head}`);
      const branch = w.branches[input.head]!;
      return w.addPr({ ...input, createdAt: w.now, commits: branch.commits, snapshot: branch.snapshot });
    },
    reviews: async (n) => w.pr(n).reviews,
    comments: async (n) => w.pr(n).comments,
    commits: async (n) => w.pr(n).commits,
    files: async (n) => (w.changedPaths[n] ?? []).map((path) => ({ path, status: "modified" })),
    postReview: async (n, event, body) => {
      w.write(`review:${login}:${n}:${event}`);
      const state = ({ COMMENT: "COMMENTED", REQUEST_CHANGES: "CHANGES_REQUESTED", APPROVE: "APPROVED" } as const)[event];
      w.pr(n).reviews.push({ login, state, body, submittedAt: w.now });
    },
    postComment: async (n, body) => {
      w.write(`pr-comment:${n}`);
      w.pr(n).comments.push({ login: "dev-a", createdAt: w.now, body });
    },
    merge: async (n) => {
      w.write(`merge:${login}:${n}`);
      if (w.mergeFails) throw new Error("GitHub 405 PUT /pulls/1/merge: Pull Request is not mergeable");
      const pr = w.pr(n);
      Object.assign(pr, { state: "closed", merged: true, mergedAt: w.now });
      const env = pr.labels.find((l) => l.startsWith("env:"))?.slice(4);
      if (env) w.folders[env] = pr.snapshot!;
      if (pr.labels.includes("canonical")) w.app = files({ "src/a.ts": `merged #${n}` });
    },
    closePr: async (n) => { w.write(`close:${n}`); w.pr(n).state = "closed"; },
    updateBase: async (n, base) => { w.write(`base:${n}:${base}`); w.pr(n).base = base; },
    ensureLabel: async (name) => { w.write(`label:${name}`); },
    checksGreen: async () => !w.checksPending && !w.failing.length,
    failedChecks: async () => w.failing,
  };
}

function fakeDeps(w: World): TickDeps {
  const unused = () => Promise.reject(new Error("unused"));
  const appendCommit = (message: string, snapshot?: FileMap) => {
    const commit = { sha: `c0c0c0${w.writes.length}`, message, date: w.now };
    const pr = w.prs.find((p) => p.head === w.branch && p.state === "open");
    if (pr) {
      pr.commits.push(commit);
      if (snapshot) pr.snapshot = snapshot;
    } else {
      const branch = w.branches[w.branch]!;
      branch.commits.push(commit);
      branch.snapshot = snapshot;
    }
  };
  return {
    linear: {
      teamId: async () => "team",
      issues: async () => w.tickets.map((t) => ({ ...t })),
      ensureLabel: unused, ensureState: unused, createIssue: unused, updateDescription: unused, archive: unused,
      setState: async (id, state) => { w.write(`ticket:${id}:${state}`); w.tickets.find((t) => t.id === id)!.state = state; },
      comment: async (id, body) => { w.write(`ticket-comment:${id}`); w.ticketComments.push(body); },
    },
    github: client(w, "dev-a"),
    reviewers: [{ login: "review-a", github: client(w, "review-a") }],
    git: {
      fetch: async () => { w.write("fetch"); },
      mergeFast: async (ref) => { w.write(`ff:${ref}`); },
      checkout: async (ref) => { w.write(`checkout:${ref}`); w.branch = ref; },
      checkoutNewBranch: async (name, from) => {
        w.write(`branch:${name}:${from}`);
        if (w.branches[name]) throw new Error("git checkout failed: already exists");
        w.branches[name] = { commits: [] };
        w.branch = name;
      },
      changedFiles: async () => [...w.dirty],
      restore: async (paths) => { w.write(`restore:${paths.join(",")}`); w.dirty = w.dirty.filter((p) => !paths.includes(p)); },
      discard: async () => { w.write("discard"); w.dirty = []; },
      commitAll: unused, commitEmpty: unused,
      commitPaths: async (message, paths) => {
        w.write(`commit:${paths.join(",")}`);
        if (w.commitFails) throw new Error("git commit failed: conflict");
        const folder = paths.find((p) => p.startsWith("apps/") && p !== "apps/all");
        w.commitMessages.push(message);
        appendCommit(message, folder ? readDisk(join(w.root, folder)) : undefined);
      },
      push: async (branch, opts) => { w.write(`push:${branch}${opts?.force ? ":force" : ""}`); },
      rebaseOnto: async (branch, onto) => {
        w.write(`rebase:${branch}:${onto}`);
        if (w.conflicts.includes(branch)) throw new Error("git rebase failed: conflict");
      },
      dropCommit: async (branch, sha) => {
        w.write(`drop:${branch}:${sha}`);
        w.history[branch] = w.history[branch]!.filter((c) => c.sha !== sha);
      },
      log: async (range) => w.history[range.replace("main..", "")] ?? [],
      diffNameOnly: unused, show: unused, revParse: unused,
    },
    agent: async (opts) => {
      w.write("agent");
      w.agentCalls.push(opts);
      if (w.agentFails) return { ok: false, reason: "turn-cap", turns: 12, detail: "no" };
      w.dirty = ["app/src/a.ts"];
      return { ok: true, summary: "done", turns: 1 };
    },
    materialize: async (env, opts) => (opts?.reverseFixupSha
      ? w.preFixup && { ...w.preFixup, "env.txt": Buffer.from(env) }
      : w.env(env)),
    readFolder: async (env) => w.folders[env]!,
    root: w.root,
    now: () => w.now,
    envs: ENVS,
    log: () => {},
  };
}

const tick = (w: World, dryRun = false) => runTick(fakeDeps(w), { dryRun });
const nextDay = (w: World) => { w.now = new Date(w.now.getTime() + DAY); return tick(w); };
const FUTURE = new Date(START + 100 * DAY);
const createdPrs = (w: World) => w.prs.filter((pr) => pr.labels.some((l) => l.startsWith("env:")) && pr.state === "open");

test("parsePrRefs, fixupMessage and reviewersFor", () => {
  assert.deepEqual(parsePrRefs("Refs TAL-4\nCanonical: #11, #12\nFixup: abc1234"), { canonical: [11, 12], fixup: "abc1234", ticket: "TAL-4" });
  assert.deepEqual(parsePrRefs("Fixup: none"), { canonical: [], fixup: null, ticket: null });
  assert.equal(fixupMessage("dev"), "fix(dev): address review feedback");
  assert.deepEqual(reviewersFor({ BOT_REVIEWER_A_TOKEN: "a" }), [{ login: "review-a", token: "a" }]);
  assert.deepEqual(reviewersFor({ BOT_REVIEWER_A_TOKEN: "a", BOT_REVIEWER_B_TOKEN: "b" }).map((r) => r.login), ["review-a", "review-b"]);
});

test("canonical PR: comment -> request-changes -> agent fixup -> approve -> merge -> rebase stack", async () => {
  const w = world();
  w.canonical({ backlog: RC_ID, reviews: [review("COMMENTED")] });
  const second = w.canonical({ base: "dev-bot/fix-0001-thing", createdAt: FUTURE });
  const actions: string[] = [];
  for (let i = 0; i < 4; i++) actions.push(...(await nextDay(w)).actions);
  assert.deepEqual(actions, ["request-changes", "fixup", "approve", "merge", `rebase:${second.head}`]);
  assert.equal(w.agentCalls[0]!.mode, "fixup");
  assert.equal(w.agentCalls[0]!.reviewComment, w.pr(1).reviews.find((r) => r.state === "CHANGES_REQUESTED")!.body);
  assert.equal(w.pr(1).commits.at(-1)!.message.split("\n")[0], CANONICAL_FIXUP_MESSAGE);
  assert.ok(w.writes.includes("commit:app/src/a.ts,apps/all"));
  assert.equal(readFileSync(join(w.root, "apps/all/env.txt"), "utf8"), "all");
  assert.match(w.commitMessages[0]!, /^fix: address review feedback\n\nTicket: TAL-1\n\nCo-Authored-By:/);
  // The push is what triggers CI, so the base has to be main by then.
  const retargeted = w.writes.indexOf("base:2:main");
  assert.ok(retargeted >= 0 && retargeted < w.writes.indexOf(`push:${second.head}:force`));
  assert.equal(second.base, "main");
  assert.ok(w.writes.includes("merge:review-a:1"));
});

test("tick is idempotent: a second tick at the same clock performs no writes", async () => {
  const w = world();
  w.canonical();
  assert.deepEqual((await tick(w)).actions, ["comment"]);
  w.writes.length = 0;
  const second = await tick(w);
  assert.deepEqual(second.actions, []);
  assert.deepEqual(w.writes.filter((c) => !/^(fetch|checkout:main|ff:)/.test(c)), []);
});

test("env sync opens one PR per env with commit A only when a fixup is pending", async () => {
  const w = world();
  w.merged({ number: 12, commits: [
    { sha: "aaaaaaaa", message: "fix: thing", date: new Date(START) },
    { sha: FIXUP_SHA, message: `${CANONICAL_FIXUP_MESSAGE}\n\ntrailer`, date: new Date(START) },
  ] });
  w.app = files({ "src/a.ts": "after fixup" });
  const report = await tick(w);
  assert.deepEqual(report.actions, ["sync:dev", "sync:scrum-ionchef"]);
  const [dev, ionchef] = createdPrs(w);
  assert.equal(createdPrs(w).length, 2);
  assert.match(dev!.body, new RegExp(`Refs TAL-1\nCanonical: #12\nFixup: ${FIXUP_SHA}`));
  assert.deepEqual(dev!.labels, ["dev-bot", "env:dev"]);
  assert.deepEqual(ionchef!.labels, ["dev-bot", "env:scrum-ionchef"]);
  assert.match(dev!.head, /^dev-bot\/env-dev-12-\d+$/);
  assert.equal(dev!.base, "main");
  assert.equal(w.branches[dev!.head]!.commits.length, 1);
  assert.equal(dev!.snapshot!["src/a.ts"]!.toString(), "before fixup");
  assert.ok(w.writes.includes("commit:apps/dev"));
});

test("env sync waits out the replication delay", async () => {
  const w = world();
  w.merged({ number: 12, mergedAt: new Date(START - 60_000) });
  w.app = files({ "src/a.ts": "v2" });
  assert.deepEqual((await tick(w)).actions, []);
});

test("env sync without a revertable fixup opens with the current folder and Fixup: none", async () => {
  const w = world();
  w.preFixup = null;
  w.merged({ number: 12, commits: [{ sha: FIXUP_SHA, message: CANONICAL_FIXUP_MESSAGE, date: new Date(START) }] });
  w.app = files({ "src/a.ts": "v2" });
  await tick(w);
  assert.match(createdPrs(w)[0]!.body, /Canonical: #12\nFixup: none/);
  assert.equal(createdPrs(w)[0]!.snapshot!["src/a.ts"]!.toString(), "v2");
});

test("env sync regenerates from current main and never reverts a port-back", async () => {
  const w = world();
  w.preFixup = null;
  w.merged({ number: 12 });
  w.app = files({ "src/a.ts": "v2", "src/features/x.tsx": "port-back change" });
  await tick(w);
  assert.match(createdPrs(w)[0]!.snapshot!["src/features/x.tsx"]!.toString(), /port-back change/);
  assert.ok(w.writes.indexOf("ff:origin/main") < w.writes.findIndex((c) => c.startsWith("branch:")));
});

test("env sync tolerates an existing branch name", async () => {
  const w = world();
  w.app = files({ "src/a.ts": "v2" });
  w.branches[`dev-bot/env-dev-main-${START}`] = { commits: [] };
  assert.deepEqual((await tick(w)).actions, ["sync:dev", "sync:scrum-ionchef"]);
  assert.equal(createdPrs(w)[0]!.head, `dev-bot/env-dev-main-${START}-2`);
});

test("env PR: request-changes pushes commit B, approve merges, ticket goes Done when all envs synced", async () => {
  const w = world();
  const ticket = w.ticket();
  w.merged({ number: 12 });
  w.app = files({ "src/a.ts": "after fixup" });
  w.sync();
  w.folders.dev = files({ "src/a.ts": "old" });
  const pr = w.addPr({
    number: 20, labels: ["dev-bot", "env:dev"], head: "dev-bot/env-dev-12-1", body: `Refs TAL-1\nCanonical: #12\nFixup: ${FIXUP_SHA}`,
    reviews: [review("COMMENTED"), review("CHANGES_REQUESTED")], snapshot: files({ "src/a.ts": "before fixup" }),
  });
  const actions: string[] = [];
  for (let i = 0; i < 3; i++) actions.push(...(await nextDay(w)).actions);
  assert.deepEqual(actions, ["push-fixup", "approve", "merge", "ticket-done"]);
  assert.equal(pr.commits.at(-1)!.message.split("\n")[0], fixupMessage("dev"));
  assert.equal(pr.snapshot!["src/a.ts"]!.toString(), "after fixup");
  assert.equal(ticket.state, "Done");
  assert.deepEqual(w.ticketComments, ["Merged in #20"]);
});

test("a ticket stays open while any env is out of sync", async () => {
  const w = world();
  w.ticket();
  w.merged({ number: 12, mergedAt: new Date(START - 60_000) });
  w.folders["scrum-ionchef"] = files({ "src/a.ts": "old" });
  assert.deepEqual((await tick(w)).actions, []);
});

test("a failed env fixup push closes the env PR", async () => {
  const w = world();
  w.commitFails = true;
  w.addPr({
    number: 20, labels: ["dev-bot", "env:dev"], head: "dev-bot/env-dev-12-1", body: `Fixup: ${FIXUP_SHA}`,
    reviews: [review("COMMENTED"), review("CHANGES_REQUESTED")],
  });
  assert.deepEqual((await tick(w)).actions, ["close"]);
  assert.equal(w.pr(20).state, "closed");
  assert.equal(w.branch, "main");
});

test("an env PR that cannot be merged is closed", async () => {
  const w = world();
  w.mergeFails = true;
  w.addPr({ labels: ["dev-bot", "env:dev"], body: "Fixup: none", reviews: [review("COMMENTED"), review("APPROVED")] });
  assert.deepEqual((await tick(w)).actions, ["close"]);
});

test("an env with an open sync PR is skipped; a closed unmerged sync PR is retried", async () => {
  const w = world();
  w.app = files({ "src/a.ts": "v2" });
  w.addPr({ labels: ["dev-bot", "env:dev"], createdAt: FUTURE });
  w.addPr({ labels: ["dev-bot", "env:scrum-ionchef"], state: "closed" });
  await tick(w);
  assert.deepEqual(createdPrs(w).slice(1).map((p) => p.labels), [["dev-bot", "env:scrum-ionchef"]]);
});

const approved = () => [review("COMMENTED"), review("APPROVED")];

test("a canonical PR with a failing required check gets a bounded fixup, then closes", async () => {
  const w = world();
  const ticket = w.ticket();
  w.canonical({ reviews: approved() });
  w.failing = ["app: failure"];
  assert.deepEqual((await tick(w)).actions, ["fixup"]);
  assert.match(w.agentCalls[0]!.reviewComment!, /app: failure/);
  assert.deepEqual((await nextDay(w)).actions, ["fixup"]);
  assert.deepEqual((await nextDay(w)).actions, ["close", "ticket-canceled"]);
  assert.equal(ticket.state, "Canceled");
});

test("check fixups that produce no commit are still bounded", async () => {
  const w = world();
  w.ticket();
  w.canonical({ reviews: approved() });
  w.failing = ["app: failure"];
  w.agentFails = true;
  const actions: string[] = [];
  for (let i = 0; i < 3; i++) actions.push(...(await nextDay(w)).actions);
  assert.deepEqual(actions, ["fixup-failed", "fixup-failed", "close", "ticket-canceled"]);
});

test("pending checks trigger neither a fixup nor a merge", async () => {
  const w = world();
  w.canonical({ reviews: approved() });
  w.checksPending = true;
  assert.deepEqual((await tick(w)).actions, []);
});

test("a failed review fixup ends the cycle with an approval", async () => {
  const w = world();
  w.agentFails = true;
  w.canonical({ backlog: RC_ID, reviews: [review("COMMENTED"), review("CHANGES_REQUESTED")] });
  assert.deepEqual((await tick(w)).actions, ["approve"]);
  assert.equal(w.agentCalls.length, 1);
  assert.equal(w.branch, "main");
  assert.ok(!w.writes.some((c) => c.startsWith("push:")));
});

test("a thrown agent error does not stop the rest of the tick", async () => {
  const w = world();
  w.canonical({ backlog: RC_ID, reviews: [review("COMMENTED"), review("CHANGES_REQUESTED")] });
  w.canonical();
  const report = await runTick({ ...fakeDeps(w), agent: async () => { throw new Error("Fireworks 500"); } }, { dryRun: false });
  assert.deepEqual(report.actions, ["approve", "comment"]);
});

test("a canonical PR still stacked on another branch is restacked, not merged", async () => {
  const w = world();
  w.canonical({ base: "dev-bot/gone", reviews: approved() });
  assert.deepEqual((await tick(w)).actions, [`rebase:${w.pr(1).head}`]);
  assert.equal(w.pr(1).base, "main");
  assert.ok(!w.writes.some((c) => c.startsWith("merge:")));
});

test("a rebase conflict closes the PR and cancels its ticket", async () => {
  const w = world();
  w.ticket("TAL-2");
  w.canonical({ reviews: approved() });
  const second = w.canonical({ ticket: "TAL-2", base: "dev-bot/fix-0001-thing", createdAt: FUTURE });
  w.conflicts = [second.head];
  assert.deepEqual((await tick(w)).actions, ["merge", "close", "ticket-canceled"]);
  assert.equal(second.state, "closed");
  assert.equal(w.branch, "main");
});

test("a canonical PR that GitHub calls conflicted is restacked onto main", async () => {
  const w = world();
  // Its checks never run while it conflicts, so waiting for them would hold the stack forever.
  const pr = w.canonical({ mergeable: false, reviews: approved() });
  w.checksPending = true;
  assert.deepEqual((await tick(w)).actions, [`rebase:${pr.head}`]);
  assert.ok(w.writes.includes(`push:${pr.head}:force`));
  assert.equal(pr.state, "open");
});

test("a conflicted canonical PR that does not rebase is closed and its descendants restacked", async () => {
  const w = world();
  const ticket = w.ticket();
  const first = w.canonical({ mergeable: false });
  const second = w.canonical({ ticket: "TAL-2", base: first.head, createdAt: FUTURE });
  w.history[second.head] = [commitFor("one", "TAL-1"), commitFor("two", "TAL-2")];
  w.conflicts = [first.head];
  assert.deepEqual((await tick(w)).actions, ["close", "ticket-canceled", `rebase:${second.head}`]);
  assert.equal(first.state, "closed");
  assert.equal(ticket.state, "Canceled");
  assert.ok(w.writes.includes(`drop:${second.head}:one`));
  assert.equal(second.base, "main");
});

test("a conflicted env PR is closed, and the next tick opens a fresh sync", async () => {
  const w = world();
  w.folders.dev = files({ "src/a.ts": "old" });
  w.addPr({ number: 20, labels: ["dev-bot", "env:dev"], body: "Fixup: none", mergeable: false });
  assert.deepEqual((await tick(w)).actions, ["close"]);
  assert.deepEqual((await tick(w)).actions, ["sync:dev"]);
});

const commitFor = (sha: string, ticket: string) => ({ sha, message: `fix: ${sha}\n\nBacklog: ${PLAIN_ID}\nTicket: ${ticket}` });

/** PR1 about to be closed after two failed fixups, PR2 and PR3 stacked on it. */
function failedStack() {
  const w = world();
  w.ticket("TAL-1");
  w.ticket("TAL-2");
  w.ticket("TAL-3");
  const fixed = { sha: "fixup000", message: CANONICAL_FIXUP_MESSAGE, date: new Date(START) };
  const first = w.canonical({ reviews: approved(), commits: [fixed, fixed] });
  const second = w.canonical({ ticket: "TAL-2", base: first.head, createdAt: FUTURE });
  const third = w.canonical({ ticket: "TAL-3", base: second.head, createdAt: FUTURE });
  w.history[second.head] = [commitFor("one", "TAL-1"), commitFor("two", "TAL-2")];
  w.history[third.head] = [commitFor("one", "TAL-1"), commitFor("two", "TAL-2"), commitFor("three", "TAL-3")];
  w.failing = ["app: failure"];
  return { w, first, second, third };
}

test("closing a canonical PR restacks its descendants without its commits", async () => {
  const { w, second, third } = failedStack();
  const report = await tick(w);
  assert.deepEqual(report.actions, ["close", "ticket-canceled", `rebase:${second.head}`, `rebase:${third.head}`]);
  const git = w.writes.filter((c) => /^(drop|rebase|push):/.test(c));
  assert.deepEqual(git.slice(0, 3), [`drop:${second.head}:one`, `rebase:${second.head}:main`, `push:${second.head}:force`]);
  assert.deepEqual(git.slice(3), [`drop:${third.head}:one`, `rebase:${third.head}:main`, `push:${third.head}:force`]);
  assert.equal(second.base, "main");
  assert.equal(third.base, "main");
});

test("a descendant that conflicts is closed, and dropped from the ones above it", async () => {
  const { w, second, third } = failedStack();
  w.conflicts = [second.head];
  const report = await tick(w);
  assert.deepEqual(report.actions, ["close", "ticket-canceled", "close", "ticket-canceled", `rebase:${third.head}`]);
  assert.equal(second.state, "closed");
  assert.equal(w.tickets.find((t) => t.identifier === "TAL-2")!.state, "Canceled");
  assert.deepEqual(w.writes.filter((c) => c.startsWith(`drop:${third.head}`)), [`drop:${third.head}:two`, `drop:${third.head}:one`]);
  assert.equal(third.state, "open");
});

test("a PR still carrying an earlier closed PR's commit is restacked, not merged", async () => {
  const w = world();
  w.canonical({ state: "closed", ticket: "TAL-1" });
  const pr = w.canonical({ ticket: "TAL-2", reviews: approved(), commits: [
    { ...commitFor("one", "TAL-1"), date: new Date(START - DAY) }, { ...commitFor("two", "TAL-2"), date: new Date(START - DAY) },
  ] });
  w.history[pr.head] = pr.commits;
  assert.deepEqual((await tick(w)).actions, [`rebase:${pr.head}`]);
  assert.ok(w.writes.includes(`drop:${pr.head}:one`));
});

test("dryRun plans actions and performs no writes", async () => {
  const w = world();
  w.ticket("TAL-3");
  w.merged({ number: 1, ticket: "TAL-3" });
  w.app = files({ "src/a.ts": "v2" });
  w.canonical({ number: 2, reviews: approved() });
  w.canonical({ number: 3, base: "dev-bot/fix-0002-thing" });
  w.canonical({ number: 4, backlog: RC_ID, reviews: [review("COMMENTED"), review("CHANGES_REQUESTED")] });
  w.addPr({ number: 5, labels: ["dev-bot", "env:dev"], body: "Fixup: none" });
  w.addPr({ number: 6, labels: ["dev-bot", "port-back"] });
  w.readOnly = true;
  const report = await tick(w, true);
  assert.deepEqual(report.errors, []);
  assert.deepEqual(report.actions, [
    "merge", "rebase:dev-bot/fix-0003-thing", "rebase:dev-bot/fix-0004-thing", "comment", "fixup",
    "approve", "sync:scrum-ionchef", "comment",
  ]);
  assert.deepEqual(w.writes, []);
});

/** A merged Novus PR left apps/dev ahead of app/. */
function novusDrift(paths = ["apps/dev/src/features/x.tsx"], head = "novus/track-events") {
  const w = world();
  w.addPr({ number: 7, head, labels: [], state: "closed", merged: true, mergedAt: new Date(START - DAY) });
  w.changedPaths[7] = paths;
  w.folders.dev = { ...w.env("dev"), "src/features/x.tsx": Buffer.from("novus") };
  return w;
}
const portbackOf7 = (over: Partial<PrInfo>) =>
  ({ number: 8, head: "port-back/7", labels: ["dev-bot", "port-back"], ...over });

test("a merged Novus PR with no port-back blocks its env's sync, and only its env", async () => {
  const w = novusDrift();
  w.folders["scrum-ionchef"] = files({ "src/a.ts": "old" });
  assert.deepEqual((await tick(w)).actions, ["sync:scrum-ionchef"]);
});

test("the env stays blocked while the port-back is open", async () => {
  const w = novusDrift();
  w.addPr(portbackOf7({ createdAt: FUTURE }));
  w.checksPending = true;
  assert.deepEqual((await tick(w)).actions, []);
});

test("a merged or rejected port-back releases the env", async () => {
  for (const merged of [true, false]) {
    const w = novusDrift();
    w.addPr(portbackOf7({ state: "closed", merged, mergedAt: merged ? new Date(START - DAY) : null }));
    assert.deepEqual((await tick(w)).actions, ["sync:dev"]);
  }
});

test("a fork's or an unlabelled port-back/<n> PR does not release the env", async () => {
  for (const over of [{ headRepo: "someone/tally" }, { headRepo: null }, { labels: [] }]) {
    const w = novusDrift();
    w.addPr(portbackOf7({ state: "closed", ...over }));
    assert.deepEqual((await tick(w)).actions, []);
  }
});

test("a port-back PR that cannot be merged is logged and skipped, and its env stays held", async () => {
  for (const [conflicted, mergeFails] of [[true, false], [false, true]]) {
    const w = novusDrift();
    w.addPr(portbackOf7({ mergeable: !conflicted }));
    w.pr(8).reviews.push(review("APPROVED"));
    w.mergeFails = mergeFails!;
    const events: string[] = [];
    const report = await runTick({ ...fakeDeps(w), log: (event) => { events.push(event); } }, { dryRun: false });
    assert.deepEqual(report, { actions: [], errors: [] });
    assert.ok(events.includes("port-back-blocked"));
    assert.ok(events.includes("sync-blocked"));
    assert.equal(w.pr(8).state, "open");
  }
});

test("a Novus PR with nothing to port does not block the sync", async () => {
  for (const w of [novusDrift(["apps/dev/index.html", "apps/dev/scripts/register.mjs"]), novusDrift(undefined, "novus/install-1")]) {
    assert.deepEqual((await tick(w)).actions, ["sync:dev"]);
  }
});

test("only Novus PRs merged since PORTBACK_SINCE need a port-back", async () => {
  // The fixture's Novus PR merged a day before START.
  const run = (portbackSince: string) => runTick({ ...fakeDeps(novusDrift()), portbackSince }, { dryRun: false });
  assert.deepEqual((await run(new Date(START).toISOString())).actions, ["sync:dev"]);
  assert.deepEqual((await run(new Date(START - 2 * DAY).toISOString())).actions, []);
  await assert.rejects(run("yesterday"), /not a timestamp/);
});

test("drift without a canonical change also waits out the replication delay", async () => {
  const w = world();
  w.addPr({ labels: ["dev-bot", "port-back"], state: "closed", merged: true, mergedAt: new Date(START - 60_000) });
  w.app = files({ "src/a.ts": "ported" });
  assert.deepEqual((await tick(w)).actions, []);
  assert.deepEqual((await nextDay(w)).actions, ["sync:dev", "sync:scrum-ionchef"]);
});

test("an approved env PR with a failed required check is closed and replaced", async () => {
  const w = world();
  w.app = files({ "src/a.ts": "v2" });
  w.folders["scrum-ionchef"] = w.env("scrum-ionchef");
  w.addPr({ number: 20, labels: ["dev-bot", "env:dev"], body: "Fixup: none", reviews: approved() });
  w.checksPending = true;
  assert.deepEqual((await tick(w)).actions, []);
  w.checksPending = false;
  w.failing = ["app: failure"];
  assert.deepEqual((await tick(w)).actions, ["close"]);
  assert.deepEqual((await tick(w)).actions, ["sync:dev"]);
});

test("port-back PRs are approved and merged without comments", async () => {
  const w = world();
  w.addPr({ labels: ["dev-bot", "port-back"] });
  const actions = [...(await tick(w)).actions, ...(await tick(w)).actions];
  assert.deepEqual(actions, ["approve", "merge"]);
  assert.deepEqual(w.pr(1).reviews.map((r) => [r.state, r.body]), [["APPROVED", "LGTM"]]);
});

test("refuses to run on a dirty working tree", async () => {
  const w = world();
  w.dirty = ["app/src/a.ts"];
  await assert.rejects(tick(w), /not clean/);
  assert.deepEqual(w.writes, []);
});

test("materializeReverted undoes one commit's app/ change, or returns null", async () => {
  const root = mkdtempSync(join(tmpdir(), "revert-test-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: root }).toString().trim();
  const put = (path: string, body: string) => writeFileSync(join(root, path), body);
  const commit = () => { git("add", "-A"); git("commit", "-qm", "c"); return git("rev-parse", "HEAD"); };
  mkdirSync(join(root, "app/src/lib"), { recursive: true });
  put("envs.json", JSON.stringify({ envs: { dev: { apiKey: "k", cdnHost: "h" } } }));
  put("app/index.html", "<script>__PENDO_API_KEY__ __PENDO_CDN_HOST__</script>\n");
  put("app/src/lib/analytics.ts", 'export const id = "__PENDO_AGENT_ID__";\n');
  put("app/src/a.ts", "one\n");
  git("init", "-q");
  commit();
  put("app/src/a.ts", "two\n");
  const fixup = commit();
  assert.equal((await materializeReverted(root, "dev", fixup))!["src/a.ts"]!.toString(), "one\n");
  assert.equal(readFileSync(join(root, "app/src/a.ts"), "utf8"), "two\n");
  put("app/src/a.ts", "three\n");
  commit();
  assert.equal(await materializeReverted(root, "dev", fixup), null);
});
