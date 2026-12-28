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
    else out[relative(base, p)] = readFileSync(p);
  }
  return out;
}

test("materializeFolder reproduces the committed env folders byte-for-byte", async () => {
  for (const env of ["dev", "scrum-ionchef"]) {
    const got = await materializeFolder(repo, join(repo, "app"), env);
    assert.deepEqual(got, readFolder(join(repo, "apps", env)));
    // A binary asset: a text round trip would change its bytes.
    assert.ok(got["src/assets/hero.png"].equals(readFileSync(join(repo, "app/src/assets/hero.png"))));
  }
});

test("diffFolders and isSynced", () => {
  const b = (text: string) => Buffer.from(text);
  assert.deepEqual(diffFolders({ a: b("1"), b: b("2") }, { a: b("1"), b: b("3"), c: b("4") }), { changed: ["b"], added: ["c"], removed: [] });
  assert.deepEqual(diffFolders({ a: b("1") }, {}), { changed: [], added: [], removed: ["a"] });
  assert.equal(isSynced({ a: b("1") }, { a: b("1") }), true);
  assert.equal(isSynced({ a: b("1") }, { a: b("2") }), false);
  // Both bytes decode to the same UTF-8 replacement character.
  assert.equal(isSynced({ a: Buffer.from([0x80]) }, { a: Buffer.from([0x81]) }), false);
});
