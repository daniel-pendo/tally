import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { materializeFolder, diffFolders, isSynced, loadMaterialize, type FileMap } from "../lib/replicate.ts";

function readFolder(dir: string, base = dir, out: FileMap = {}): FileMap {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readFolder(p, base, out);
    else out[relative(base, p)] = readFileSync(p);
  }
  return out;
}

// Runs on a fixture, never on the repo's own apps/: a canonical change leaves apps/<env> behind app/
// until that env's sync PR merges, and this suite is a required check on the canonical PR itself.
test("materializeFolder reproduces what materialize writes, byte for byte", async () => {
  const root = mkdtempSync(join(tmpdir(), "replicate-test-"));
  // Not valid UTF-8: a text round trip would change these bytes.
  const image = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
  const fixture: Record<string, string | Buffer> = {
    "envs.json": JSON.stringify({ envs: { dev: { apiKey: "key-dev", cdnHost: "cdn.example.com", agentId: "agent-dev" } } }),
    "app/index.html": "<html>\n<script>boot('__PENDO_API_KEY__', '__PENDO_CDN_HOST__')</script>\n</html>\n",
    "app/src/lib/analytics.ts": 'export const id = "__PENDO_AGENT_ID__";\n',
    "app/src/assets/hero.png": image,
    "app/node_modules/x/index.js": "excluded\n",
  };
  for (const [path, content] of Object.entries(fixture)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }

  const got = await materializeFolder(root, join(root, "app"), "dev");
  assert.throws(() => statSync(join(root, "apps")), /ENOENT/); // nothing is written under root

  (await loadMaterialize())(root);
  assert.deepEqual(got, readFolder(join(root, "apps/dev")));
  assert.deepEqual(Object.keys(got).sort(), ["index.html", "src/assets/hero.png", "src/lib/analytics.ts"]);
  assert.ok(got["src/assets/hero.png"].equals(image));
  assert.match(got["index.html"].toString(), /key-dev/);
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
