import assert from "node:assert/strict";
import { test } from "node:test";
import { makeGithub, REQUIRED_CHECKS } from "../lib/github.ts";

const rawPr = { number: 5, title: "t", body: "b", head: { ref: "h" }, base: { ref: "main" }, state: "open", merged: false, created_at: "2026-12-28T00:00:00Z", labels: [] as Array<{ name: string }>, user: { login: "dev-a" }, merge_commit_sha: null };

interface Call { url: string; method: string; body: Record<string, any> | undefined; headers: Record<string, string>; }

function fake(reply: (call: Call) => { status?: number; body?: unknown }) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    const call: Call = {
      url, method: init.method ?? "GET", headers: init.headers as Record<string, string>,
      body: init.body ? (JSON.parse(String(init.body)) as Record<string, any>) : undefined,
    };
    calls.push(call);
    const { status = 200, body = {} } = reply(call);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { calls, gh: makeGithub("tok", fetchImpl) };
}

test("createPr posts title, base, head, body and labels", async () => {
  const { calls, gh } = fake(() => ({ status: 201, body: rawPr }));
  const pr = await gh.createPr({ head: "h", base: "main", title: "t", body: "b", labels: ["dev-bot"] });
  assert.equal(pr.number, 5);
  assert.match(calls[0].url, /\/repos\/daniel-pendo\/tally\/pulls$/);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].body?.labels[0], "dev-bot");
  assert.equal(calls[0].headers.authorization, "Bearer tok");
});

test("createPr applies labels through the issues API, which the pulls API cannot do", async () => {
  const { calls, gh } = fake(() => ({ status: 201, body: rawPr }));
  const pr = await gh.createPr({ head: "h", base: "main", title: "t", body: "b", labels: ["dev-bot"] });
  assert.match(calls[1].url, /\/issues\/5\/labels$/);
  assert.equal(calls[1].method, "POST");
  assert.deepEqual(calls[1].body, { labels: ["dev-bot"] });
  assert.deepEqual(pr.labels, ["dev-bot"]);
});

test("getPr reads the base and head shas", async () => {
  const { gh } = fake(() => ({ body: { ...rawPr, head: { ref: "h", sha: "head1" }, base: { ref: "main", sha: "base1" } } }));
  const pr = await gh.getPr(5);
  assert.deepEqual([pr.head, pr.headSha, pr.base, pr.baseSha], ["h", "head1", "main", "base1"]);
});

test("getPr reads mergeable and the head repo, null when unknown", async () => {
  const get = (over: object) => fake(() => ({ body: { ...rawPr, ...over } })).gh.getPr(5);
  const known = await get({ mergeable: false, head: { ref: "h", repo: { full_name: "someone/tally" } } });
  assert.deepEqual([known.mergeable, known.headRepo], [false, "someone/tally"]);
  // GitHub is still computing mergeable, and the fork was deleted.
  const unknown = await get({ mergeable: null, head: { ref: "h", repo: null } });
  assert.deepEqual([unknown.mergeable, unknown.headRepo], [null, null]);
  // The list endpoint has no mergeable field at all.
  assert.equal((await get({})).mergeable, null);
});

test("listPrs keeps PRs with every label and reads merged from merged_at", async () => {
  // The list endpoint returns merged_at and no merged field.
  const { merged: _, ...listed } = rawPr;
  const { calls, gh } = fake(() => ({ body: [
    { ...listed, number: 1, state: "closed", merged_at: "2026-12-28T01:00:00Z", labels: [{ name: "dev-bot" }, { name: "canonical" }] },
    { ...listed, number: 2, state: "closed", merged_at: null, labels: [{ name: "dev-bot" }, { name: "canonical" }] },
    { ...listed, number: 3, state: "closed", merged_at: null, labels: [{ name: "dev-bot" }] },
  ] }));
  const prs = await gh.listPrs({ state: "closed", labels: ["dev-bot", "canonical"], base: "main" });
  assert.deepEqual(prs.map((pr) => [pr.number, pr.merged]), [[1, true], [2, false]]);
  assert.match(calls[0].url, /state=closed.*per_page=100|per_page=100.*state=closed/);
  assert.match(calls[0].url, /base=main/);
});

test("reviews and commits map to the schedule types and drop pending reviews", async () => {
  const { gh } = fake(({ url }) => ({ body: url.includes("/reviews")
    ? [
      { user: { login: "review-a" }, state: "APPROVED", submitted_at: "2026-12-28T02:00:00Z", body: "ok" },
      { user: { login: "review-a" }, state: "PENDING", body: "" },
    ]
    : [{ sha: "abc", commit: { message: "one", committer: { date: "2026-12-28T03:00:00Z" } } }] }));
  assert.deepEqual(await gh.reviews(5), [{ login: "review-a", state: "APPROVED", submittedAt: new Date("2026-12-28T02:00:00Z"), body: "ok" }]);
  assert.deepEqual(await gh.commits(5), [{ sha: "abc", message: "one", date: new Date("2026-12-28T03:00:00Z") }]);
});

test("ensureLabel creates the label only on 404", async () => {
  const missing = fake(({ method }) => (method === "GET" ? { status: 404 } : { status: 201 }));
  await missing.gh.ensureLabel("port-back");
  assert.deepEqual(missing.calls[1].body, { name: "port-back", color: "5319e7" });
  const present = fake(() => ({}));
  await present.gh.ensureLabel("port-back");
  assert.equal(present.calls.length, 1);
});

test("a failed request names status, method and path but never the token", async () => {
  const { gh } = fake(() => ({ status: 422, body: { message: "bad tok" } }));
  await assert.rejects(gh.merge(5), (err: Error) => {
    assert.match(err.message, /^GitHub 422 PUT \/pulls\/5\/merge: /);
    assert.doesNotMatch(err.message, /tok/);
    return true;
  });
});

test("checksGreen requires every REQUIRED_CHECKS name to have conclusion success", async () => {
  const runs = (conclusions: Array<string | null>) => (async () => new Response(JSON.stringify({
    check_runs: REQUIRED_CHECKS.map((name, i) => ({ name, conclusion: conclusions[i], status: conclusions[i] ? "completed" : "in_progress" })),
  }), { status: 200 })) as typeof fetch;
  assert.equal(await makeGithub("t", runs(["success", "success", "success", "success"])).checksGreen("sha"), true);
  assert.equal(await makeGithub("t", runs(["success", "failure", "success", "success"])).checksGreen("sha"), false);
  assert.equal(await makeGithub("t", runs(["success", null, "success", "success"])).checksGreen("sha"), false);
  assert.equal(await makeGithub("t", runs(["success", "success", "success", "skipped"])).checksGreen("sha"), false);
  assert.equal(await makeGithub("t", runs([])).checksGreen("sha"), false);
});

test("listPrs follows pages until a short one and filters labels on every page", async () => {
  const item = (number: number, label = "dev-bot") => ({ ...rawPr, number, state: "closed", labels: [{ name: label }] });
  const { calls, gh } = fake(({ url }) => ({
    body: new URL(url).searchParams.get("page") === "1"
      ? Array.from({ length: 100 }, (_, i) => item(i + 1, i === 0 ? "other" : "dev-bot"))
      : [item(101), item(102, "other")],
  }));
  const prs = await gh.listPrs({ state: "closed", labels: ["dev-bot"] });
  assert.deepEqual(calls.map((call) => new URL(call.url).searchParams.get("page")), ["1", "2"]);
  assert.deepEqual(prs.map((pr) => pr.number), Array.from({ length: 100 }, (_, i) => i + 2));
});

test("failedChecks lists finished required failures, not pending or unrelated runs", async () => {
  const runs = [
    { name: "app", status: "completed", conclusion: "failure", output: { title: "2 tests failed", summary: null } },
    { name: "bot", status: "in_progress", conclusion: null },
    { name: "scripts", status: "completed", conclusion: "success" },
    { name: "preview", status: "completed", conclusion: "failure" },
  ];
  const { gh } = fake(() => ({ body: { check_runs: runs } }));
  assert.deepEqual(await gh.failedChecks("sha"), ["app: failure\n2 tests failed"]);
});

test("failedChecks counts every completed conclusion except success", async () => {
  const failedFor = async (status: string, conclusion: string | null) =>
    fake(() => ({ body: { check_runs: [{ name: "app", status, conclusion }] } })).gh.failedChecks("sha");
  for (const conclusion of ["failure", "cancelled", "timed_out", "action_required", "startup_failure", "neutral", "stale", "skipped"]) {
    assert.deepEqual(await failedFor("completed", conclusion), [`app: ${conclusion}`]);
  }
  assert.deepEqual(await failedFor("completed", "success"), []);
  for (const status of ["queued", "in_progress", "pending"]) assert.deepEqual(await failedFor(status, null), []);
});
