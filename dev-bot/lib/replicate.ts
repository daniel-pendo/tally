import { execFile } from "node:child_process";
import { cp, copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";

/** A folder's files as raw bytes, keyed by posix path relative to the folder. */
export type FileMap = Record<string, Buffer>;

const EXCLUDED = new Set(["node_modules", "dist"]);

export async function loadMaterialize(): Promise<(rootDir: string) => string[]> {
  const url = new URL("../../scripts/materialize.mjs", import.meta.url).href;
  const mod = (await import(url)) as { materialize(rootDir: string): string[] };
  return mod.materialize;
}

/** Every file under `dir`; a missing folder reads as empty. */
export async function readFolder(dir: string): Promise<FileMap> {
  const files: FileMap = {};
  const entries = await readdir(dir, { recursive: true, withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const parts = relative(dir, path).split(sep);
    if (parts.some((part) => EXCLUDED.has(part))) continue;
    files[parts.join("/")] = await readFile(path);
  }
  return files;
}

/** What apps/<env> would hold if `appSourceDir` were app/. Writes nothing under `root`. */
export async function materializeFolder(root: string, appSourceDir: string, env: string): Promise<FileMap> {
  const tmp = await mkdtemp(join(tmpdir(), "replicate-"));
  try {
    await copyFile(join(root, "envs.json"), join(tmp, "envs.json"));
    await cp(appSourceDir, join(tmp, "app"), {
      recursive: true,
      filter: (source) => !EXCLUDED.has(basename(source)),
    });
    const materialize = await loadMaterialize();
    materialize(tmp);
    return await readFolder(join(tmp, "apps", env));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Makes `dir` hold exactly `files`. */
export async function writeFolder(dir: string, files: FileMap): Promise<void> {
  await rm(dir, { recursive: true, force: true });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), content);
  }
}

/** apps/<env> as it would be without commit `sha`'s change to app/; null when that cannot be reverted. */
export async function materializeReverted(root: string, env: string, sha: string): Promise<FileMap | null> {
  const run = promisify(execFile);
  const tmp = await mkdtemp(join(tmpdir(), "revert-"));
  try {
    const { stdout: patch } = await run(
      "git", ["diff", "--binary", "--no-renames", "--no-color", "--no-ext-diff", `${sha}^`, sha, "--", "app/"],
      { cwd: root, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
    );
    await cp(join(root, "app"), join(tmp, "app"), {
      recursive: true,
      filter: (source) => !EXCLUDED.has(basename(source)),
    });
    await writeFile(join(tmp, "fixup.patch"), patch);
    await run("git", ["apply", "-R", "fixup.patch"], { cwd: tmp });
    return await materializeFolder(root, join(tmp, "app"), env);
  } catch {
    return null;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

export function diffFolders(current: FileMap, next: FileMap): { changed: string[]; added: string[]; removed: string[] } {
  const before = Object.keys(current).sort();
  const after = Object.keys(next).sort();
  return {
    changed: after.filter((path) => Object.hasOwn(current, path) && !current[path].equals(next[path])),
    added: after.filter((path) => !Object.hasOwn(current, path)),
    removed: before.filter((path) => !Object.hasOwn(next, path)),
  };
}

export function isSynced(current: FileMap, next: FileMap): boolean {
  const { changed, added, removed } = diffFolders(current, next);
  return changed.length + added.length + removed.length === 0;
}
