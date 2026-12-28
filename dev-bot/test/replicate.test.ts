import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { materializeFolder, diffFolders, isSynced, type FileMap } from "../lib/replicate.ts";

const repo = resolve(import.meta.dirname, "../..");

function readFolder(dir: string, base = dir, out: FileMap = {}): FileMap {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readFolder(p, base, out);
    else out[relative(base, p)] = readFileSync(p, "utf8");
  }
  return out;
}

test("materializeFolder reproduces the committed env folders byte-for-byte", async () => {
  for (const env of ["dev", "scrum-ionchef"]) {
    const got = await materializeFolder(repo, join(repo, "app"), env);
    assert.deepEqual(got, readFolder(join(repo, "apps", env)));
  }
});

test("diffFolders and isSynced", () => {
  assert.deepEqual(diffFolders({ a: "1", b: "2" }, { a: "1", b: "3", c: "4" }), { changed: ["b"], added: ["c"], removed: [] });
  assert.equal(isSynced({ a: "1" }, { a: "1" }), true);
  assert.equal(isSynced({ a: "1" }, { a: "2" }), false);
});
