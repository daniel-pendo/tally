// The returning sign-ups cohort: deterministic sign-up slots, the files a
// sign-up leaves behind, and the per-day return schedule.
//
// Nothing here touches the browser. run.ts drives the session and hands the
// storageState in; selftest.ts exercises everything in this file directly.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BrowserContext } from "playwright";
import {
  COHORT_ARCHETYPE_WEIGHTS,
  COHORT_RETENTION_DAYS,
  COHORT_RETURN_DECAY,
  COHORT_RETURN_RATE_DAY1,
  makeRng,
  type Region,
} from "./config";
import type { Archetype, Persona } from "./personas";
import { PERSONA_PASSWORD, buildNewVisitorIdentity } from "./seed-data";

/** Exactly what `context.storageState({ indexedDB: true })` returns. */
export type SavedStorageState = Awaited<ReturnType<BrowserContext["storageState"]>>;

export interface SignupMeta {
  signupId: string;
  region: Region;
  archetype: Archetype;
  /** ISO timestamp of the sign-up. */
  signupAt: string;
  displayName: string;
  username: string;
  email: string;
  visitorId: string;
  accountId: string;
  workspaceName: string;
  /** UTC date (YYYY-MM-DD) of the last session that ran against this sign-up. */
  lastSessionDate: string;
}

/** A sign-up that is fully enrolled: its meta and its state file both exist. */
export interface SignupEntry {
  meta: SignupMeta;
  stateFile: string;
}

const ARCHETYPES_IN_DRAW: Archetype[] = ["power", "regular", "casual", "explorer", "churning"];

/** Deterministic float in [0, 1) from a string, the same idea as dev-bot's schedule hashUnit. */
export function hashUnit(seed: string): number {
  const n = parseInt(createHash("sha256").update(seed).digest("hex").slice(0, 8), 16);
  return Math.min(n, 0xfffffffe) / 0xffffffff;
}

/** UTC date of `now` as YYYY-MM-DD. */
export function todayOf(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function dayNumber(isoDate: string): number {
  return Date.parse(`${isoDate.slice(0, 10)}T00:00:00Z`);
}

/** Whole UTC days since the sign-up (0 on sign-up day). */
export function ageDays(meta: SignupMeta, now: Date): number {
  return Math.round((dayNumber(todayOf(now)) - dayNumber(meta.signupAt)) / 86_400_000);
}

/** `signup-YYYYMMDD-HH-<region>-<n>`, UTC hour, n 0-based within the region's new-visitor slots. */
export function signupSlotId(now: Date, region: Region, n: number): string {
  const iso = now.toISOString();
  return `signup-${iso.slice(0, 10).replace(/-/g, "")}-${iso.slice(11, 13)}-${region}-${n}`;
}

/** Chance a sign-up of this age (UTC days) is due today; 0 outside 1..COHORT_RETENTION_DAYS. */
export function returnProbability(day: number): number {
  if (!Number.isFinite(day) || day < 1 || day > COHORT_RETENTION_DAYS) return 0;
  return COHORT_RETURN_RATE_DAY1 * COHORT_RETURN_DECAY ** (day - 1);
}

/** True when this sign-up is due on `now`'s UTC date. Deterministic per (sign-up, date). */
export function isDue(meta: SignupMeta, now: Date): boolean {
  const today = todayOf(now);
  if (meta.lastSessionDate === today) return false;
  return hashUnit(`${meta.signupId}:${today}`) < returnProbability(ageDays(meta, now));
}

/** Meta files first, state file second, so a meta file always means a complete sign-up. */
export function metaPath(stateDir: string, signupId: string): string {
  return path.join(stateDir, `${signupId}.meta.json`);
}

export function statePath(stateDir: string, signupId: string): string {
  return path.join(stateDir, `${signupId}.state.json`);
}

/** A new sign-up's persona: identity and archetype both derived from the signupId alone. */
export function signupPersona(signupId: string, region: Region): Persona {
  const rng = makeRng(`signup:${signupId}`);
  const identity = buildNewVisitorIdentity(rng);
  const archetype = rng.weighted(ARCHETYPES_IN_DRAW, (candidate) => COHORT_ARCHETYPE_WEIGHTS[candidate]);
  return {
    id: signupId,
    username: identity.username,
    email: identity.email,
    password: PERSONA_PASSWORD,
    displayName: identity.displayName,
    accountId: `acct-${signupId}`,
    region,
    archetype,
  };
}

/** The persona a returning sign-up session runs as, from what was stored at sign-up. */
export function personaFromMeta(meta: SignupMeta): Persona {
  return {
    id: meta.signupId,
    username: meta.username,
    email: meta.email,
    password: PERSONA_PASSWORD,
    displayName: meta.displayName,
    accountId: meta.accountId || `acct-${meta.signupId}`,
    region: meta.region,
    archetype: meta.archetype,
  };
}

/** Every enrolled sign-up, sorted by signupId. Missing dir means an empty cohort. */
export function readCohort(stateDir: string): SignupEntry[] {
  if (!existsSync(stateDir)) return [];
  const entries: SignupEntry[] = [];
  for (const name of readdirSync(stateDir).sort()) {
    if (!name.endsWith(".meta.json")) continue;
    try {
      const meta = JSON.parse(readFileSync(path.join(stateDir, name), "utf8")) as SignupMeta;
      const stateFile = statePath(stateDir, meta.signupId);
      if (typeof meta.signupId === "string" && existsSync(stateFile)) entries.push({ meta, stateFile });
    } catch {
      // A half-written or hand-edited meta file is not a sign-up we can run.
    }
  }
  return entries;
}

export function writeSignup(stateDir: string, meta: SignupMeta, state: SavedStorageState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath(stateDir, meta.signupId), JSON.stringify(state), "utf8");
  writeFileSync(metaPath(stateDir, meta.signupId), JSON.stringify(meta, null, 2), "utf8");
}

/** Overwrites an enrolled sign-up's state and meta after a session ran against it. */
export function saveReturn(stateDir: string, meta: SignupMeta, state: SavedStorageState): void {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(statePath(stateDir, meta.signupId), JSON.stringify(state), "utf8");
  writeFileSync(metaPath(stateDir, meta.signupId), JSON.stringify(meta, null, 2), "utf8");
}

function remove(file: string): void {
  try {
    rmSync(file);
  } catch {
    // Already gone.
  }
}

/** Deletes sign-ups older than COHORT_RETENTION_DAYS + 1 and state files with no meta. */
export function pruneCohort(stateDir: string, now: Date): void {
  if (!existsSync(stateDir)) return;
  const keep = new Set<string>();
  for (const entry of readCohort(stateDir)) {
    if (ageDays(entry.meta, now) > COHORT_RETENTION_DAYS + 1) {
      remove(metaPath(stateDir, entry.meta.signupId));
      remove(entry.stateFile);
    } else {
      keep.add(entry.meta.signupId);
    }
  }
  for (const name of readdirSync(stateDir)) {
    if (!name.endsWith(".state.json")) continue;
    const signupId = name.slice(0, -".state.json".length);
    if (!keep.has(signupId)) remove(path.join(stateDir, name));
  }
}

/**
 * Enrolled sign-ups due on `now`'s UTC date, youngest first: with a per-run
 * cap, D1/D2 returns are what the feature exists to show, so the newest
 * sign-ups must not be starved by the oldest ones. Ties break by signupId.
 */
export function dueSignups(entries: readonly SignupEntry[], now: Date): SignupMeta[] {
  return entries
    .map((entry) => entry.meta)
    .filter((meta) => isDue(meta, now))
    .sort((a, b) => ageDays(a, now) - ageDays(b, now) || (a.signupId < b.signupId ? -1 : a.signupId > b.signupId ? 1 : 0));
}
