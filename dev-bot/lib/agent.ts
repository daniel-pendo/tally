import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { LIMITS } from "../config.ts";
import type { ChatMessage } from "./fireworks.ts";

export type AgentOp =
  | { op: "list" } | { op: "read"; path: string; offset?: number; limit?: number }
  | { op: "edit"; path: string; old: string; new: string }
  | { op: "write"; path: string; content: string }
  | { op: "delete"; path: string } | { op: "check" } | { op: "done"; summary: string };

export interface AgentUsage { promptTokens: number; completionTokens: number; costUsd: number | null; }
export interface AgentChatReply { content: string; finishReason?: string | null; usage?: AgentUsage; }

export interface AgentDeps {
  root: string;
  chat: (messages: ChatMessage[]) => Promise<AgentChatReply>;
  run: (command: string, cwd: string) => Promise<{ code: number; output: string }>;
  now?: () => Date;
}

export interface AgentOptions {
  issue: { id: string; title: string; body: string };
  mode: "implement" | "fixup";
  reviewComment?: string;
  maxTurns: number;
  maxMinutes: number;
  /** Rejects `done` until the run has changed both the usage bot and its UI map. */
  requireBotCoverage?: boolean;
}

export type AgentResult = (
  | { ok: true; summary: string; turns: number }
  | { ok: false; reason: "turn-cap" | "time-cap" | "invalid-ops" | "check-failed"; turns: number; detail: string }
) & { usage?: AgentUsage };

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
  list: [], read: ["path"], edit: ["path", "old", "new"], write: ["path", "content"], delete: ["path"], check: [], done: ["summary"],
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

const UI_MAP = "docs/ui-map.md";
const FORBIDDEN_FILES = new Set([
  "app/index.html", // holds the __PENDO_* placeholders
  "app/package.json", "app/package-lock.json",
  "bot/package.json", "bot/package-lock.json",
  // These decide whether the agent's own change passes.
  "bot/selftest.ts", "app/.npmrc", "app/vercel.json",
]);
const CONFIG_FILE = /(^|\/)(tsconfig[^/]*\.json|[^/]*\.config\.[cm]?[jt]s)$/;

export function isAllowedWrite(rel: string): boolean {
  const segments = rel.split("/");
  if (posix.isAbsolute(rel) || segments.includes("..") || segments.includes("node_modules")) return false;
  const path = posix.normalize(rel);
  if (path === UI_MAP) return true;
  if (path.endsWith("/") || FORBIDDEN_FILES.has(path) || CONFIG_FILE.test(path)) return false;
  return path.startsWith("app/") || path.startsWith("bot/");
}

const isAllowedDelete = (rel: string): boolean => isAllowedWrite(rel) && !/\.test\.tsx?$/.test(rel);

export function buildSystemPrompt(opts: AgentOptions): string {
  const lines = [
    "You are editing the Tally repository, an expense tracker: React 19 + Vite + TypeScript in app/, a Playwright usage bot in bot/ that finds elements by visible text and accessible roles, and docs/ui-map.md describing the UI.",
    "",
    "Rules from CLAUDE.md:",
    "- After any change under app/src/, check whether bot/ has fallen behind.",
    "- For new or changed features, update bot/ and docs/ui-map.md to match.",
    "- Never edit apps/; it is generated from app/.",
    "",
    `You may only write, edit or delete files under app/ and bot/, plus docs/ui-map.md. Never touch ${[...FORBIDDEN_FILES].join(", ")}, or any tsconfig*.json or *.config.* file. Never delete a test file.`,
    "Add no new dependencies.",
    "Keep existing visible text and accessible roles unchanged.",
    "",
    "Reply with exactly one JSON object per turn and nothing else. The ops are:",
    '{"op":"list"}',
    '{"op":"read","path":"app/src/types/index.ts"}',
    '{"op":"read","path":"bot/actions.ts","offset":40000,"limit":10000}',
    '{"op":"edit","path":"bot/actions.ts","old":"exact current text","new":"replacement text"}',
    '{"op":"write","path":"app/src/lib/example.ts","content":"full new file content"}',
    '{"op":"delete","path":"app/src/lib/example.ts"}',
    '{"op":"check"}',
    '{"op":"done","summary":"what changed and why"}',
    `read returns at most ${LIMITS.readChars} characters, starting at offset (default 0), after a header line "[chars <start>-<end> of <total>]" that is not part of the file. Page through a bigger file by raising offset.`,
    "edit replaces old with new. old must occur exactly once in the file, so include enough surrounding text to make it unique.",
    `write creates a file or replaces all of it. An existing file over ${LIMITS.readChars} characters can only be changed with edit. Prefer edit for any small change, since a reply is limited to about ${LIMITS.maxTokens} tokens.`,
    "Keep every reply small: one op per reply, and for a large change send several edit ops instead of one big one — a reply cut off at the output limit is rejected.",
    "check runs the tests, build and lint. done runs the same checks and is accepted only if they all pass.",
  ];
  if (opts.requireBotCoverage) {
    lines.push(`This change needs usage-bot coverage: done is rejected until you have written or edited at least one file under bot/ and ${UI_MAP}.`);
  }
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
  for (const file of [UI_MAP, "CLAUDE.md"]) if (existsSync(join(root, file))) files.push(file);
  return files.sort().join("\n");
}

function readRepoFile(root: string, { path: rel, offset = 0, limit = LIMITS.readChars }: Extract<AgentOp, { op: "read" }>): string {
  const full = resolve(root, rel);
  if (!full.startsWith(resolve(root) + sep)) return `Error: read of ${rel} is outside the repository`;
  // .git/config can hold the checkout token, and file contents are sent to the model.
  if (relative(root, full).split(sep).includes(".git")) return `Error: read of ${rel} is not allowed`;
  const content = readFileSync(full, "utf8");
  const total = content.length;
  // Both come straight from the model's JSON, so they can be any type.
  if (!Number.isInteger(offset) || offset < 0 || (offset > 0 && offset >= total)) {
    return `Error: offset must be a whole number from 0 to below ${total}, the length of ${rel}`;
  }
  if (!Number.isInteger(limit) || limit < 1) return "Error: limit must be a whole number above 0";
  const end = Math.min(total, offset + Math.min(limit, LIMITS.readChars));
  return `[chars ${offset}-${end} of ${total}]\n${content.slice(offset, end)}`;
}

function editFile(full: string, op: Extract<AgentOp, { op: "edit" }>): string {
  if (!op.old) return "Error: old must not be empty";
  const content = readFileSync(full, "utf8");
  const first = content.indexOf(op.old);
  let count = 0;
  for (let at = first; at !== -1; at = content.indexOf(op.old, at + 1)) count++;
  if (count !== 1) return `Error: old occurs ${count} times in ${op.path}; it must occur exactly once`;
  writeFileSync(full, content.slice(0, first) + op.new + content.slice(first + op.old.length));
  return `edited ${op.path}`;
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

/** `touched` collects the paths the run has written or edited. */
async function applyOp(deps: AgentDeps, op: Exclude<AgentOp, { op: "done" }>, touched: Set<string>): Promise<string> {
  switch (op.op) {
    case "list":
      return listFiles(deps.root);
    case "read":
      return readRepoFile(deps.root, op);
    case "check":
      return (await runChecks(deps)).output;
    case "write":
    case "edit":
    case "delete": {
      if (!(op.op === "delete" ? isAllowedDelete : isAllowedWrite)(op.path)) {
        return `Error: ${op.op} of ${op.path} is not allowed (allowed: app/, bot/, ${UI_MAP}, except protected files)`;
      }
      const path = posix.normalize(op.path);
      const full = join(deps.root, path);
      if (op.op === "delete") {
        rmSync(full);
        touched.delete(path);
        return `deleted ${op.path}`;
      }
      if (op.op === "edit") {
        const result = editFile(full, op);
        if (!result.startsWith("Error:")) touched.add(path);
        return result;
      }
      // A reply cannot hold a file this big, so a rewrite would lose most of it.
      if (existsSync(full) && readFileSync(full, "utf8").length > LIMITS.readChars) {
        return `Error: ${op.path} is over ${LIMITS.readChars} characters; change it with edit instead of write`;
      }
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, op.content);
      touched.add(path);
      return `wrote ${op.path}`;
    }
  }
}

/** What a run that must cover the usage bot has not changed yet. */
function missingCoverage(touched: Set<string>): string[] {
  const missing: string[] = [];
  if (![...touched].some((path) => path.startsWith("bot/"))) missing.push("a file under bot/");
  if (!touched.has(UI_MAP)) missing.push(UI_MAP);
  return missing;
}

export async function runAgent(deps: AgentDeps, opts: AgentOptions): Promise<AgentResult> {
  const now = deps.now ?? (() => new Date());
  const start = now().getTime();
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(opts) },
    { role: "user", content: firstMessage(opts) },
  ];
  const touched = new Set<string>();
  let turns = 0;
  let invalidReplies = 0;
  let detail = "";
  let lastReply = "";
  let promptTokens = 0;
  let completionTokens = 0;
  let costUsd = 0;
  let priced = true;
  const usage = (): AgentUsage => ({ promptTokens, completionTokens, costUsd: priced ? costUsd : null });
  const failure = (reason: "turn-cap" | "time-cap" | "invalid-ops"): AgentResult => ({
    ok: false, reason, turns, detail: `${detail} Last reply: ${lastReply.slice(-300).replace(/\s+/g, " ")}`, usage: usage(),
  });
  while (turns < opts.maxTurns) {
    if (now().getTime() - start > opts.maxMinutes * 60_000) return failure("time-cap");
    const reply = await deps.chat(messages);
    if (reply.usage) {
      promptTokens += reply.usage.promptTokens;
      completionTokens += reply.usage.completionTokens;
      if (reply.usage.costUsd === null) priced = false;
      else costUsd += reply.usage.costUsd;
    }
    turns++;
    lastReply = reply.content;
    const parsed = parseOp(reply.content);
    if (!parsed.ok) {
      invalidReplies++;
      detail = reply.finishReason === "length"
        ? "Your reply was cut off at the output limit (finish_reason=length). Reply with a smaller JSON op: split a big change into several edit ops, each with under ~2000 characters of new text."
        : `Invalid reply: ${parsed.error}. Reply with one JSON object and nothing else, for example {"op":"list"}.`;
      if (invalidReplies >= LIMITS.maxInvalidReplies) return failure("invalid-ops");
    } else {
      invalidReplies = 0;
      if (parsed.op.op === "done") {
        const missing = opts.requireBotCoverage ? missingCoverage(touched) : [];
        if (missing.length) {
          detail = `Error: done rejected: this change needs usage-bot coverage. Still to write or edit: ${missing.join(" and ")}.`;
        } else {
          const checks = await runChecks(deps);
          if (checks.ok) return { ok: true, summary: parsed.op.summary, turns, usage: usage() };
          detail = `Checks failed:\n${checks.output}`;
        }
      } else {
        try {
          detail = await applyOp(deps, parsed.op, touched);
        } catch (err) {
          detail = `Error: ${(err as Error).message}`;
        }
      }
    }
    messages.push({ role: "assistant", content: reply.content }, { role: "user", content: detail });
  }
  return failure("turn-cap");
}
