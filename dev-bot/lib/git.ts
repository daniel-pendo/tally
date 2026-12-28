import { execFile } from "node:child_process";

export interface GitIdentity { name: string; email: string; }
export interface Git {
  checkout(ref: string): Promise<void>;
  checkoutNewBranch(name: string, from: string): Promise<void>;
  commitAll(message: string): Promise<void>;
  push(branch: string, opts?: { force?: boolean }): Promise<void>;
  rebaseOnto(branch: string, onto: string): Promise<void>;
  mergeFast(branch: string): Promise<void>;
  diffNameOnly(a: string, b: string, pathspec?: string): Promise<string[]>;
  show(ref: string, path: string): Promise<string>;
  revParse(ref: string): Promise<string>;
}

export function makeGit(root: string, identity: GitIdentity, pushUrl: string): Git {
  const config = ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "-c", "commit.gpgsign=false"];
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

  return {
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
      try {
        await git("rebase", onto, branch);
      } catch (error) {
        // A half-finished rebase would break every later git call in the run.
        await git("rebase", "--abort").catch(() => {});
        throw error;
      }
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
