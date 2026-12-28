import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { LIMITS } from "../config.ts";
import type { ChatMessage } from "./fireworks.ts";

export type AgentOp =
  | { op: "list" } | { op: "read"; path: string }
  | { op: "write"; path: string; content: string }
  | { op: "delete"; path: string } | { op: "check" } | { op: "done"; summary: string };

export interface AgentDeps {
  root: string;
  chat: (messages: ChatMessage[]) => Promise<string>;
  run: (command: string, cwd: string) => Promise<{ code: number; output: string }>;
  now?: () => Date;
}

export interface AgentOptions {
  issue: { id: string; title: string; body: string };
  mode: "implement" | "fixup";
  reviewComment?: string;
  maxTurns: number;
  maxMinutes: number;
}

export type AgentResult =
  | { ok: true; summary: string; turns: number }
  | { ok: false; reason: "turn-cap" | "time-cap" | "invalid-ops" | "check-failed"; turns: number; detail: string };

export const CHECK_COMMANDS = [
  { cmd: "npm test", cwd: "app" },
  { cmd: "npm run build", cwd: "app" },
  { cmd: "npm run lint", cwd: "app" },
  { cmd: "node --test scripts/*.test.mjs", cwd: "." },
  { cmd: "npm run typecheck", cwd: "bot" },
  { cmd: "npm run selftest", cwd: "bot" },
  { cmd: "npm run typecheck", cwd: "dev-bot" },
  { cmd: "npm test", cwd: "dev-bot" },
] as const;

const REQUIRED_FIELDS: Record<AgentOp["op"], string[]> = {
  list: [], read: ["path"], write: ["path", "content"], delete: ["path"], check: [], done: ["summary"],
};

export function parseOp(text: string): { ok: true; op: AgentOp } | { ok: false; error: string } {
  const json = text.trim().replace(/^```[^\n]*\n/, "").replace(/\n?```$/, "");
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (err) {
    return { ok: false, error: `not valid JSON (${(err as Error).message})` };
  }
  if (typeof value !== "object" || value === null) return { ok: false, error: "not a JSON object" };
  const obj = value as Record<string, unknown>;
  const name = obj.op;
  if (typeof name !== "string" || !Object.hasOwn(REQUIRED_FIELDS, name)) {
    return { ok: false, error: `unknown op ${JSON.stringify(name)}` };
  }
  for (const field of REQUIRED_FIELDS[name as AgentOp["op"]]) {
    if (typeof obj[field] !== "string") return { ok: false, error: `op "${name}" needs a string "${field}"` };
  }
  return { ok: true, op: obj as AgentOp };
}

const FORBIDDEN_FILES = new Set([
  "app/index.html", // holds the __PENDO_* placeholders
  "app/package.json", "app/package-lock.json",
  "bot/package.json", "bot/package-lock.json",
]);

export function isAllowedWrite(rel: string): boolean {
  const segments = rel.split("/");
  if (posix.isAbsolute(rel) || segments.includes("..") || segments.includes("node_modules")) return false;
  const path = posix.normalize(rel);
  if (path === "docs/ui-map.md") return true;
  if (path.endsWith("/") || FORBIDDEN_FILES.has(path)) return false;
  return path.startsWith("app/") || path.startsWith("bot/");
}

export function buildSystemPrompt(opts: AgentOptions): string {
  const lines = [
    "You are editing the Tally repository, an expense tracker: React 19 + Vite + TypeScript in app/, a Playwright usage bot in bot/ that finds elements by visible text and accessible roles, and docs/ui-map.md describing the UI.",
    "",
    "Rules from CLAUDE.md:",
    "- After any change under app/src/, check whether bot/ has fallen behind.",
    "- For new or changed features, update bot/ and docs/ui-map.md to match.",
    "- Never edit apps/; it is generated from app/.",
    "",
    `You may only write or delete files under app/ and bot/, plus docs/ui-map.md. Never touch ${[...FORBIDDEN_FILES].join(", ")}.`,
    "Add no new dependencies.",
    "Keep existing visible text and accessible roles unchanged.",
    "",
    "Reply with exactly one JSON object per turn and nothing else. The ops are:",
    '{"op":"list"}',
    '{"op":"read","path":"app/src/types/index.ts"}',
    '{"op":"write","path":"app/src/lib/example.ts","content":"full new file content"}',
    '{"op":"delete","path":"app/src/lib/example.ts"}',
    '{"op":"check"}',
    '{"op":"done","summary":"what changed and why"}',
    "write replaces the whole file. check runs the tests, build and lint. done runs the same checks and is accepted only if they all pass.",
  ];
  if (opts.mode === "fixup") {
    lines.push("", "This is a fix-up of an existing change. Address this review comment:", opts.reviewComment ?? "");
  }
  return lines.join("\n");
}

function firstMessage({ issue, mode, reviewComment }: AgentOptions): string {
  const text = `Issue ${issue.id}: ${issue.title}\n\n${issue.body}`;
  return mode === "fixup" ? `${text}\n\nReview comment to address:\n${reviewComment ?? ""}` : text;
}

function listFiles(root: string): string {
  const files: string[] = [];
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory()) walk(`${rel}/${entry.name}`);
      else files.push(`${rel}/${entry.name}`);
    }
  };
  for (const dir of ["app/src", "bot", "scripts"]) if (existsSync(join(root, dir))) walk(dir);
  for (const file of ["docs/ui-map.md", "CLAUDE.md"]) if (existsSync(join(root, file))) files.push(file);
  return files.sort().join("\n");
}

function readRepoFile(root: string, rel: string): string {
  const full = resolve(root, rel);
  if (!full.startsWith(resolve(root) + sep)) return `Error: read of ${rel} is outside the repository`;
  // .git/config can hold the checkout token, and file contents are sent to the model.
  if (relative(root, full).split(sep).includes(".git")) return `Error: read of ${rel} is not allowed`;
  const content = readFileSync(full, "utf8");
  return content.length > LIMITS.readChars ? `${content.slice(0, LIMITS.readChars)}\n[truncated]` : content;
}

async function runChecks(deps: AgentDeps): Promise<{ ok: boolean; output: string }> {
  let output = "";
  for (const { cmd, cwd } of CHECK_COMMANDS) {
    const res = await deps.run(cmd, join(deps.root, cwd));
    output += `$ ${cmd} (in ${cwd}, exit ${res.code})\n${res.output}\n`;
    if (res.code !== 0) return { ok: false, output: output.slice(-LIMITS.outputChars) };
  }
  return { ok: true, output: output.slice(-LIMITS.outputChars) };
}

async function applyOp(deps: AgentDeps, op: Exclude<AgentOp, { op: "done" }>): Promise<string> {
  switch (op.op) {
    case "list":
      return listFiles(deps.root);
    case "read":
      return readRepoFile(deps.root, op.path);
    case "check":
      return (await runChecks(deps)).output;
    case "write":
    case "delete": {
      if (!isAllowedWrite(op.path)) {
        return `Error: ${op.op} to ${op.path} is not allowed (allowed: app/, bot/, docs/ui-map.md)`;
      }
      const full = join(deps.root, posix.normalize(op.path));
      if (op.op === "delete") {
        rmSync(full);
        return `deleted ${op.path}`;
      }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, op.content);
      return `wrote ${op.path}`;
    }
  }
}

export async function runAgent(deps: AgentDeps, opts: AgentOptions): Promise<AgentResult> {
  const now = deps.now ?? (() => new Date());
  const start = now().getTime();
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(opts) },
    { role: "user", content: firstMessage(opts) },
  ];
  let turns = 0;
  let detail = "";
  while (turns < opts.maxTurns) {
    if (now().getTime() - start > opts.maxMinutes * 60_000) return { ok: false, reason: "time-cap", turns, detail };
    const reply = await deps.chat(messages);
    turns++;
    const parsed = parseOp(reply);
    if (!parsed.ok) {
      detail = `Invalid reply: ${parsed.error}. Reply with one JSON object.`;
    } else if (parsed.op.op === "done") {
      const checks = await runChecks(deps);
      if (checks.ok) return { ok: true, summary: parsed.op.summary, turns };
      detail = `Checks failed:\n${checks.output}`;
    } else {
      try {
        detail = await applyOp(deps, parsed.op);
      } catch (err) {
        detail = `Error: ${(err as Error).message}`;
      }
    }
    messages.push({ role: "assistant", content: reply }, { role: "user", content: detail });
  }
  return { ok: false, reason: "turn-cap", turns, detail };
}
