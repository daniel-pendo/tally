// Canned review bodies. Request-changes entries ask for something a small fixup can satisfy.
import { hashUnit } from "./schedule.ts";

export const COMMENT_POOL = [
  "Looks good overall — left a couple of notes.",
  "Reading through this now. The approach makes sense to me.",
  "Nice and focused. I'll take a closer look at the edge cases.",
  "Took a first pass, nothing alarming so far.",
  "Thanks for picking this up. The diff is easy to follow.",
  "Checked the main flow, reads well.",
  "Good change. Might be worth keeping an eye on the empty state.",
  "First pass done — naming and structure look consistent with the rest of the app.",
] as const;

export const REQUEST_CHANGES_POOL = [
  "Can we get a test for the empty state here?",
  "Could you pull the repeated logic into a small helper before we merge?",
  "Please guard the case where the list is empty.",
  "This needs a test covering the new behaviour.",
  "Can you handle the missing-value case explicitly instead of relying on the default?",
  "Small ask: give the inline condition a named helper so the intent is clear.",
] as const;

export const APPROVE_POOL = [
  "Nice, ship it.",
  "LGTM.",
  "Looks good to me, approving.",
  "All good from my side.",
  "Approved — thanks for the quick turnaround.",
] as const;

export function pick(pool: readonly string[], seed: string, step: string): string {
  return pool[Math.floor(hashUnit(`${seed}:${step}`) * pool.length)]!;
}
