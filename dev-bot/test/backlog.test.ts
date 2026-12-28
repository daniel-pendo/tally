import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { validateBacklog, pickNext } from "../backlog/schema.ts";

const issue = (id: string, type: "feature" | "fix") => ({
  id, type, area: "budgets", title: `t ${id}`, body: "b", size: "S",
});

test("validateBacklog rejects duplicate ids, bad ids and missing fields", () => {
  assert.equal(validateBacklog([issue("feat-0001", "feature")]).length, 1);
  assert.throws(() => validateBacklog([issue("feat-0001", "feature"), issue("feat-0001", "feature")]), /duplicate/);
  assert.throws(() => validateBacklog([issue("x-1", "fix")]), /id/);
  assert.throws(() => validateBacklog([issue("feat-0001", "fix")]), /id/);
  assert.throws(() => validateBacklog([{ ...issue("fix-0001", "fix"), body: "" }]), /body/);
});

test("pickNext takes the next feature and the next three fixes in id order", () => {
  const issues = validateBacklog([
    issue("feat-0001", "feature"), issue("feat-0002", "feature"), issue("feat-0003", "feature"),
    issue("fix-0001", "fix"), issue("fix-0002", "fix"), issue("fix-0003", "fix"), issue("fix-0004", "fix"),
  ]);
  const picked = pickNext(issues, { feature: 1, fix: 1 });
  assert.deepEqual(picked.feature.id, "feat-0002");
  assert.deepEqual(picked.fixes.map((i) => i.id), ["fix-0002", "fix-0003", "fix-0004"]);
  assert.throws(() => pickNext(issues, { feature: 3, fix: 0 }), /backlog exhausted/);
  assert.throws(() => pickNext(issues, { feature: 0, fix: 2 }), /backlog exhausted/);
});

test("the committed backlog validates and holds features and fixes", () => {
  const issues = validateBacklog(JSON.parse(readFileSync(new URL("../backlog/issues.json", import.meta.url), "utf8")));
  assert.ok(issues.some((i) => i.type === "feature") && issues.some((i) => i.type === "fix"));
  assert.ok(issues.filter((i) => i.type === "feature").every((i) => i.body.includes("Usage-bot coverage:")));
});
