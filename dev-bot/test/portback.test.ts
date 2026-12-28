import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeGit } from "../lib/git.ts";
import type { GithubClient, PrInfo } from "../lib/github.ts";
import { portbackPaths, runPortback } from "../portback.ts";
import { loadMaterialize } from "../lib/replicate.ts";

// makeGit's child processes inherit this env, so no user or system git config applies.
process.env.HOME = mkdtempSync(join(tmpdir(), "home-"));
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete process.env[key];

const materialize = await loadMaterialize();

test("portbackPaths maps apps/<env> paths into app/, skipping index.html and non-app files", () => {
  const { apply, skip } = portbackPaths([
    "apps/dev/index.html",
    "apps/dev/src/lib/analytics.ts",
    "apps/dev/src/features/assistant/state/assistant-controller.ts",
    "apps/dev/scripts/pendo-build-register.mjs",
    "apps/dev/package.json",
    "apps/scrum-ionchef/src/x.ts",
  ], "dev");
  assert.deepEqual(apply.map((a) => a.to), ["src/lib/analytics.ts", "src/features/assistant/state/assistant-controller.ts"]);
  assert.ok(skip.includes("apps/dev/index.html") && skip.includes("apps/dev/scripts/pendo-build-register.mjs") && skip.includes("apps/scrum-ionchef/src/x.ts"));
});

test("portbackPaths skips paths app/ does not have when given the existing set", () => {
  const { apply, skip } = portbackPaths(["apps/dev/src/a.ts", "apps/dev/src/new.ts"], "dev", new Set(["src/a.ts"]));
  assert.deepEqual(apply, [{ from: "apps/dev/src/a.ts", to: "src/a.ts" }]);
  assert.deepEqual(skip, ["apps/dev/src/new.ts"]);
});

const ANALYTICS = [
  'const ASSISTANT_AGENT_ID = "__PENDO_AGENT_ID__";',
  "",
  "export const agent = () => ASSISTANT_AGENT_ID;",
  "",
].join("\n");
const LOGO = Buffer.from([0x89, 0x50, 0x00, 0xff, 0xfe, 0x01]);

type Files = Record<string, string | Buffer | null>;

/**
 * A repo with a bare remote, whose main has a Novus PR (one commit per entry of `merged`) merged on top
 * of the seed. As on GitHub, the PR's own commits survive only under the remote's refs/pull/7/head.
 */
function scenario(
  merged: Files | Files[],
  opts: { head?: string; after?: Files; method?: "merge" | "rebase"; noHeadRef?: boolean } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "portback-"));
  const remote = mkdtempSync(join(tmpdir(), "remote-"));
  const run = (args: string[], cwd = root) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  const write = (files: Files) => {
    for (const [path, content] of Object.entries(files)) {
      if (content === null) { rmSync(join(root, path)); continue; }
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), content);
    }
  };
  const commit = (message: string) => {
    run(["add", "-A"]);
    run(["-c", "user.name=seed", "-c", "user.email=seed@example.com", "-c", "commit.gpgsign=false", "commit", "-m", message]);
  };

  run(["init", "--bare", "-b", "main"], remote);
  run(["init", "-b", "main"]);
  write({
    "envs.json": JSON.stringify({ envs: {
      dev: { apiKey: "key-dev", cdnHost: "cdn.example.com", agentId: "agent-dev" },
      "scrum-ionchef": { apiKey: "key-ion", cdnHost: "cdn.example.com", agentId: "agent-ion" },
    } }),
    "app/index.html": "<html>\n<script>boot('__PENDO_API_KEY__', '__PENDO_CDN_HOST__')</script>\n</html>\n",
    "app/src/lib/analytics.ts": ANALYTICS,
    "app/src/old.ts": "export const old = 1;\n",
    "app/public/logo.png": LOGO,
  });
  materialize(root);
  commit("seed");
  const baseSha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "-b", "change"]);
  for (const files of Array.isArray(merged) ? merged : [merged]) {
    write(files);
    commit("novus change");
  }
  const headSha = run(["rev-parse", "HEAD"]).trim();
  run(["checkout", "main"]);
  const as = ["-c", "user.name=seed", "-c", "user.email=seed@example.com", "-c", "commit.gpgsign=false"];
  if (opts.method === "rebase") {
    write({ "README.md": "moved on\n" });
    commit("unrelated");
    run([...as, "cherry-pick", `${baseSha}..change`]);
  } else {
    run([...as, "merge", "--no-ff", "-m", "Merge", "change"]);
  }
  const mergeSha = run(["rev-parse", "HEAD"]).trim();
  if (opts.after) { write(opts.after); commit("later"); }
  run(["push", `file://${remote}`, "main"]);
  if (!opts.noHeadRef) run(["push", `file://${remote}`, "change:refs/pull/7/head"]);
  if (opts.method === "rebase") {
    // The checkout does not have the PR's commits until it fetches them.
    run(["branch", "-D", "change"]);
    run(["reflog", "expire", "--expire=now", "--all"]);
    run(["gc", "--quiet", "--prune=now"]);
    assert.throws(() => run(["cat-file", "-e", headSha]));
  }

  const pr: PrInfo = {
    number: 7, title: "Track events", body: "", head: opts.head ?? "novus/track-events", base: "main",
    state: "closed", merged: true, createdAt: new Date(), labels: [], user: "novus", mergeCommitSha: mergeSha,
    mergeable: null, headRepo: "daniel-pendo/tally",
    baseSha, headSha: opts.noHeadRef ? "0".repeat(40) : headSha,
  };
  const prs: PrInfo[] = [];
  const closed: number[] = [];
  const github = {
    getPr: async () => pr,
    listPrs: async ({ state }) => prs.filter((p) => p.state === state),
    createPr: async ({ head, base, title, body, labels = [] }) => {
      const opened: PrInfo = { ...pr, number: 8, head, base, title, body, labels, state: "open", merged: false };
      prs.push(opened);
      return opened;
    },
    closePr: async (n) => {
      closed.push(n);
      for (const p of prs) if (p.number === n) p.state = "closed";
    },
  } as Partial<GithubClient> as GithubClient;
  const git = makeGit(root, { name: "dev-a", email: "dev-a@example.com" }, `file://${remote}`);
  const port = () => runPortback({ github, git, root }, { prNumber: 7 });
  const onBranch = (path: string) => run(["show", `port-back/7:${path}`], remote);
  const changed = () => run(["diff", "--name-only", "--no-renames", "main", "port-back/7"], remote).split("\n").filter(Boolean);
  const branches = () => run(["for-each-ref", "--format=%(refname:short)", "refs/heads"], remote).trim().split("\n");
  return { root, run, remote, mergeSha, port, prs, closed, onBranch, changed, branches };
}

const NOVUS_ANALYTICS = ANALYTICS.replace('"__PENDO_AGENT_ID__"', '"agent-dev"') + "export const trackEvent = () => {};\n";

test("runPortback ports a merged Novus PR into app/ and opens a port-back PR", async () => {
  const logo = Buffer.from([0x89, 0x50, 0x00, 0x10, 0x80]);
  const s = scenario({
    // Novus writes its own literal over whatever the env had.
    "apps/dev/src/lib/analytics.ts": NOVUS_ANALYTICS.replace('"agent-dev"', '"agent-from-novus"'),
    "apps/dev/src/features/x.tsx": "export const X = 1;\n",
    "apps/dev/src/old.ts": null,
    "apps/dev/public/logo.png": logo,
    "apps/dev/index.html": "<html>novus</html>\n",
  });
  assert.deepEqual(await s.port(), { opened: 8 });

  const analytics = s.onBranch("app/src/lib/analytics.ts");
  assert.match(analytics, /trackEvent/);
  assert.match(analytics, /^const ASSISTANT_AGENT_ID = "__PENDO_AGENT_ID__";$/m);
  assert.equal(s.onBranch("app/src/features/x.tsx"), "export const X = 1;\n");
  assert.equal(s.onBranch("apps/dev/src/features/x.tsx"), "export const X = 1;\n");
  assert.equal(s.onBranch("apps/dev/src/lib/analytics.ts"), NOVUS_ANALYTICS);
  assert.deepEqual(execFileSync("git", ["show", "port-back/7:app/public/logo.png"], { cwd: s.remote }), logo);
  assert.ok(s.changed().includes("app/src/old.ts"));
  assert.ok(!s.changed().includes("app/index.html"));
  assert.ok(s.changed().includes("apps/all/src/features/x.tsx"));
  assert.ok(!s.changed().some((path) => path.startsWith("apps/scrum-ionchef/")));

  const [pr] = s.prs;
  assert.equal(pr!.head, "port-back/7");
  assert.equal(pr!.base, "main");
  assert.equal(pr!.title, "port-back: Track events");
  assert.deepEqual(pr!.labels, ["dev-bot", "port-back"]);
  assert.match(pr!.body, /^Ports #7 \(dev\) to app\/\./);
  assert.match(pr!.body, /apps\/dev\/index\.html/);
  assert.match(pr!.body, /Generated with \[Claude Code\]/);
  assert.match(s.run(["log", "-1", "--format=%an%n%B", "port-back/7"], s.remote), /^dev-a\nport-back: Track events\n\nCo-Authored-By: Claude Code <noreply@anthropic.com>/);
  assert.deepEqual(s.closed, []);
  // The scrum-ionchef folder that materialize rewrote is not left behind.
  assert.equal(s.run(["status", "--porcelain"]), "");
});

test("runPortback ports every commit of a rebase-merged PR", async () => {
  const s = scenario(
    [{ "apps/dev/src/first.ts": "export const first = 1;\n" }, { "apps/dev/src/second.ts": "export const second = 2;\n" }],
    { method: "rebase" },
  );
  assert.deepEqual(await s.port(), { opened: 8 });
  assert.equal(s.onBranch("app/src/first.ts"), "export const first = 1;\n");
  assert.equal(s.onBranch("app/src/second.ts"), "export const second = 2;\n");
});

test("runPortback falls back to the merge commit when the PR head cannot be fetched", async () => {
  const s = scenario({ "apps/dev/src/features/x.tsx": "x\n" }, { noHeadRef: true });
  assert.deepEqual(await s.port(), { opened: 8 });
  assert.equal(s.onBranch("app/src/features/x.tsx"), "x\n");
});

test("runPortback keeps what app/ gained since the Novus PR", async () => {
  const s = scenario(
    { "apps/dev/src/lib/analytics.ts": NOVUS_ANALYTICS },
    { after: { "app/src/lib/analytics.ts": `export const first = 1;\n${ANALYTICS}` } },
  );
  await s.port();
  const analytics = s.onBranch("app/src/lib/analytics.ts");
  assert.match(analytics, /export const first/);
  assert.match(analytics, /trackEvent/);
});

for (const [name, files] of [
  ["no portable files", { "apps/dev/index.html": "<html>novus</html>\n", "apps/dev/scripts/register.mjs": "x\n" }],
  ["only an agent id change", { "apps/dev/src/lib/analytics.ts": ANALYTICS.replace('"__PENDO_AGENT_ID__"', '"other"') }],
] as Array<[string, Files]>) {
  test(`runPortback opens and closes an empty PR for ${name}, releasing the sync hold`, async () => {
    const s = scenario(files);
    const result = await s.port();
    assert.equal(result.opened, 8);
    assert.match(result.skipped!, /nothing portable/i);
    assert.deepEqual(s.closed, [8]);
    assert.equal(s.prs[0]!.head, "port-back/7");
    assert.match(s.prs[0]!.body, /Nothing portable to port back/);
    assert.deepEqual(s.prs[0]!.labels, ["dev-bot", "port-back"]);
    assert.deepEqual(s.changed(), []);
  });
}

test("runPortback leaves Novus install PRs alone", async () => {
  const s = scenario({ "apps/dev/src/features/x.tsx": "x\n" }, { head: "novus/install-pendo" });
  const result = await s.port();
  assert.equal(result.opened, null);
  assert.match(result.skipped!, /install/);
  assert.deepEqual(s.branches(), ["main"]);
});

test("runPortback does nothing when a port-back PR already exists, open or closed", async () => {
  const s = scenario({ "apps/dev/src/features/x.tsx": "x\n" });
  await s.port();
  for (const state of ["open", "closed"] as const) {
    s.prs[0]!.state = state;
    const result = await s.port();
    assert.equal(result.opened, null);
    assert.equal(s.prs.length, 1);
  }
});

test("a fork's or an unlabelled port-back/<n> PR does not count as the port-back", async () => {
  for (const over of [{ headRepo: "someone/tally" }, { headRepo: null }, { labels: ["dev-bot"] }]) {
    const s = scenario({ "apps/dev/src/features/x.tsx": "x\n" });
    await s.port();
    Object.assign(s.prs[0]!, over);
    s.run(["checkout", "main"]);
    s.run(["branch", "-D", "port-back/7"]);
    assert.deepEqual(await s.port(), { opened: 8 });
    assert.equal(s.prs.length, 2);
  }
});

test("runPortback fails on a conflict, opening nothing so syncs stay held", async () => {
  const s = scenario(
    { "apps/dev/src/old.ts": "export const old = 2;\n" },
    { after: { "app/src/old.ts": "export const old = 3;\n" } },
  );
  await assert.rejects(s.port(), /app\/src\/old\.ts/);
  assert.deepEqual(s.prs, []);
  assert.deepEqual(s.branches(), ["main"]);
  assert.equal(s.run(["status", "--porcelain"]), "");
  assert.ok(existsSync(join(s.root, "app/src/old.ts")));
  assert.equal(readFileSync(join(s.root, "app/src/old.ts"), "utf8"), "export const old = 3;\n");
});
