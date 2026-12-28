import { LABELS, REPO } from "../config.ts";
import type { IssueComment, Review } from "./schedule.ts";

export interface PrInfo {
  number: number; title: string; body: string; head: string; base: string;
  state: "open" | "closed"; merged: boolean; createdAt: Date; labels: string[];
  mergedAt?: Date | null;
  user: string; mergeCommitSha: string | null;
  /** The tip of the PR's branch, and of its base branch when GitHub last recorded it. */
  baseSha?: string; headSha?: string;
  /** false: conflicts with its base. null: not known. Only getPr knows it, never listPrs. */
  mergeable: boolean | null;
  /** owner/name of the repo the head branch is in; null when that fork was deleted. */
  headRepo: string | null;
}
export interface GithubClient {
  listPrs(opts: { state: "open" | "closed"; labels?: string[]; base?: string }): Promise<PrInfo[]>;
  getPr(n: number): Promise<PrInfo>;
  createPr(input: { head: string; base: string; title: string; body: string; labels?: string[] }): Promise<PrInfo>;
  reviews(n: number): Promise<Review[]>;
  comments(n: number): Promise<IssueComment[]>;
  commits(n: number): Promise<Array<{ sha: string; message: string; date: Date }>>;
  files(n: number): Promise<Array<{ path: string; status: string }>>;
  postReview(n: number, event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE", body: string): Promise<void>;
  postComment(n: number, body: string): Promise<void>;
  merge(n: number): Promise<void>;
  closePr(n: number): Promise<void>;
  updateBase(n: number, base: string): Promise<void>;
  ensureLabel(name: string): Promise<void>;
  checksGreen(sha: string): Promise<boolean>;
  /** Required check runs that finished with anything but success; pending runs are not listed. */
  failedChecks(sha: string): Promise<string[]>;
}

export const REQUIRED_CHECKS = ["app", "scripts", "bot", "dev-bot"] as const;

interface RawPr {
  number: number; title: string; body: string | null; head: { ref: string; sha?: string; repo?: { full_name: string } | null }; base: { ref: string; sha?: string };
  state: "open" | "closed"; merged?: boolean; merged_at?: string | null; created_at: string;
  labels: Array<{ name: string }>; user: { login: string } | null; merge_commit_sha: string | null;
  mergeable?: boolean | null;
}

// The list endpoint has merged_at but no merged field.
const toPr = (raw: RawPr): PrInfo => ({
  number: raw.number, title: raw.title, body: raw.body ?? "", head: raw.head.ref, base: raw.base.ref,
  state: raw.state, merged: raw.merged ?? Boolean(raw.merged_at), createdAt: new Date(raw.created_at),
  labels: raw.labels.map((label) => label.name), user: raw.user?.login ?? "",
  mergeCommitSha: raw.merge_commit_sha,
  baseSha: raw.base.sha,
  headSha: raw.head.sha,
  mergeable: raw.mergeable ?? null,
  headRepo: raw.head.repo?.full_name ?? null,
  mergedAt: raw.merged_at ? new Date(raw.merged_at) : null,
});

/** Whether `pr` is our port-back of Novus PR `n`. Anyone can use the branch name in a fork, but not the label. */
export const isPortbackOf = (pr: PrInfo, n: number): boolean =>
  pr.head === `port-back/${n}` && pr.labels.includes(LABELS.portback) && pr.headRepo === REPO;

export function makeGithub(token: string, fetchImpl: typeof fetch = fetch): GithubClient {
  async function send(method: string, path: string, body?: unknown): Promise<Response> {
    return fetchImpl(`https://api.github.com/repos/${REPO}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async function fail(res: Response, method: string, path: string): Promise<never> {
    const text = await res.text();
    throw new Error(`GitHub ${res.status} ${method} ${path}: ${token ? text.replaceAll(token, "***") : text}`);
  }

  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await send(method, path, body);
    if (!res.ok) await fail(res, method, path);
    return (await res.json()) as T;
  }

  async function checkRuns(sha: string) {
    const path = `/commits/${sha}/check-runs?per_page=100`;
    type Run = { name: string; status: string; conclusion: string | null; output?: { title: string | null; summary: string | null } };
    return (await api<{ check_runs: Run[] }>("GET", path)).check_runs;
  }

  return {
    async listPrs({ state, labels = [], base }) {
      const query = new URLSearchParams({ state, per_page: "100" });
      if (labels.length) query.set("labels", labels.join(","));
      if (base) query.set("base", base);
      const all: RawPr[] = [];
      for (let page = 1; ; page++) {
        query.set("page", String(page));
        const batch = await api<RawPr[]>("GET", `/pulls?${query}`);
        all.push(...batch);
        if (batch.length < 100) break;
      }
      // The pulls endpoint ignores `labels`, so the filtering happens here.
      return all.map(toPr).filter((pr) => labels.every((label) => pr.labels.includes(label)));
    },

    async getPr(n) {
      return toPr(await api<RawPr>("GET", `/pulls/${n}`));
    },

    async createPr({ labels = [], ...input }) {
      const pr = toPr(await api<RawPr>("POST", "/pulls", { ...input, labels }));
      // The pulls endpoint ignores `labels` too; only the issues endpoint applies them.
      if (labels.length) await api("POST", `/issues/${pr.number}/labels`, { labels });
      return { ...pr, labels };
    },

    async reviews(n) {
      const raw = await api<Array<{ user: { login: string } | null; state: Review["state"] | "PENDING"; submitted_at?: string; body: string | null }>>(
        "GET", `/pulls/${n}/reviews?per_page=100`,
      );
      return raw.flatMap((r) => r.state === "PENDING" || !r.submitted_at ? [] : [
        { login: r.user?.login ?? "", state: r.state, submittedAt: new Date(r.submitted_at), body: r.body ?? "" },
      ]);
    },

    async comments(n) {
      const raw = await api<Array<{ user: { login: string } | null; created_at: string; body: string | null }>>(
        "GET", `/issues/${n}/comments?per_page=100`,
      );
      return raw.map((c) => ({ login: c.user?.login ?? "", createdAt: new Date(c.created_at), body: c.body ?? "" }));
    },

    async commits(n) {
      const raw = await api<Array<{ sha: string; commit: { message: string; committer: { date: string } } }>>(
        "GET", `/pulls/${n}/commits?per_page=100`,
      );
      return raw.map((c) => ({ sha: c.sha, message: c.commit.message, date: new Date(c.commit.committer.date) }));
    },

    async files(n) {
      const raw = await api<Array<{ filename: string; status: string }>>("GET", `/pulls/${n}/files?per_page=100`);
      return raw.map((f) => ({ path: f.filename, status: f.status }));
    },

    async postReview(n, event, body) {
      await api("POST", `/pulls/${n}/reviews`, { event, body });
    },

    async postComment(n, body) {
      await api("POST", `/issues/${n}/comments`, { body });
    },

    async merge(n) {
      await api("PUT", `/pulls/${n}/merge`, { merge_method: "merge" });
    },

    async closePr(n) {
      await api("PATCH", `/pulls/${n}`, { state: "closed" });
    },

    async updateBase(n, base) {
      await api("PATCH", `/pulls/${n}`, { base });
    },

    async ensureLabel(name) {
      const path = `/labels/${encodeURIComponent(name)}`;
      const res = await send("GET", path);
      if (res.ok) return;
      if (res.status !== 404) await fail(res, "GET", path);
      await api("POST", "/labels", { name, color: "5319e7" });
    },

    async checksGreen(sha) {
      const runs = await checkRuns(sha);
      // One name can have several runs (push and pull_request); all of them must pass.
      return REQUIRED_CHECKS.every((name) => {
        const named = runs.filter((run) => run.name === name);
        return named.length > 0 && named.every((run) => run.status === "completed" && run.conclusion === "success");
      });
    },

    async failedChecks(sha) {
      const required: readonly string[] = REQUIRED_CHECKS;
      return (await checkRuns(sha))
        .filter((run) => required.includes(run.name) && run.status === "completed" && run.conclusion !== "success")
        .map((run) => [`${run.name}: ${run.conclusion}`, run.output?.title, run.output?.summary].filter(Boolean).join("\n"));
    },
  };
}
