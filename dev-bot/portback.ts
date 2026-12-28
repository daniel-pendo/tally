import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { requireEnv } from "./daily.ts";
import { AUTHOR_EMAIL, AUTHOR_NAME, LABELS, REPO } from "./config.ts";
import { makeGit, type Git } from "./lib/git.ts";
import { isPortbackOf, makeGithub, type GithubClient, type PrInfo } from "./lib/github.ts";
import { isSynced, loadMaterialize, materializeFolder, readFolder } from "./lib/replicate.ts";

export interface PortbackDeps {
  github: GithubClient; git: Git;
  /** The checkout that `git` works in. */
  root: string;
}
export interface PortbackResult { opened: number | null; skipped?: string; }

// The folders of app/ a Novus change can be carried over from. The tick's sync hold uses the same set.
const PORTABLE = new Set(["src", "api", "public"]);
const ANALYTICS = "src/lib/analytics.ts";
const AGENT_ID_LINE = /^((?:export )?const ASSISTANT_AGENT_ID\b).*$/m;
const NOTHING = "Nothing portable to port back";
const CO_AUTHOR = "Co-Authored-By: Claude Code <noreply@anthropic.com>";
const GENERATED_WITH = "🤖 Generated with [Claude Code](https://claude.com/claude-code)";

/** Which of the changed `files` carry over from apps/<env> to app/; `to` is relative to app/. */
export function portbackPaths(files: string[], env: string, existingAppPaths?: Set<string>) {
  const apply: Array<{ from: string; to: string }> = [];
  const skip: string[] = [];
  const prefix = `apps/${env}/`;
  for (const from of files) {
    const to = from.slice(prefix.length);
    const portable = from.startsWith(prefix) && to.includes("/") && PORTABLE.has(to.split("/")[0]!)
      && (!existingAppPaths || existingAppPaths.has(to));
    if (portable) apply.push({ from, to });
    else skip.push(from);
  }
  return { apply, skip };
}

async function gitBytes(root: string, args: string[]): Promise<Buffer> {
  const { stdout } = await promisify(execFile)("git", args, { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  return stdout;
}

/** The file at `ref`, or null when the commit does not have it. */
async function blob(root: string, ref: string, path: string): Promise<Buffer | null> {
  const listed = await gitBytes(root, ["--literal-pathspecs", "ls-tree", ref, "--", path]);
  return listed.length ? gitBytes(root, ["cat-file", "blob", `${ref}:${path}`]) : null;
}

const same = (a: Buffer | null, b: Buffer | null) => (a && b ? a.equals(b) : a === b);

/** Three-way merge of one file; null means deleted, undefined means it cannot be merged. */
async function merge3(ours: Buffer | null, base: Buffer | null, theirs: Buffer | null): Promise<Buffer | null | undefined> {
  if (same(ours, theirs) || same(base, theirs)) return ours;
  if (same(ours, base)) return theirs;
  if (!ours || !base || !theirs) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "portback-"));
  try {
    await Promise.all(Object.entries({ ours, base, theirs }).map(([name, bytes]) => writeFile(join(dir, name), bytes)));
    // A non-zero exit means conflicts, or a binary file.
    return await gitBytes(dir, ["merge-file", "-p", "ours", "base", "theirs"]).catch(() => undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Puts the placeholder back on the agent id line, which every env folder fills with its own id. */
function withPlaceholder(path: string, bytes: Buffer | null): Buffer | null {
  if (path !== ANALYTICS || !bytes) return bytes;
  return Buffer.from(bytes.toString("utf8").replace(AGENT_ID_LINE, '$1 = "__PENDO_AGENT_ID__";'));
}

/**
 * Applies the change between two commits' apps/<env> onto app/ in the working tree. Returns the paths
 * that changed app/, and throws before writing anything when a file does not merge.
 */
async function applyToApp(root: string, [before, after]: [string, string], files: Array<{ from: string; to: string }>): Promise<string[]> {
  const writes = new Map<string, Buffer | null>();
  const conflicts: string[] = [];
  for (const { from, to } of files) {
    const target = join(root, "app", to);
    // An earlier env in the same PR may already have changed this file.
    const ours = writes.has(to) ? writes.get(to)! : await readFile(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const base = withPlaceholder(to, await blob(root, before, from));
    const theirs = withPlaceholder(to, await blob(root, after, from));
    const merged = await merge3(ours, base, theirs);
    if (merged === undefined) conflicts.push(`app/${to}`);
    else if (!same(ours, merged)) writes.set(to, merged);
  }
  if (conflicts.length) {
    throw new Error(`port-back conflicts in ${conflicts.join(", ")}: port ${before}..${after} by hand on a port-back/<pr> branch`);
  }
  for (const [to, content] of writes) {
    const target = join(root, "app", to);
    if (content === null) {
      await rm(target);
      continue;
    }
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return [...writes.keys()];
}

/**
 * The commits to diff for the PR's own change: merge base to head, which holds whether the PR was
 * merged, squashed or rebased. Without the head, the merge commit against its first parent, which
 * covers only the last commit of a rebased PR.
 */
async function prRange({ git, root }: PortbackDeps, pr: PrInfo, mergeSha: string): Promise<[string, string]> {
  // GitHub keeps refs/pull/<n>/head after the branch is deleted. A head already here needs no fetch.
  const fetched = await git.fetch(`refs/pull/${pr.number}/head`).then(() => undefined, (error: Error) => error.message);
  if (pr.baseSha && pr.headSha) {
    const base = await gitBytes(root, ["merge-base", pr.baseSha, pr.headSha]).then((out) => out.toString().trim(), () => "");
    // A base that already holds the head would make the change look empty.
    if (base && base !== pr.headSha) return [base, pr.headSha];
  }
  console.error(JSON.stringify({ event: "portback-merge-commit-only", pr: pr.number, reason: fetched ?? "no usable base and head" }));
  return [`${mergeSha}^1`, mergeSha];
}

export async function runPortback(deps: PortbackDeps, { prNumber }: { prNumber: number }): Promise<PortbackResult> {
  const { github, git, root } = deps;
  const skipped = (reason: string): PortbackResult => ({ opened: null, skipped: reason });

  const pr = await github.getPr(prNumber);
  if (!pr.merged || !pr.mergeCommitSha || pr.base !== "main") return skipped("not merged into main");
  if (pr.head.startsWith("novus/install-")) return skipped("a Novus install PR");
  if (!pr.head.startsWith("novus/")) return skipped("not a Novus PR");

  const branch = `port-back/${prNumber}`;
  for (const state of ["open", "closed"] as const) {
    const found = (await github.listPrs({ state })).find((other) => isPortbackOf(other, prNumber));
    if (found) return skipped(`#${found.number} already ports it back`);
  }
  // The run discards what it does not commit, which must never be someone's work.
  if ((await git.changedFiles()).length) throw new Error("working tree is not clean");

  await git.fetch();
  const range = await prRange(deps, pr, pr.mergeCommitSha);
  // Without --no-renames a rename lists only its new path, and the old file would stay in app/.
  const changed = (await gitBytes(root, ["diff", "--name-only", "--no-renames", "-z", ...range, "--", "apps/"]))
    .toString("utf8").split("\0").filter(Boolean);
  const { envs } = JSON.parse(await readFile(join(root, "envs.json"), "utf8")) as { envs: Record<string, unknown> };
  const touched = Object.keys(envs).filter((env) => changed.some((path) => path.startsWith(`apps/${env}/`)));
  const apply = touched.flatMap((env) => portbackPaths(changed, env).apply);
  const applied = new Set(apply.map((file) => file.from));
  const left = changed.filter((path) => !applied.has(path));

  // A commit title can notify whoever it @-mentions.
  const title = `port-back: ${pr.title.replace(/@(?=\w)/g, "@\u200b")}`;
  const message = `${title}\n\n${CO_AUTHOR}`;
  await git.checkoutNewBranch(branch, "origin/main");

  const ported = await applyToApp(root, range, apply);
  if (ported.length) {
    const materialize = await loadMaterialize();
    materialize(root);
    for (const env of touched) {
      if (!isSynced(await readFolder(join(root, "apps", env)), await materializeFolder(root, join(root, "app"), env))) {
        throw new Error(`apps/${env} does not match app/ after materialize`);
      }
    }
    await git.commitPaths(message, ["app", ...touched.map((env) => `apps/${env}`), "apps/all"]);
    // The other env folders are left to their sync PRs.
    await git.discard();
  } else {
    await git.commitEmpty(message);
  }
  // Forced, so that a branch left by a run that died before opening its PR does not block this one.
  await git.push(branch, { force: true });

  const body = [
    ported.length
      ? `Ports #${prNumber} (${touched.join(", ")}) to app/.`
      : `${NOTHING} from #${prNumber}. Closed so that env syncs resume.`,
    ...(left.length ? ["", "Not ported:", ...left.map((path) => `- \`${path}\``)] : []),
    "",
    GENERATED_WITH,
  ].join("\n");
  const opened = await github.createPr({
    head: branch, base: "main", title, body, labels: [LABELS.bot, LABELS.portback],
  });
  if (ported.length) return { opened: opened.number };
  // The tick holds env syncs until this PR is closed.
  await github.closePr(opened.number);
  return { opened: opened.number, skipped: NOTHING };
}

async function main(): Promise<void> {
  const flag = process.argv.indexOf("--pr");
  const prNumber = Number(flag === -1 ? NaN : process.argv[flag + 1]);
  if (!Number.isInteger(prNumber) || prNumber <= 0) throw new Error("usage: portback.ts --pr <number>");
  const token = requireEnv("BOT_AUTHOR_TOKEN");
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const result = await runPortback({
    github: makeGithub(token),
    git: makeGit(root, { name: AUTHOR_NAME, email: AUTHOR_EMAIL }, `https://x-access-token:${token}@github.com/${REPO}.git`),
    root,
  }, { prNumber });
  console.log(JSON.stringify(result));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
