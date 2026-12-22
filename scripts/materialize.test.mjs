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
  mkdirSync(join(root, "app/src/lib"), { recursive: true });
  writeFileSync(join(root, "app/src/lib/pendo-boot.ts"), "// snippet boot\n");
  writeFileSync(
    join(root, "app/src/lib/analytics.ts"),
    'const ASSISTANT_AGENT_ID = "__PENDO_AGENT_ID__";\nexport {};\n',
  );
  writeFileSync(
    join(root, "app/index.html"),
    `<head>
    <script>
(function(apiKey){
  y.src='https://__PENDO_CDN_HOST__/agent/static/'+apiKey+'/pendo.js';
})('__PENDO_API_KEY__');
</script>
  </head>
  <script type="module" src="/src/main.tsx"></script>
`,
  );
  writeFileSync(join(root, "envs.json"), JSON.stringify({ envs }));
  return root;
}

const read = (root, path) => readFileSync(join(root, path), "utf8");

test("writes one folder per env with its own key and no placeholder", (t) => {
  const root = fixture(t);
  assert.deepEqual(materialize(root), ["dev", "scrum-ionchef", "all"]);
  for (const [name, own, other] of [["dev", DEV, IONCHEF], ["scrum-ionchef", IONCHEF, DEV]]) {
    const html = read(root, `apps/${name}/index.html`);
    assert.ok(html.includes(`('${own.apiKey}')`));
    assert.ok(html.includes(`https://${own.cdnHost}/agent/static/`));
    assert.ok(!html.includes(other.apiKey));
    assert.ok(!html.includes(other.cdnHost));
    assert.ok(!html.includes("__PENDO_"));
  }
});

test("writes an env with a placeholder key as a keyless folder, for Novus to install", (t) => {
  const root = fixture(t, { dev: DEV, "scrum-ionchef": env("<set-me>", IONCHEF.cdnHost) });
  assert.deepEqual(materialize(root), ["dev", "scrum-ionchef", "all"]);
  const html = read(root, "apps/scrum-ionchef/index.html");
  assert.ok(html.includes('src="/src/main.tsx"'));
  assert.ok(!html.includes("pendo.js"));
  assert.ok(!html.includes(DEV.apiKey));
  assert.ok(!html.includes("__PENDO_"));
  assert.ok(!read(root, "apps/all/src/lib/pendo-envs.generated.ts").includes("<set-me>"));
});

test("writes apps/all with no envs when every env is unset", (t) => {
  const root = fixture(t, { dev: env("<set-me>", DEV.cdnHost) });
  assert.deepEqual(materialize(root), ["dev", "all"]);
  assert.deepEqual(generatedEnvs(root), []);
  assert.ok(!read(root, "apps/all/index.html").includes("pendo.js"));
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

const generatedEnvs = (root) => {
  const source = read(root, "apps/all/src/lib/pendo-envs.generated.ts");
  return JSON.parse(source.match(/export const PENDO_ENVS = (\[[\s\S]*\]);/)[1]);
};

test("materialize writes apps/all with PENDO_ENVS for every env and no snippet", (t) => {
  const custom = { ...IONCHEF, agentId: "ionchef-agent", region: "eu", dataHost: "data.example.com", contentHost: "content.example.com" };
  const root = fixture(t, { dev: DEV, "scrum-ionchef": custom });
  materialize(root);

  assert.deepEqual(generatedEnvs(root), [
    // contentHost is where the web SDK downloads config.json from, so it defaults to the CDN.
    { apiKey: DEV.apiKey, env: "io", dataHost: "", contentHost: DEV.cdnHost, agentId: "" },
    { apiKey: custom.apiKey, env: "eu", dataHost: "data.example.com", contentHost: "content.example.com", agentId: "ionchef-agent" },
  ]);
  const html = read(root, "apps/all/index.html");
  assert.ok(!html.includes("pendo.js"));
  assert.ok(!html.includes("__PENDO_"));
  assert.ok(html.includes('src="/src/main.tsx"'));
});

test("fills the assistant agent id per env, empty when unset", (t) => {
  const custom = { ...IONCHEF, agentId: "ionchef-agent" };
  const root = fixture(t, { dev: env("<set-me>", DEV.cdnHost), "scrum-ionchef": custom });
  materialize(root);
  assert.match(read(root, "apps/scrum-ionchef/src/lib/analytics.ts"), /"ionchef-agent"/);
  assert.match(read(root, "apps/dev/src/lib/analytics.ts"), /const ASSISTANT_AGENT_ID = "";/);
  assert.match(read(root, "apps/all/src/lib/analytics.ts"), /const ASSISTANT_AGENT_ID = "";/);
  assert.ok(!read(root, "apps/dev/src/lib/analytics.ts").includes("__PENDO_"));
});

test("throws when the agent id placeholder is missing from analytics.ts", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "app/src/lib/analytics.ts"), "export {};\n");
  assert.throws(() => materialize(root), /agent id placeholder/);
});

test("only apps/all gets the fan-out boot", (t) => {
  const root = fixture(t);
  materialize(root);
  assert.match(read(root, "apps/all/src/lib/pendo-boot.ts"), /@pendo\/web-sdk/);
  assert.equal(read(root, "apps/dev/src/lib/pendo-boot.ts"), "// snippet boot\n");
  assert.ok(!existsSync(join(root, "apps/dev/src/lib/pendo-envs.generated.ts")));
});

test("throws when the snippet cannot be found to remove from apps/all", (t) => {
  const root = fixture(t);
  writeFileSync(join(root, "app/index.html"), "<script src='/pendo.js'></script>\n");
  assert.throws(() => materialize(root), /snippet/);
});

test("rejects an env named all, which is the fan-out folder", (t) => {
  const root = fixture(t, { all: DEV });
  assert.throws(() => materialize(root), /reserved/);
});

test("rejects an env name that is not a plain folder name, before writing anything", (t) => {
  for (const name of ["..", ".", "../app", "a/b", "Dev", "-dev", ""]) {
    const root = fixture(t, { dev: DEV, [name]: IONCHEF });
    assert.throws(() => materialize(root), /env name/, name);
    assert.ok(!existsSync(join(root, "apps")), name);
    assert.ok(existsSync(join(root, "app/index.html")), name);
  }
});

test("validateEnv rejects missing cdnHost", () => {
  assert.throws(() => validateEnv("dev", { apiKey: "k" }), /cdnHost/);
});

test("validateEnv rejects placeholder or empty apiKey", () => {
  assert.throws(() => validateEnv("dev", env("<set-me>", "cdn.example.com")), /apiKey/);
  assert.throws(() => validateEnv("dev", env("", "cdn.example.com")), /apiKey/);
});
