import { cp, copyFile, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, sep } from "node:path";

/** A folder's files, UTF-8 decoded, keyed by posix path relative to the folder. */
export type FileMap = Record<string, string>;

const EXCLUDED = new Set(["node_modules", "dist"]);

async function loadMaterialize(): Promise<(rootDir: string) => string[]> {
  const url = new URL("../../scripts/materialize.mjs", import.meta.url).href;
  const mod = (await import(url)) as { materialize(rootDir: string): string[] };
  return mod.materialize;
}

async function readFolder(dir: string): Promise<FileMap> {
  const files: FileMap = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const path = join(entry.parentPath, entry.name);
    const parts = relative(dir, path).split(sep);
    if (parts.some((part) => EXCLUDED.has(part))) continue;
    files[parts.join("/")] = await readFile(path, "utf8");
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

export function diffFolders(current: FileMap, next: FileMap): { changed: string[]; added: string[]; removed: string[] } {
  const before = Object.keys(current).sort();
  const after = Object.keys(next).sort();
  return {
    changed: after.filter((path) => Object.hasOwn(current, path) && current[path] !== next[path]),
    added: after.filter((path) => !Object.hasOwn(current, path)),
    removed: before.filter((path) => !Object.hasOwn(next, path)),
  };
}

export function isSynced(current: FileMap, next: FileMap): boolean {
  const { changed, added, removed } = diffFolders(current, next);
  return changed.length + added.length + removed.length === 0;
}
