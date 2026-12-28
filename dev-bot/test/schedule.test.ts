import assert from "node:assert/strict";
import { test } from "node:test";
import { APPROVE_POOL, COMMENT_POOL, REQUEST_CHANGES_POOL, pick } from "../lib/comments.ts";
import { hashUnit, delayMinutes, planReview, wantsRequestChanges, type PrSnapshot, type Review } from "../lib/schedule.ts";

const at = (min: number) => new Date(Date.UTC(2026, 11, 28, 12, 0) + min * 60_000);
const pr = (over: Partial<PrSnapshot>): PrSnapshot => ({
  number: 7, createdAt: at(0), reviews: [], comments: [], commits: [],
  checksGreen: true, hasPendingFixup: false, ...over,
});
const seed = "feat-0001";
const review = (login: string, state: Review["state"], min: number): Review => ({ login, state, submittedAt: at(min), body: "b" });
const seedWhere = (rc: boolean) =>
  Array.from({ length: 100 }, (_, i) => `feat-${i}`).find((s) => wantsRequestChanges(s) === rc)!;

test("hashUnit is deterministic and in [0,1)", () => {
  assert.equal(hashUnit("a"), hashUnit("a"));
  assert.ok(hashUnit("a") >= 0 && hashUnit("a") < 1);
  assert.notEqual(hashUnit("a"), hashUnit("b"));
});

test("delayMinutes stays inside the range and is deterministic", () => {
  const d = delayMinutes("feat-0001", "comment", [15, 90]);
  assert.ok(d >= 15 && d <= 90);
  assert.equal(d, delayMinutes("feat-0001", "comment", [15, 90]));
});

test("a fresh PR plans nothing until the first delay passes", () => {
  assert.equal(planReview(seed, ["review-a"], pr({}), at(1)), null);
  const first = planReview(seed, ["review-a"], pr({}), at(500));
  assert.deepEqual({ kind: first?.kind, reviewer: first?.reviewer }, { kind: "comment", reviewer: "review-a" });
});

test("after the comment the next step is request-changes or approve, then merge", () => {
  const commented = pr({ reviews: [{ login: "review-a", state: "COMMENTED", submittedAt: at(30), body: "b" }] });
  const next = planReview(seed, ["review-a"], commented, at(500));
  assert.ok(next?.kind === "request-changes" || next?.kind === "approve");
  if (next?.kind === "approve") {
    const approved = pr({ reviews: [
      { login: "review-a", state: "COMMENTED", submittedAt: at(30), body: "b" },
      { login: "review-a", state: "APPROVED", submittedAt: at(60), body: "a" },
    ] });
    assert.equal(planReview(seed, ["review-a"], approved, at(500))?.kind, "merge");
    assert.equal(planReview(seed, ["review-a"], { ...approved, checksGreen: false }, at(500)), null);
  }
});

test("a pending fixup is requested, then approved after the fixup commit exists", () => {
  const pending = pr({
    hasPendingFixup: true,
    reviews: [{ login: "review-a", state: "COMMENTED", submittedAt: at(30), body: "b" }],
  });
  assert.equal(planReview(seed, ["review-a"], pending, at(500))?.kind, "request-changes");
  const requested = pr({
    hasPendingFixup: true,
    reviews: [
      { login: "review-a", state: "COMMENTED", submittedAt: at(30), body: "b" },
      { login: "review-a", state: "CHANGES_REQUESTED", submittedAt: at(90), body: "rc" },
    ],
  });
  assert.equal(planReview(seed, ["review-a"], requested, at(500))?.kind, "push-fixup");
  const fixed = pr({
    hasPendingFixup: true,
    reviews: requested.reviews,
    commits: [{ sha: "b", message: "fix(<env>): address review feedback", date: at(100) }],
  });
  assert.equal(planReview(seed, ["review-a"], fixed, at(500))?.kind, "approve");
});

test("two reviewers: both approve before merge", () => {
  const one = pr({ reviews: [
    { login: "review-a", state: "COMMENTED", submittedAt: at(10), body: "b" },
    { login: "review-a", state: "APPROVED", submittedAt: at(20), body: "a" },
  ] });
  const next = planReview(seed, ["review-a", "review-b"], one, at(500));
  assert.equal(next?.reviewer, "review-b");
  assert.ok(next?.kind === "comment" || next?.kind === "approve");
});

test("two reviewers without a fixup cycle: comment, comment, approve, approve, merge", () => {
  const s = seedWhere(false);
  const both = ["review-a", "review-b"];
  const reviews: Review[] = [];
  const steps: string[] = [];
  for (let now = 500; now <= 2500; now += 500) {
    const next = planReview(s, both, pr({ reviews }), at(now))!;
    steps.push(`${next.kind}:${next.reviewer ?? ""}`);
    if (next.kind === "comment") reviews.push(review(next.reviewer!, "COMMENTED", now));
    if (next.kind === "approve") reviews.push(review(next.reviewer!, "APPROVED", now));
  }
  assert.deepEqual(steps, ["comment:review-a", "comment:review-b", "approve:review-a", "approve:review-b", "merge:"]);
});

test("a canonical request-changes cycle plans an agent fixup, then approve", () => {
  const s = seedWhere(true);
  const reviews = [review("review-a", "COMMENTED", 30), review("review-a", "CHANGES_REQUESTED", 90)];
  assert.equal(planReview(s, ["review-a"], pr({ reviews }), at(500))?.kind, "fixup");
  const commits = [{ sha: "c", message: "fix: address review feedback", date: at(600) }];
  assert.equal(planReview(s, ["review-a"], pr({ reviews, commits }), at(601)), null);
  assert.equal(planReview(s, ["review-a"], pr({ reviews, commits }), at(1000))?.kind, "approve");
});

test("after an env fixup is pushed the approve delay counts from the fixup commit", () => {
  const s = seedWhere(false);
  const snapshot = pr({
    reviews: [review("review-a", "COMMENTED", 30), review("review-a", "CHANGES_REQUESTED", 90)],
    commits: [{ sha: "c", message: "fix(dev): address review feedback", date: at(600) }],
  });
  assert.equal(planReview(s, ["review-a"], snapshot, at(601)), null);
  assert.equal(planReview(s, ["review-a"], snapshot, at(1000))?.kind, "approve");
});

test("a check fixup on an approved PR does not reopen the review", () => {
  const snapshot = pr({
    reviews: [review("review-a", "COMMENTED", 30), review("review-a", "APPROVED", 60)],
    commits: [{ sha: "c", message: "fix: address review feedback", date: at(100) }],
  });
  assert.equal(planReview(seedWhere(false), ["review-a"], snapshot, at(500))?.kind, "merge");
});

test("merge waits for its delay after the last approval", () => {
  const s = Array.from({ length: 500 }, (_, i) => `feat-${i}`)
    .find((id) => !wantsRequestChanges(id) && delayMinutes(id, "merge", [0, 15]) > 0)!;
  const approved = pr({ reviews: [review("review-a", "COMMENTED", 30), review("review-a", "APPROVED", 60)] });
  assert.equal(planReview(s, ["review-a"], approved, at(60)), null);
  assert.equal(planReview(s, ["review-a"], approved, at(75))?.kind, "merge");
  assert.equal(planReview(s, ["review-a"], { ...approved, checksGreen: false }, at(75)), null);
});

test("pick returns a member of its pool, deterministically", () => {
  const pools: ReadonlyArray<readonly string[]> = [COMMENT_POOL, REQUEST_CHANGES_POOL, APPROVE_POOL];
  for (const pool of pools) {
    const body = pick(pool, seed, "comment");
    assert.ok(pool.includes(body));
    assert.equal(pick(pool, seed, "comment"), body);
  }
  assert.deepEqual([COMMENT_POOL.length, REQUEST_CHANGES_POOL.length, APPROVE_POOL.length], [8, 6, 5]);
});

test("canFixup: false skips the request-changes cycle: comment, approve, merge", () => {
  const s = seedWhere(true);
  const reviews: Review[] = [];
  const steps: string[] = [];
  for (let now = 500; now <= 1500; now += 500) {
    const next = planReview(s, ["review-a"], pr({ reviews, canFixup: false }), at(now))!;
    steps.push(next.kind);
    if (next.kind === "comment") reviews.push(review("review-a", "COMMENTED", now));
    if (next.kind === "approve") reviews.push(review("review-a", "APPROVED", now));
  }
  assert.deepEqual(steps, ["comment", "approve", "merge"]);
});

test("canFixup: false still counts the approve delay from an already pushed fixup", () => {
  const snapshot = pr({
    canFixup: false,
    reviews: [review("review-a", "COMMENTED", 30), review("review-a", "CHANGES_REQUESTED", 90)],
    commits: [{ sha: "c", message: "fix(dev): address review feedback", date: at(600) }],
  });
  assert.equal(planReview(seedWhere(true), ["review-a"], snapshot, at(601)), null);
  assert.equal(planReview(seedWhere(true), ["review-a"], snapshot, at(1000))?.kind, "approve");
});

test("an approval by reviewers[0] ends the cycle when the fixup never landed", () => {
  const s = seedWhere(true);
  const reviews = [
    review("review-a", "COMMENTED", 30),
    review("review-a", "CHANGES_REQUESTED", 90),
    review("review-a", "APPROVED", 120),
  ];
  for (const hasPendingFixup of [false, true]) {
    assert.equal(planReview(s, ["review-a"], pr({ reviews, hasPendingFixup }), at(500))?.kind, "merge");
  }
  const two = pr({ reviews: [...reviews, review("review-b", "COMMENTED", 40)] });
  const next = planReview(s, ["review-a", "review-b"], two, at(500));
  assert.deepEqual({ kind: next?.kind, reviewer: next?.reviewer }, { kind: "approve", reviewer: "review-b" });
});
