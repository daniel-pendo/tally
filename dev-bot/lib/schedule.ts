// Stateless review schedule: every delay is a hash of the seed, and a step is done only
// when the API shows its review or commit, so a repeated tick plans the same thing.
import { createHash } from "node:crypto";
import { DELAYS } from "../config.ts";

export interface Review { login: string; state: "COMMENTED" | "CHANGES_REQUESTED" | "APPROVED" | "DISMISSED"; submittedAt: Date; body: string; }
export interface IssueComment { login: string; createdAt: Date; body: string; }
export interface PrSnapshot {
  number: number; createdAt: Date; reviews: Review[]; comments: IssueComment[];
  commits: Array<{ sha: string; message: string; date: Date }>;
  checksGreen: boolean; hasPendingFixup: boolean;
  /** false: no fixup can be made, so no request-changes or fixup step is ever planned. */
  canFixup?: boolean;
}
export interface PlannedAction { kind: "comment" | "request-changes" | "approve" | "fixup" | "push-fixup" | "merge"; reviewer?: string; body?: string; }

type Range = [number, number];
const LATER_COMMENT: Range = [10, 60];
const LATER_APPROVE: Range = [10, 45];
const FIXUP: Range = [15, 60];

export function hashUnit(seed: string): number {
  const n = parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16);
  return Math.min(n, 0xfffffffe) / 0xffffffff;
}

export function delayMinutes(seed: string, step: string, [min, max]: Range): number {
  return min + Math.floor(hashUnit(`${seed}:${step}`) * (max - min + 1));
}

export function wantsRequestChanges(issueId: string): boolean {
  return hashUnit(`${issueId}:rc`) < 0.5;
}

interface Step { name: string; delay: Range; action: PlannedAction; doneAt: Date | undefined; }

export function planReview(seed: string, reviewers: string[], pr: PrSnapshot, now: Date): PlannedAction | null {
  const reviewAt = (login: string | undefined, state: Review["state"]) =>
    pr.reviews.find((r) => r.login === login && r.state === state)?.submittedAt;
  const fixedAt = pr.commits.find((c) => /^fix[(:]/.test(c.message) && c.message.includes("address review feedback"))?.date;

  const steps: Step[] = reviewers.map((reviewer, i) => ({
    name: `comment:${i}`, delay: i === 0 ? DELAYS.comment : LATER_COMMENT,
    action: { kind: "comment", reviewer }, doneAt: reviewAt(reviewer, "COMMENTED"),
  }));

  // An existing request keeps the cycle in the list after hasPendingFixup clears, so the
  // approve delay still counts from the fixup commit.
  const requestedAt = reviewAt(reviewers[0], "CHANGES_REQUESTED");
  if (wantsRequestChanges(seed) || pr.hasPendingFixup || requestedAt) {
    const cycle: Step[] = [
      { name: "request-changes", delay: DELAYS.requestChanges, action: { kind: "request-changes", reviewer: reviewers[0] }, doneAt: requestedAt },
      { name: "fixup", delay: FIXUP, action: { kind: pr.hasPendingFixup ? "push-fixup" : "fixup" }, doneAt: fixedAt },
    ];
    // The cycle is over when no fixup is possible or reviewers[0] approved anyway; only
    // finished steps stay, as the anchor for the approve delay.
    const over = pr.canFixup === false || reviewAt(reviewers[0], "APPROVED") !== undefined;
    steps.push(...(over ? cycle.filter((step) => step.doneAt) : cycle));
  }

  const approvals = reviewers.map((reviewer) => reviewAt(reviewer, "APPROVED"));
  reviewers.forEach((reviewer, i) => steps.push({
    name: `approve:${i}`, delay: i === 0 ? DELAYS.approve : LATER_APPROVE,
    action: { kind: "approve", reviewer }, doneAt: approvals[i],
  }));

  let anchor = pr.createdAt.getTime();
  const due = (name: string, delay: Range) => now.getTime() >= anchor + delayMinutes(seed, name, delay) * 60_000;
  for (const step of steps) {
    if (!step.doneAt) return due(step.name, step.delay) ? step.action : null;
    anchor = step.doneAt.getTime();
  }

  // Every approve step is done here; the merge delay counts from the latest approval.
  anchor = Math.max(anchor, ...approvals.map((d) => d!.getTime()));
  return pr.checksGreen && due("merge", DELAYS.merge) ? { kind: "merge" } : null;
}
