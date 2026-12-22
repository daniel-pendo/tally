// Writes apps/<env>/ for each env in envs.json: a copy of app/ with that env's
// Pendo key and CDN host filled into index.html. apps/ is committed; re-run after
// changing app/ or envs.json.
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const EXCLUDED = new Set(["node_modules", "dist"]);

// A key such as "<set-me>" marks an env that is registered but not filled in yet.
const isUnset = (env) => env.apiKey?.startsWith("<");

export function validateEnv(name, env) {
  for (const field of ["apiKey", "cdnHost"]) {
    const value = env[field];
    if (!value || value.startsWith("<")) {
      throw new Error(`envs.json: env "${name}" has a missing or placeholder ${field}`);
    }
  }
}

function assertNoPlaceholders(dir) {
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    if (readFileSync(path, "utf8").includes("__PENDO_")) {
      throw new Error(`Unreplaced __PENDO_ placeholder in ${relative(dir, path)}`);
    }
  }
}

export function materialize(rootDir) {
  const { envs } = JSON.parse(readFileSync(join(rootDir, "envs.json"), "utf8"));
  const written = [];

  for (const [name, env] of Object.entries(envs)) {
    if (isUnset(env)) {
      console.log(`Skipping ${name}: set its apiKey in envs.json`);
      continue;
    }
    validateEnv(name, env);

    const out = join(rootDir, "apps", name);
    rmSync(out, { recursive: true, force: true });
    cpSync(join(rootDir, "app"), out, {
      recursive: true,
      filter: (source) => !EXCLUDED.has(basename(source)),
    });

    const indexPath = join(out, "index.html");
    const html = readFileSync(indexPath, "utf8")
      .replaceAll("__PENDO_API_KEY__", env.apiKey)
      .replaceAll("__PENDO_CDN_HOST__", env.cdnHost);
    writeFileSync(indexPath, html);

    assertNoPlaceholders(out);
    written.push(name);
  }

  return written;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const written = materialize(process.cwd());
  console.log(`Wrote ${written.map((name) => `apps/${name}`).join(", ") || "nothing"}`);
}
