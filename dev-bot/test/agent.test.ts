import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseOp, isAllowedWrite, runAgent, type AgentDeps } from "../lib/agent.ts";

test("parseOp accepts plain and fenced JSON ops and rejects prose", () => {
  assert.deepEqual(parseOp('{"op":"list"}'), { ok: true, op: { op: "list" } });
  assert.deepEqual(parseOp('```json\n{"op":"done","summary":"ok"}\n```'), { ok: true, op: { op: "done", summary: "ok" } });
  assert.equal(parseOp("I will now edit the file").ok, false);
  assert.equal(parseOp('{"op":"write","path":"app/x"}').ok, false); // content missing
});

test("isAllowedWrite allows app/, bot/ and docs/ui-map.md only", () => {
  assert.equal(isAllowedWrite("app/src/x.ts"), true);
  assert.equal(isAllowedWrite("bot/actions.ts"), true);
  assert.equal(isAllowedWrite("docs/ui-map.md"), true);
  assert.equal(isAllowedWrite("apps/dev/index.html"), false);
  assert.equal(isAllowedWrite("app/index.html"), false); // holds the __PENDO_* placeholders
  assert.equal(isAllowedWrite("app/node_modules/x.js"), false);
  assert.equal(isAllowedWrite("app/package.json"), false);
  assert.equal(isAllowedWrite("app/package-lock.json"), false);
  assert.equal(isAllowedWrite("bot/package-lock.json"), false);
  assert.equal(isAllowedWrite("docs/runbooks/x.md"), false);
  assert.equal(isAllowedWrite(".github/workflows/ci.yml"), false);
  assert.equal(isAllowedWrite("app/../apps/dev/index.html"), false);
  assert.equal(isAllowedWrite("/etc/passwd"), false);
});

test("runAgent applies read/write ops and succeeds on green done", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = [
    '{"op":"write","path":"app/src/a.ts","content":"export const x = 2;\\n"}',
    '{"op":"read","path":"app/src/a.ts"}',
    '{"op":"done","summary":"bumped x"}',
  ];
  const seen: string[] = [];
  const deps: AgentDeps = {
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  };
  const res = await runAgent(deps, {
    issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 10, maxMinutes: 5,
  });
  assert.equal(res.ok, true);
  assert.match(seen[0], /fix-0001/);
  assert.equal(readFileSync(join(root, "app/src/a.ts"), "utf8"), "export const x = 2;\n");
  assert.match(seen[2], /export const x = 2/); // the read result went back to the model
});

test("runAgent feeds an invalid reply back and continues", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ["I'll start by reading the code", '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /Invalid reply/i);
});

test("runAgent rejects escaping writes and feeds the error back", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ['{"op":"write","path":"app/../apps/dev/x.ts","content":"bad"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /not allowed/i);
  assert.equal(existsSync(join(root, "apps/dev/x.ts")), false);
});

test("runAgent stops at the turn cap when checks keep failing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let turns = 0;
  const res = await runAgent({
    root,
    chat: async () => { turns++; return '{"op":"done","summary":"s"}'; },
    run: async () => ({ code: 1, output: "lint error" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 3, maxMinutes: 5 });
  assert.equal(res.ok, false);
  assert.equal(turns, 3);
  assert.equal(res.ok === false && res.reason, "turn-cap");
});

test("fixup mode includes the review comment in the first user message", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let first = "";
  const res = await runAgent({
    root,
    chat: async (m) => { first ||= m[1].content; return '{"op":"done","summary":"s"}'; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "feat-0001", title: "t", body: "b" }, mode: "fixup", reviewComment: "Please add a test", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(first, /Please add a test/);
});

test("runAgent turns a filesystem error into feedback instead of throwing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ['{"op":"read","path":"app/src/missing.ts"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /Error:.*ENOENT/);
});

test("runAgent does not read under .git/", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/config"), "secret-token");
  const replies = ['{"op":"read","path":"app/../.git/config"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.match(seen[1], /not allowed/i);
  assert.doesNotMatch(seen[1], /secret-token/);
});

test("runAgent stops at the time cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let ms = 0;
  const res = await runAgent({
    root,
    now: () => new Date(ms),
    chat: async () => { ms += 90_000; return '{"op":"list"}'; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 10, maxMinutes: 1 });
  assert.equal(res.ok === false && res.reason, "time-cap");
  assert.equal(res.turns, 1);
});
