import { execFile } from "node:child_process";

export interface GitIdentity { name: string; email: string; }
export interface Git {
  /** Updates every refs/remotes/origin/* from the remote; with a ref, only downloads that ref's commits. */
  fetch(ref?: string): Promise<void>;
  checkout(ref: string): Promise<void>;
  checkoutNewBranch(name: string, from: string): Promise<void>;
  commitAll(message: string): Promise<void>;
  /** Commits exactly these paths, whatever else is dirty or staged. */
  commitPaths(message: string, paths: string[]): Promise<void>;
  /** A commit that changes nothing, so that a branch can carry a PR. */
  commitEmpty(message: string): Promise<void>;
  /** Tracked and untracked paths that differ from HEAD; ignored files are not listed. */
  changedFiles(): Promise<string[]>;
  restore(paths: string[]): Promise<void>;
  /** Throws away every uncommitted change, leaving ignored files. */
  discard(): Promise<void>;
  push(branch: string, opts?: { force?: boolean }): Promise<void>;
  rebaseOnto(branch: string, onto: string): Promise<void>;
  /** Removes one commit from a linear branch, replaying the commits after it. */
  dropCommit(branch: string, sha: string): Promise<void>;
  /** The commits in `range`, oldest first. */
  log(range: string): Promise<Array<{ sha: string; message: string }>>;
  mergeFast(branch: string): Promise<void>;
  diffNameOnly(a: string, b: string, pathspec?: string): Promise<string[]>;
  show(ref: string, path: string): Promise<string>;
  revParse(ref: string): Promise<string>;
}

export function makeGit(root: string, identity: GitIdentity, pushUrl: string): Git {
  const config = ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "-c", "commit.gpgsign=false",
    // Agent-written code runs in this checkout, so a hook it plants must not run with our tokens.
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"];
  // The push URL carries a token, and git may repeat it back in stderr.
  const scrub = (text: string) => text.replaceAll(pushUrl, "<push-url>").replace(/\/\/[^/\s'"]*@/g, "//***@");

  function git(...args: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("git", [...config, ...args], { cwd: root, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
        // error.message holds the whole command line, so it is never passed on.
        if (error) reject(new Error(`git ${args[0]} failed: ${scrub(stderr.trim() || String(error.code))}`));
        else resolve(stdout);
      });
    });
  }

  // Paths come from the agent, so they are never read as globs.
  const literal = (command: string, paths: string[]) => git("--literal-pathspecs", ...command.split(" "), "--", ...paths);

  async function changedFiles(): Promise<string[]> {
    const out = await git("status", "--porcelain", "-z", "--untracked-files=all", "--no-renames");
    return out.split("\0").filter(Boolean).map((entry) => entry.slice(3));
  }

  async function rebase(...args: string[]): Promise<void> {
    try {
      await git("rebase", ...args);
    } catch (error) {
      // A half-finished rebase would break every later git call in the run.
      await git("rebase", "--abort").catch(() => {});
      throw error;
    }
  }

  return {
    changedFiles,
    async commitPaths(message, paths) {
      await git("reset", "-q");
      await literal("add -A", paths);
      await git("commit", "-m", message);
    },
    async commitEmpty(message) {
      await git("reset", "-q");
      await git("commit", "--allow-empty", "-m", message);
    },
    async restore(paths) {
      // An empty pathspec would mean "everything".
      if (!paths.length) return;
      await literal("reset -q", paths);
      await literal("clean -fdq", paths);
      const tracked = (await changedFiles()).filter((path) => paths.includes(path));
      if (tracked.length) await literal("checkout -q", tracked);
    },
    async discard() {
      await git("reset", "-q", "--hard", "HEAD");
      await git("clean", "-fdq");
    },
    async fetch(ref) {
      if (ref) await git("fetch", pushUrl, ref);
      else await git("fetch", "--prune", pushUrl, "+refs/heads/*:refs/remotes/origin/*");
    },
    async checkout(ref) {
      await git("checkout", ref);
    },
    async checkoutNewBranch(name, from) {
      await git("checkout", "-b", name, from);
    },
    async commitAll(message) {
      await git("add", "-A");
      await git("commit", "-m", message);
    },
    async push(branch, opts) {
      const tracking = `refs/remotes/origin/${branch}`;
      const args = ["push", pushUrl, `${branch}:${branch}`];
      if (opts?.force) {
        // A URL has no remote-tracking refs, so a bare --force-with-lease always says "stale info".
        // Lease against the tip last seen on origin; with none seen, the branch must not exist.
        const seen = await git("rev-parse", "--verify", "--quiet", tracking).catch(() => "");
        args.push(`--force-with-lease=refs/heads/${branch}:${seen.trim()}`);
      }
      await git(...args);
      // Pushing to a URL leaves the tracking ref behind, which would fail the next lease.
      await git("update-ref", tracking, `refs/heads/${branch}`);
    },
    async rebaseOnto(branch, onto) {
      await rebase(onto, branch);
    },
    async dropCommit(branch, sha) {
      await rebase("--onto", `${sha}^`, sha, branch);
    },
    async log(range) {
      const out = await git("log", "-z", "--reverse", "--format=%H%n%B", range);
      return out.split("\0").filter(Boolean).map((entry) => {
        const end = entry.indexOf("\n");
        return { sha: entry.slice(0, end), message: entry.slice(end + 1) };
      });
    },
    async mergeFast(branch) {
      await git("merge", "--ff-only", branch);
    },
    async diffNameOnly(a, b, pathspec) {
      const out = await git("diff", "--name-only", "-z", a, b, ...(pathspec ? ["--", pathspec] : []));
      return out.split("\0").filter(Boolean);
    },
    async show(ref, path) {
      return git("show", `${ref}:${path}`);
    },
    async revParse(ref) {
      return (await git("rev-parse", "--verify", ref)).trim();
    },
  };
}
