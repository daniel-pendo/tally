import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { materialize, validateEnv } from "./materialize.mjs";

const env = (apiKey, cdnHost) => ({ apiKey, cdnHost, region: "io", dataHost: "", contentHost: "" });
const DEV = env("dev-key-1111", "cdn.dev.example.com");
const IONCHEF = env("ionchef-key-2222", "cdn.ionchef.example.com");

function fixture(t, envs = { dev: DEV, "scrum-ionchef": IONCHEF }) {
  const root = mkdtempSync(join(tmpdir(), "materialize-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "app"));
  writeFileSync(
    join(root, "app/index.html"),
    "<script src='https://__PENDO_CDN_HOST__/agent/static/x/pendo.js'></script>\n<script>('__PENDO_API_KEY__');</script>\n",
  );
  writeFileSync(join(root, "envs.json"), JSON.stringify({ envs }));
  return root;
}

const read = (root, path) => readFileSync(join(root, path), "utf8");

test("writes one folder per env with its own key and no placeholder", (t) => {
  const root = fixture(t);
  assert.deepEqual(materialize(root), ["dev", "scrum-ionchef"]);
  for (const [name, own, other] of [["dev", DEV, IONCHEF], ["scrum-ionchef", IONCHEF, DEV]]) {
    const html = read(root, `apps/${name}/index.html`);
    assert.ok(html.includes(`('${own.apiKey}')`));
    assert.ok(html.includes(`https://${own.cdnHost}/agent/static/`));
    assert.ok(!html.includes(other.apiKey));
    assert.ok(!html.includes(other.cdnHost));
    assert.ok(!html.includes("__PENDO_"));
  }
});

test("skips envs with placeholder keys", (t) => {
  const root = fixture(t, { dev: DEV, "scrum-ionchef": env("<set-me>", IONCHEF.cdnHost) });
  assert.deepEqual(materialize(root), ["dev"]);
  assert.ok(!existsSync(join(root, "apps/scrum-ionchef")));
});

test("removes stale files on regenerate", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "app/old.ts"), "export {};\n");
  materialize(root);
  assert.ok(existsSync(join(root, "apps/dev/old.ts")));
  rmSync(join(root, "app/old.ts"));
  materialize(root);
  assert.ok(!existsSync(join(root, "apps/dev/old.ts")));
});

test("does not copy node_modules or dist", (t) => {
  const root = fixture(t);
  for (const dir of ["node_modules", "dist"]) {
    mkdirSync(join(root, "app", dir));
    writeFileSync(join(root, "app", dir, "file.js"), "");
  }
  materialize(root);
  assert.ok(!existsSync(join(root, "apps/dev/node_modules")));
  assert.ok(!existsSync(join(root, "apps/dev/dist")));
});

test("throws when a placeholder survives in the copied tree", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "app/extra.ts"), "export const k = '__PENDO_API_KEY__';\n");
  assert.throws(() => materialize(root), /extra\.ts/);
});

test("validateEnv rejects missing cdnHost", () => {
  assert.throws(() => validateEnv("dev", { apiKey: "k" }), /cdnHost/);
});

test("validateEnv rejects placeholder or empty apiKey", () => {
  assert.throws(() => validateEnv("dev", env("<set-me>", "cdn.example.com")), /apiKey/);
  assert.throws(() => validateEnv("dev", env("", "cdn.example.com")), /apiKey/);
});
