import assert from "node:assert/strict";
import { test } from "node:test";
import { makeLinear, pickedCounts, dueForArchive, type LinearIssue } from "../lib/linear.ts";

const issue = (over: Partial<LinearIssue>): LinearIssue => ({
  id: "i", identifier: "TAL-1", title: "t", state: "Done", labels: [], description: "",
  completedAt: null, createdAt: "2026-12-20T00:00:00.000Z", ...over,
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

test("issues() sends the raw key, includeArchived and follows pagination", async () => {
  const pages = [
    { data: { issues: { nodes: [{ id: "1", identifier: "TAL-1", title: "t", state: { name: "Done" }, labels: { nodes: [] }, description: "", completedAt: null, createdAt: "x" }], pageInfo: { hasNextPage: true, endCursor: "c1" } } } },
    { data: { issues: { nodes: [{ id: "2", identifier: "TAL-2", title: "t2", state: { name: "Done" }, labels: { nodes: [{ name: "dev-bot" }] }, description: "", completedAt: null, createdAt: "x" }], pageInfo: { hasNextPage: false, endCursor: null } } } },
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
  assert.match(calls[0].body, /includeArchived/);
  assert.match(calls[1].body, /"after":"c1"/);
});
