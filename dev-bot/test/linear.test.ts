import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLinear, pickedCounts, dueForArchive, type LinearIssue } from "../lib/linear.ts";

const issue = (over: Partial<LinearIssue>): LinearIssue => ({
  id: "i", identifier: "TAL-1", title: "t", state: "Done", labels: [], description: "",
  completedAt: null, canceledAt: null, createdAt: "2026-12-20T00:00:00.000Z", ...over,
});

test("pickedCounts counts dev-bot issues per type label, archived included", () => {
  const issues = [
    issue({ id: "1", labels: ["dev-bot", "feature"] }),
    issue({ id: "2", labels: ["dev-bot", "fix"] }),
    issue({ id: "3", labels: ["dev-bot", "fix"] }),
    issue({ id: "4", labels: ["feature"] }),            // not ours
  ];
  assert.deepEqual(pickedCounts(issues, { bot: "dev-bot", feature: "feature", fix: "fix" }), { feature: 1, fix: 2 });
});

test("dueForArchive picks Done issues completed before the retention cutoff only", () => {
  const now = new Date("2026-12-28T12:00:00Z");
  const issues = [
    issue({ id: "old", state: "Done", completedAt: "2026-12-20T12:00:00Z" }),
    issue({ id: "new", state: "Done", completedAt: "2026-12-27T12:00:00Z" }),
    issue({ id: "wip", state: "In Progress", completedAt: null }),
    issue({ id: "canceled", state: "Canceled", completedAt: "2026-12-01T00:00:00Z" }),
  ];
  assert.deepEqual(dueForArchive(issues, now, 7).map((i) => i.id), ["old"]);
});

test("dueForArchive also picks old Canceled issues, with or without the bot label", () => {
  const issues = [
    issue({ id: "old", state: "Canceled", labels: ["dev-bot"], canceledAt: "2026-12-20T12:00:00Z" }),
    issue({ id: "old-other", state: "Canceled", canceledAt: "2026-12-20T12:00:00Z" }),
    issue({ id: "recent", state: "Canceled", canceledAt: "2026-12-27T12:00:00Z" }),
    issue({ id: "reopened", state: "In Progress", canceledAt: "2026-12-01T00:00:00Z" }),
  ];
  assert.deepEqual(dueForArchive(issues, new Date("2026-12-28T12:00:00Z"), 7).map((i) => i.id), ["old", "old-other"]);
});

test("issues() sends the raw key, includeArchived and follows pagination", async () => {
  const pages = [
    { data: { issues: { nodes: [{ id: "1", identifier: "TAL-1", title: "t", state: { name: "Done" }, labels: { nodes: [] }, description: "", completedAt: null, createdAt: "x" }], pageInfo: { hasNextPage: true, endCursor: "c1" } } } },
    { data: { issues: { nodes: [{ id: "2", identifier: "TAL-2", title: "t2", state: { name: "Canceled" }, labels: { nodes: [{ name: "dev-bot" }] }, description: "", completedAt: null, canceledAt: "y", createdAt: "x" }], pageInfo: { hasNextPage: false, endCursor: null } } } },
  ];
  const calls: Array<{ auth: string | null; body: string }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push({ auth: new Headers(init.headers).get("authorization"), body: String(init.body) });
    return new Response(JSON.stringify(pages.shift()), { status: 200 });
  }) as typeof fetch;
  const linear = makeLinear("lin_api_x", fetchImpl);
  const all = await linear.issues(true);
  assert.equal(all.length, 2);
  assert.equal(all[1].labels[0], "dev-bot");
  assert.equal(calls[0].auth, "lin_api_x");
  assert.equal(all[1].canceledAt, "y");
  assert.match(calls[0].body, /canceledAt/);
  assert.match(calls[0].body, /includeArchived/);
  assert.match(calls[1].body, /"after":"c1"/);
});

function labelFetch(existing: Array<{ id: string; name: string; team: { key: string } | null }>) {
  const calls: Array<{ query: string; variables: Record<string, unknown> }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const call = JSON.parse(String(init.body));
    calls.push(call);
    const data = call.query.includes("issueLabelCreate") ? { issueLabelCreate: { issueLabel: { id: "created" } } }
      : call.query.includes("issueLabels(") ? { issueLabels: { nodes: existing } }
      : { teams: { nodes: [{ id: "team-id" }] } };
    return new Response(JSON.stringify({ data }), { status: 200 });
  }) as typeof fetch;
  const creates = () => calls.filter((c) => c.query.includes("issueLabelCreate"));
  return { fetchImpl, calls, creates };
}

test("ensureLabel reuses a workspace-level label", async () => {
  const fake = labelFetch([{ id: "ws", name: "fix", team: null }]);
  assert.equal(await makeLinear("k", fake.fetchImpl).ensureLabel("fix"), "ws");
  assert.equal(fake.creates().length, 0);
});

test("ensureLabel reuses a team label whose case differs", async () => {
  const fake = labelFetch([{ id: "cased", name: "Feature", team: { key: "TAL" } }]);
  assert.equal(await makeLinear("k", fake.fetchImpl).ensureLabel("feature"), "cased");
  assert.match(fake.calls[0].query, /eqIgnoreCase/);
  assert.deepEqual(fake.calls[0].variables, { name: "feature" });
  assert.equal(fake.creates().length, 0);
});

test("ensureLabel creates a team label when only another team has the name", async () => {
  const fake = labelFetch([{ id: "other", name: "dev-bot", team: { key: "OTH" } }]);
  assert.equal(await makeLinear("k", fake.fetchImpl).ensureLabel("dev-bot"), "created");
  assert.deepEqual(fake.creates().map((c) => c.variables), [{ input: { teamId: "team-id", name: "dev-bot" } }]);
});

test("pickedCounts matches label names regardless of case", () => {
  const issues = [issue({ labels: ["Dev-Bot", "Feature"] })];
  assert.deepEqual(pickedCounts(issues, { bot: "dev-bot", feature: "feature", fix: "fix" }), { feature: 1, fix: 0 });
});

test("updateDescription sends issueUpdate with the description", async () => {
  const calls: Array<{ query: string; variables: unknown }> = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ data: { issueUpdate: { success: true } } }), { status: 200 });
  }) as typeof fetch;
  await makeLinear("k", fetchImpl).updateDescription("issue-1", "b\nPR: #7");
  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /issueUpdate/);
  assert.deepEqual(calls[0].variables, { id: "issue-1", input: { description: "b\nPR: #7" } });
});
