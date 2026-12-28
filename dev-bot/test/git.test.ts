import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeGit } from "../lib/git.ts";

// makeGit's child processes inherit this env, so no user or system git config applies.
process.env.HOME = mkdtempSync(join(tmpdir(), "home-"));
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
for (const key of Object.keys(process.env)) if (/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete process.env[key];

const identity = { name: "dev-a", email: "dev-a@example.com" };
const run = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });

function repo(pushUrl = "origin") {
  const root = mkdtempSync(join(tmpdir(), "git-"));
  run(root, ["init", "-b", "main"]);
  run(root, ["-c", "user.name=seed", "-c", "user.email=seed@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "seed"]);
  writeFileSync(join(root, "a.txt"), "1\n");
  return { root, git: makeGit(root, identity, pushUrl) };
}

test("makeGit commits with the given identity and rebases a stacked branch", async () => {
  const { root, git } = repo();
  await git.checkoutNewBranch("b1", "main");
  await git.commitAll("one");
  assert.equal(run(root, ["log", "-1", "--format=%an <%ae>", "b1"]).trim(), "dev-a <dev-a@example.com>");
  await git.checkoutNewBranch("b2", "b1");
  writeFileSync(join(root, "b.txt"), "2\n");
  await git.commitAll("two");
  await git.checkout("main");
  await git.mergeFast("b1");           // main now has b1's commit
  await git.rebaseOnto("b2", "main");  // b2 replays only "two" onto main
  const log = run(root, ["log", "--format=%s", "main..b2"]).trim().split("\n");
  assert.deepEqual(log, ["two"]);
});

test("diffNameOnly, show and revParse read committed state", async () => {
  const { root, git } = repo();
  await git.checkoutNewBranch("b1", "main");
  writeFileSync(join(root, "é.txt"), "x\n");
  await git.commitAll("one");
  assert.deepEqual(await git.diffNameOnly("main", "b1"), ["a.txt", "é.txt"]);
  assert.deepEqual(await git.diffNameOnly("main", "b1", "a.txt"), ["a.txt"]);
  assert.equal(await git.show("b1", "a.txt"), "1\n");
  assert.equal(await git.revParse("b1"), run(root, ["rev-parse", "b1"]).trim());
});

test("a conflicting rebase throws and leaves no rebase in progress", async () => {
  const { root, git } = repo();
  await git.checkoutNewBranch("b1", "main");
  await git.commitAll("one");
  await git.checkoutNewBranch("b2", "main");
  writeFileSync(join(root, "a.txt"), "2\n");
  await git.commitAll("two");
  await assert.rejects(git.rebaseOnto("b2", "b1"), /git rebase failed/);
  assert.equal(run(root, ["status", "--porcelain"]), "");
  assert.equal(run(root, ["branch", "--show-current"]).trim(), "b2");
});

test("push publishes a branch and force-updates it only over a tip it has seen", async () => {
  const remote = mkdtempSync(join(tmpdir(), "remote-"));
  run(remote, ["init", "--bare", "-b", "main"]);
  const { root, git } = repo(`file://${remote}`);
  run(root, ["remote", "add", "origin", `file://${remote}`]);
  await git.checkoutNewBranch("b1", "main");
  await git.commitAll("one");
  await git.push("b1");
  run(root, ["-c", "user.name=x", "-c", "user.email=x@example.com", "-c", "commit.gpgsign=false", "commit", "--amend", "-m", "rewritten"]);
  await assert.rejects(git.push("b1"), /git push failed/);
  await git.push("b1", { force: true });
  assert.equal(run(remote, ["log", "-1", "--format=%s", "b1"]).trim(), "rewritten");

  // Someone else moves the branch: the lease must refuse to overwrite it.
  run(remote, ["update-ref", "refs/heads/b1", "refs/heads/b1~1"]);
  await assert.rejects(git.push("b1", { force: true }), /git push failed/);
});

test("a failed push never echoes the push URL or its token", async () => {
  const { git } = repo("https://x-access-token:s3cret@localhost:1/o/r.git");
  await git.checkoutNewBranch("b1", "main");
  await git.commitAll("one");
  for (const opts of [{}, { force: true }]) {
    await assert.rejects(git.push("b1", opts), (err: Error) => {
      const all = `${err.message}\n${err.stack}\n${JSON.stringify(err)}`;
      assert.doesNotMatch(all, /s3cret|x-access-token/);
      return true;
    });
  }
});

test("changedFiles, restore, commitPaths and discard keep other dirty paths out of a commit", async () => {
  const { root, git } = repo();
  await git.commitAll("base");
  writeFileSync(join(root, "a.txt"), "changed\n");
  writeFileSync(join(root, "keep.txt"), "k\n");
  writeFileSync(join(root, "junk é.txt"), "j\n");
  assert.deepEqual((await git.changedFiles()).sort(), ["a.txt", "junk é.txt", "keep.txt"]);
  run(root, ["add", "-A"]); // something staged behind the bot's back
  await git.restore(["a.txt", "junk é.txt"]);
  assert.deepEqual(await git.changedFiles(), ["keep.txt"]);
  assert.equal(readFileSync(join(root, "a.txt"), "utf8"), "1\n");

  writeFileSync(join(root, "other.txt"), "o\n");
  run(root, ["add", "other.txt"]);
  await git.commitPaths("only keep", ["keep.txt"]);
  assert.equal(run(root, ["show", "--name-only", "--format=", "HEAD"]).trim(), "keep.txt");

  writeFileSync(join(root, "a.txt"), "changed\n");
  await git.discard();
  assert.deepEqual(await git.changedFiles(), []);
});

test("commits run no repository hooks", async () => {
  const { root, git } = repo();
  writeFileSync(join(root, ".git/hooks/pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await git.commitAll("one");
});

test("fetch then mergeFast brings main up to what was merged on the remote", async () => {
  const remote = mkdtempSync(join(tmpdir(), "remote-"));
  run(remote, ["init", "--bare", "-b", "main"]);
  const { root, git } = repo(`file://${remote}`);
  run(root, ["push", `file://${remote}`, "main"]);
  const other = mkdtempSync(join(tmpdir(), "clone-"));
  run(other, ["clone", `file://${remote}`, "."]);
  run(other, ["-c", "user.name=x", "-c", "user.email=x@example.com", "-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "merged"]);
  run(other, ["push", "origin", "main"]);
  await git.fetch();
  await git.mergeFast("origin/main");
  assert.equal(run(root, ["log", "-1", "--format=%s"]).trim(), "merged");
});

test("log and dropCommit remove a lower PR's commit from a stacked branch, or abort on conflict", async () => {
  const { root, git } = repo();
  await git.checkoutNewBranch("b1", "main");
  await git.commitAll("one\n\nTicket: TAL-1");
  await git.checkoutNewBranch("b2", "b1");
  writeFileSync(join(root, "b.txt"), "2\n");
  await git.commitAll("two\n\nTicket: TAL-2");
  const commits = await git.log("main..b2");
  assert.deepEqual(commits.map((c) => c.message.trim()), ["one\n\nTicket: TAL-1", "two\n\nTicket: TAL-2"]);
  await git.dropCommit("b2", commits[0]!.sha);
  assert.equal(run(root, ["ls-tree", "--name-only", "b2"]), "b.txt\n");

  await git.checkoutNewBranch("b3", "b1");
  writeFileSync(join(root, "a.txt"), "3\n");
  await git.commitAll("three");
  await assert.rejects(git.dropCommit("b3", commits[0]!.sha), /git rebase failed/);
  assert.equal(run(root, ["status", "--porcelain"]), "");
});
